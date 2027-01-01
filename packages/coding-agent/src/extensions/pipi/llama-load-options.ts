// The two questions `/llama` asks before it loads a model: how much context, and how much thinking.

import type { ExtensionAPI, ExtensionCommandContext } from "../../core/extensions/types.ts";
import type { LlamaClient, LlamaModelInfo } from "../llama/client.ts";
import type { LlamaUi } from "../llama/ui.ts";
import { listModels, parseContext, setContext } from "./llama-models.ts";

const CONTEXT_SIZES = [16, 32, 64, 128, 256, 400, 700, 1024].map((k) => k * 1024);
const THINKING = ["off", "minimal", "low", "medium", "high", "xhigh"] as const;

export interface LlamaLoadOptions {
	thinking: (typeof THINKING)[number];
}

function label(size: number): string {
	return size === 1024 * 1024 ? "1m" : `${Math.round(size / 1024)}k`;
}

/**
 * Asks for context then thinking, and writes the context to models.ini so the load that follows uses it.
 * Undefined when either question was escaped: nothing is changed and nothing should load.
 */
export async function askLoadOptions(
	pi: ExtensionAPI,
	ctx: ExtensionCommandContext,
	ui: LlamaUi,
	client: LlamaClient,
	target: LlamaModelInfo,
): Promise<LlamaLoadOptions | undefined> {
	// Only a model in models.ini can be given its own context size.
	let size: number | undefined;
	if (listModels().some((m) => m.name === target.id)) {
		const args = target.status.args ?? [];
		const current = Number(args[args.indexOf("--ctx-size") + 1]) || undefined;
		const keep = current ? `Keep ${label(current)}` : "Keep as set";
		const choice = await ui.select(`Context for ${target.id}`, [
			keep,
			...CONTEXT_SIZES.filter((s) => s !== current).map(label),
		]);
		if (!choice) return undefined;
		if (choice !== keep) size = parseContext(choice);
	}

	// What a model can do is only known once it has run: until then offer the usual levels.
	const known = ctx.modelRegistry.find("llama.cpp", target.id);
	const levels = THINKING.filter((level) =>
		known?.reasoning ? known.thinkingLevelMap?.[level] !== null : ["off", "low", "medium", "high"].includes(level),
	);
	const now = pi.getThinkingLevel();
	const ordered = [...levels].sort((a, b) => Number(b === now) - Number(a === now));
	const thinking = await ui.select(`Thinking for ${target.id}`, ordered);
	if (!thinking) return undefined;

	if (size) {
		setContext(target.id, size);
		await client.list({ reload: true, signal: AbortSignal.timeout(15_000) });
	}
	return { thinking: thinking as LlamaLoadOptions["thinking"] };
}

/** Makes the freshly loaded model the session's model, with the chosen thinking level. */
export async function useLoadedModel(
	pi: ExtensionAPI,
	ctx: ExtensionCommandContext,
	id: string,
	options: LlamaLoadOptions,
): Promise<void> {
	const model = ctx.modelRegistry.find("llama.cpp", id);
	if (!model || !(await pi.setModel(model))) return;
	pi.setThinkingLevel(options.thinking);
	// The level actually set can differ: a model may only think on or off.
	ctx.ui.notify(`Using ${id}: context ${label(model.contextWindow)}, thinking ${pi.getThinkingLevel()}.`, "info");
}
