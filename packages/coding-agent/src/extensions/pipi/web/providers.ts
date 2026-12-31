// The browser-driven web-chat providers pipi registers, and how each one's code is loaded.
//
// Each provider's code (browser driving, capture, prompt building) is imported only on that provider's first
// request. pi's usual rule is top-level imports only; here the lazy import is the point: eight providers'
// worth of code must not slow down every pipi start, most of which never touch a web chat.

import type { LanguageModelV2 } from "@ai-sdk/provider";
import type { WebModelLoader, WebModelSource } from "./pi-adapter.ts";
import type { GatewayProviderContext, WebProviderPrompts } from "./shared.ts";
import type { ProviderFactoryResult } from "./types.ts";

/** One model a web provider offers. */
export interface WebModelSpec {
	id: string;
	name: string;
	reasoning: boolean;
	contextWindow: number;
}

/** One web-chat provider: its pi id, display name, models and loader. */
export interface WebProviderSpec {
	id: string;
	name: string;
	baseUrl: string;
	models: WebModelSpec[];
	load: WebModelLoader;
}

type Factory = (config: Record<string, unknown>, context: GatewayProviderContext) => ProviderFactoryResult;

const quietLogger = { debug: () => {}, log: () => {} };

/** Builds a loader from a provider's factory and prompts, with the shared fallback prompt. */
function loader(load: () => Promise<{ factory: Factory; prompts: WebProviderPrompts }>): WebModelLoader {
	return async (): Promise<WebModelSource> => {
		const [{ factory, prompts }, shared] = await Promise.all([load(), import("./shared.ts")]);
		const module = factory({}, { logger: quietLogger });
		return {
			create: (modelId) => module.model(modelId) as LanguageModelV2,
			systemPrompt: prompts.default ?? shared.SIMPLE_WEB_SYSTEM_PROMPT,
		};
	};
}

const M = 1_000_000;

/** Every web provider, in the order /model lists them. */
export const WEB_PROVIDERS: WebProviderSpec[] = [
	{
		id: "deepseek-web-v2",
		name: "DeepSeek (web, browser)",
		baseUrl: "https://chat.deepseek.com",
		models: [
			{ id: "deepseek-chat", name: "DeepSeek Instant (web)", reasoning: false, contextWindow: M },
			{ id: "deepseek-reasoner", name: "DeepSeek Deep thinking (web)", reasoning: true, contextWindow: M },
		],
		load: loader(async () => {
			const [m, p] = await Promise.all([
				import("./deepseek-web-v2/index.ts"),
				import("./deepseek-web-v2/prompts.ts"),
			]);
			return { factory: m.createDeepSeekWebV2ProviderModule, prompts: p.deepseekWebV2Prompts };
		}),
	},
	{
		id: "qwen-web",
		name: "Qwen (web, browser)",
		baseUrl: "https://chat.qwen.ai",
		models: [
			{ id: "qwen-thinking", name: "Qwen Thinking (web)", reasoning: true, contextWindow: M },
			{ id: "qwen-fast", name: "Qwen Fast (web)", reasoning: false, contextWindow: M },
		],
		load: loader(async () => {
			const [m, p] = await Promise.all([import("./qwen-web/index.ts"), import("./qwen-web/prompts.ts")]);
			return { factory: m.createQwenWebProviderModule, prompts: p.qwenWebPrompts };
		}),
	},
	{
		id: "claude-web",
		name: "Claude (web, browser)",
		baseUrl: "https://claude.ai",
		models: [{ id: "claude-auto", name: "Claude (web)", reasoning: false, contextWindow: M }],
		load: loader(async () => {
			const [m, p] = await Promise.all([import("./claude-web/index.ts"), import("./claude-web/prompts.ts")]);
			return { factory: m.createClaudeWebProviderModule, prompts: p.claudeWebPrompts };
		}),
	},
	{
		id: "chatgpt-web",
		name: "ChatGPT (web, browser)",
		baseUrl: "https://chatgpt.com",
		models: [{ id: "gpt-auto", name: "ChatGPT (web)", reasoning: false, contextWindow: M }],
		load: loader(async () => {
			const [m, p] = await Promise.all([import("./chatgpt-web/index.ts"), import("./chatgpt-web/prompts.ts")]);
			return { factory: m.createChatGPTWebProviderModule, prompts: p.chatgptWebPrompts };
		}),
	},
	{
		id: "gemini-web",
		name: "Gemini (web, browser)",
		baseUrl: "https://gemini.google.com",
		models: [
			{ id: "gemini-pro", name: "Gemini Pro (web)", reasoning: true, contextWindow: M },
			{ id: "gemini-flash", name: "Gemini Flash (web)", reasoning: false, contextWindow: M },
			{ id: "gemini-flash-lite", name: "Gemini Flash-Lite (web)", reasoning: false, contextWindow: M },
		],
		load: loader(async () => {
			const [m, p] = await Promise.all([import("./gemini-web/index.ts"), import("./gemini-web/prompts.ts")]);
			return { factory: m.createGeminiWebProviderModule, prompts: p.geminiWebPrompts };
		}),
	},
	{
		id: "grok-web",
		name: "Grok (web, browser)",
		baseUrl: "https://grok.com",
		models: [{ id: "grok-auto", name: "Grok (web)", reasoning: false, contextWindow: M }],
		load: loader(async () => {
			const [m, p] = await Promise.all([import("./grok-web/index.ts"), import("./grok-web/prompts.ts")]);
			return { factory: m.createGrokWebProviderModule, prompts: p.grokWebPrompts };
		}),
	},
	{
		id: "kimi-web",
		name: "Kimi (web, browser)",
		baseUrl: "https://www.kimi.com",
		models: [{ id: "kimi-auto", name: "Kimi (web)", reasoning: false, contextWindow: M }],
		load: loader(async () => {
			const [m, p] = await Promise.all([import("./kimi-web/index.ts"), import("./kimi-web/prompts.ts")]);
			return { factory: m.createKimiWebProviderModule, prompts: p.kimiWebPrompts };
		}),
	},
	{
		id: "copilot-web",
		name: "Copilot (web, browser)",
		baseUrl: "https://copilot.microsoft.com",
		models: [{ id: "copilot-auto", name: "Copilot (web)", reasoning: false, contextWindow: 128_000 }],
		load: loader(async () => {
			const [m, p] = await Promise.all([import("./copilot-web/index.ts"), import("./copilot-web/prompts.ts")]);
			return { factory: m.createCopilotWebProviderModule, prompts: p.copilotWebPrompts };
		}),
	},
];
