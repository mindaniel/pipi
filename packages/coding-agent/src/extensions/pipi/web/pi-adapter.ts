// Runs a clinemin web-chat model (an AI SDK LanguageModelV2) as a pi stream function.

import type {
	LanguageModelV2,
	LanguageModelV2FunctionTool,
	LanguageModelV2Message,
	LanguageModelV2Prompt,
	LanguageModelV2StreamPart,
} from "@ai-sdk/provider";
import {
	type Api,
	type AssistantMessage,
	type AssistantMessageEventStream,
	collapseSystemMessages,
	createAssistantMessageEventStream,
	getCurrentSystemPrompt,
	getCurrentTools,
	type JsonObject,
	type Message,
	type Model,
	type SimpleStreamOptions,
	type ToolCall,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import { isManagerMode } from "./manager-state.ts";
import { withWebPromptFolder } from "./shared.ts";
import { runWithCliSession } from "./tool-pipeline/cli-session-scope.ts";
import { getContinuationNote } from "./tool-pipeline/continuation-note.ts";

/** How one web provider plugs into the adapter. */
export interface WebModelSource {
	/** Builds the clinemin model for a pi model id. Called once per model id. */
	create: (modelId: string) => LanguageModelV2;
	/** The system prompt the web chat gets instead of pi's own (clinemin's human-in-the-loop prompt). */
	systemPrompt: string;
}

/**
 * Tool names as clinemin's parsers know them, mapped to pi's. clinemin turns a ```powershell fence into
 * `run_commands`; in pi the same thing is the built-in `powershell` tool.
 */
const CLINE_TO_PI_TOOL: Record<string, string> = { run_commands: "powershell" };
const PI_TO_CLINE_TOOL: Record<string, string> = { powershell: "run_commands" };

/** Loads a provider's code on its first request, so unused providers cost nothing at startup. */
export type WebModelLoader = () => Promise<WebModelSource>;

type ModelLookup = (modelId: string) => Promise<{ webModel: LanguageModelV2; source: WebModelSource }>;

/** A pi `streamSimple` implementation backed by a clinemin web model, loaded on first use. */
export function createWebStream(load: WebModelLoader) {
	let loading: Promise<WebModelSource> | undefined;
	const models = new Map<string, LanguageModelV2>();
	const modelFor: ModelLookup = async (modelId) => {
		loading ??= load();
		const source = await loading;
		let webModel = models.get(modelId);
		if (!webModel) {
			webModel = source.create(modelId);
			models.set(modelId, webModel);
		}
		return { webModel, source };
	};
	return (
		model: Model<Api>,
		context: TranscriptContext,
		options?: SimpleStreamOptions,
	): AssistantMessageEventStream => {
		const stream = createAssistantMessageEventStream();
		void runTurn(modelFor, model, context, options, stream);
		return stream;
	};
}

async function runTurn(
	modelFor: ModelLookup,
	model: Model<Api>,
	context: TranscriptContext,
	options: SimpleStreamOptions | undefined,
	stream: AssistantMessageEventStream,
): Promise<void> {
	const output: AssistantMessage = {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "pending",
		timestamp: Date.now(),
	};
	try {
		const { webModel, source } = await modelFor(model.id);
		const transcript = collapseSystemMessages(context);
		const tools: LanguageModelV2FunctionTool[] = getCurrentTools(transcript.messages).map((tool) => ({
			type: "function",
			name: PI_TO_CLINE_TOOL[tool.name] ?? tool.name,
			description: tool.description,
			inputSchema: tool.parameters as LanguageModelV2FunctionTool["inputSchema"],
		}));
		// A manager keeps the manager prompt /manager put in place; every other session gets the web prompt.
		const systemPrompt = isManagerMode()
			? getCurrentSystemPrompt(transcript.messages)
			: withWebPromptFolder(source.systemPrompt, process.cwd());
		const prompt = toWebPrompt(transcript.messages, systemPrompt);
		// The session scope tells the chat routing (/findchat pins, chat names) which pi session this turn is.
		const { stream: parts } = await runWithCliSession(options?.sessionId, () =>
			webModel.doStream({ prompt, tools, abortSignal: options?.signal }),
		);
		stream.push({ type: "start", partial: output });
		const reader = parts.getReader();
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			applyPart(value, output, stream);
		}
		if (options?.signal?.aborted) throw new Error("Request was aborted");
		if (output.stopReason === "pending") output.stopReason = "stop";
		if (output.stopReason === "error" || output.stopReason === "aborted") {
			throw new Error(output.errorMessage || "The web chat returned an error");
		}
		stream.push({ type: "done", reason: output.stopReason, message: output });
		stream.end();
	} catch (error) {
		output.stopReason = options?.signal?.aborted ? "aborted" : "error";
		output.errorMessage = error instanceof Error ? error.message : String(error);
		stream.push({ type: "error", reason: output.stopReason, error: output });
		stream.end();
	}
}

/** Pushes one AI SDK stream part into the pi message and stream. */
function applyPart(
	part: LanguageModelV2StreamPart,
	output: AssistantMessage,
	stream: AssistantMessageEventStream,
): void {
	switch (part.type) {
		case "reasoning-delta": {
			const contentIndex = output.content.length;
			output.content.push({ type: "thinking", thinking: part.delta });
			stream.push({ type: "thinking_start", contentIndex, partial: output });
			stream.push({ type: "thinking_delta", contentIndex, delta: part.delta, partial: output });
			stream.push({ type: "thinking_end", contentIndex, content: part.delta, partial: output });
			return;
		}
		case "text-delta": {
			const contentIndex = output.content.length;
			output.content.push({ type: "text", text: part.delta });
			stream.push({ type: "text_start", contentIndex, partial: output });
			stream.push({ type: "text_delta", contentIndex, delta: part.delta, partial: output });
			stream.push({ type: "text_end", contentIndex, content: part.delta, partial: output });
			return;
		}
		case "tool-call": {
			const contentIndex = output.content.length;
			const toolCall = toPiToolCall(part.toolCallId, part.toolName, part.input);
			output.content.push(toolCall);
			stream.push({ type: "toolcall_start", contentIndex, partial: output });
			stream.push({ type: "toolcall_end", contentIndex, toolCall, partial: output });
			return;
		}
		case "finish": {
			output.stopReason =
				part.finishReason === "tool-calls" ? "toolUse" : part.finishReason === "length" ? "length" : "stop";
			output.usage.input = part.usage.inputTokens ?? 0;
			output.usage.output = part.usage.outputTokens ?? 0;
			output.usage.totalTokens = part.usage.totalTokens ?? output.usage.input + output.usage.output;
			return;
		}
		case "error": {
			output.stopReason = "error";
			output.errorMessage = part.error instanceof Error ? part.error.message : String(part.error);
			return;
		}
		default:
			return;
	}
}

/** A clinemin tool call as a pi tool call; `run_commands` becomes one `powershell` command. */
function toPiToolCall(id: string, clineName: string, input: string): ToolCall {
	let args: JsonObject;
	try {
		args = JSON.parse(input) as JsonObject;
	} catch {
		return {
			type: "toolCall",
			id,
			name: clineName,
			arguments: {},
			argumentsError: `Invalid JSON arguments: ${input}`,
		};
	}
	const name = CLINE_TO_PI_TOOL[clineName] ?? clineName;
	if (clineName === "run_commands") {
		const commands = Array.isArray(args.commands) ? args.commands.map(String) : [String(args.command ?? "")];
		const powershellArgs: JsonObject = { command: commands.join("\n") };
		if (typeof args.timeout_seconds === "number") powershellArgs.timeout = args.timeout_seconds;
		return { type: "toolCall", id, name, arguments: powershellArgs };
	}
	return { type: "toolCall", id, name, arguments: args };
}

/**
 * pi's transcript as the AI SDK prompt clinemin's web models read. The system prompt is replaced by the
 * web prompt, and after a round of tool results the continuation note is added as a user message, the
 * way clinemin's runtime did: the web models trim the prompt on that shape.
 */
function toWebPrompt(messages: Message[], systemPrompt: string): LanguageModelV2Prompt {
	const prompt: LanguageModelV2Prompt = [{ role: "system", content: systemPrompt }];
	for (const message of messages) {
		const converted = toWebMessage(message);
		if (converted) prompt.push(converted);
	}
	if (prompt[prompt.length - 1]?.role === "tool") {
		prompt.push({ role: "user", content: [{ type: "text", text: getContinuationNote() }] });
	}
	return prompt;
}

function toWebMessage(message: Message): LanguageModelV2Message | undefined {
	switch (message.role) {
		case "system":
			return undefined;
		case "user": {
			const text =
				typeof message.content === "string"
					? message.content
					: message.content
							.map((part) => (part.type === "text" ? part.text : ""))
							.filter(Boolean)
							.join("\n");
			return { role: "user", content: [{ type: "text", text }] };
		}
		case "assistant": {
			const content: Extract<LanguageModelV2Message, { role: "assistant" }>["content"] = [];
			for (const part of message.content) {
				if (part.type === "text") content.push({ type: "text", text: part.text });
				else if (part.type === "thinking") content.push({ type: "reasoning", text: part.thinking });
				else
					content.push({
						type: "tool-call",
						toolCallId: part.id,
						toolName: PI_TO_CLINE_TOOL[part.name] ?? part.name,
						input: part.arguments,
					});
			}
			return { role: "assistant", content };
		}
		case "toolResult": {
			const text = message.content.map((part) => (part.type === "text" ? part.text : "[image]")).join("\n");
			return {
				role: "tool",
				content: [
					{
						type: "tool-result",
						toolCallId: message.toolCallId,
						toolName: PI_TO_CLINE_TOOL[message.toolName] ?? message.toolName,
						output: message.isError ? { type: "error-text", value: text } : { type: "text", value: text },
					},
				],
			};
		}
	}
}
