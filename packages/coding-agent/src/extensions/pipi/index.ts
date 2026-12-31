// pipi's built-in extension: browser-driven web-chat providers and the tools they need.

import type { LanguageModelV2 } from "@ai-sdk/provider";
import type { ExtensionAPI, ExtensionContext } from "../../core/extensions/types.ts";
import { createApplyPatchTool } from "./tools/apply-patch-tool.ts";
import { createDeepSeekWebV2ProviderModule } from "./web/deepseek-web-v2/index.ts";
import { deepseekWebV2Prompts } from "./web/deepseek-web-v2/prompts.ts";
import { createWebStream } from "./web/pi-adapter.ts";
import { SIMPLE_WEB_SYSTEM_PROMPT } from "./web/shared.ts";

/** Tools a web chat gets: it writes ```powershell fences and patch blocks, nothing else. */
const WEB_TOOLS = ["powershell", "apply_patch"];

const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

/** The web-chat providers pipi registers, and their models. */
const WEB_PROVIDERS = new Set(["deepseek-web-v2"]);

/** Registers pipi's providers and tools with pi. */
export default function pipiExtension(pi: ExtensionAPI): void {
	pi.registerTool({ ...createApplyPatchTool(), defaultActive: false });

	const logger = {
		debug: () => {},
		log: () => {},
	};
	const deepseek = createDeepSeekWebV2ProviderModule({}, { logger });
	pi.registerProvider("deepseek-web-v2", {
		name: "DeepSeek (web, browser)",
		baseUrl: "https://chat.deepseek.com",
		apiKey: "browser-session",
		api: "pipi-web",
		models: [
			{
				id: "deepseek-chat",
				name: "DeepSeek Instant (web)",
				reasoning: false,
				input: ["text"],
				cost: ZERO_COST,
				contextWindow: 1_000_000,
				maxTokens: 64_000,
			},
			{
				id: "deepseek-reasoner",
				name: "DeepSeek Deep thinking (web)",
				reasoning: true,
				input: ["text"],
				cost: ZERO_COST,
				contextWindow: 1_000_000,
				maxTokens: 64_000,
			},
		],
		streamSimple: createWebStream({
			create: (modelId) => deepseek.model(modelId) as LanguageModelV2,
			systemPrompt: deepseekWebV2Prompts.default ?? SIMPLE_WEB_SYSTEM_PROMPT,
		}),
	});

	// A web chat can only send PowerShell and patches, so its session runs with exactly those tools; the
	// tools in use before are restored when the user switches back to a regular model.
	let toolsBeforeWeb: string[] | undefined;
	const syncTools = (provider: string | undefined, _ctx: ExtensionContext) => {
		const onWeb = provider !== undefined && WEB_PROVIDERS.has(provider);
		if (onWeb && !toolsBeforeWeb) {
			toolsBeforeWeb = pi.getActiveTools();
			pi.setActiveTools(WEB_TOOLS);
		} else if (!onWeb && toolsBeforeWeb) {
			pi.setActiveTools(toolsBeforeWeb);
			toolsBeforeWeb = undefined;
		}
	};
	pi.on("session_start", async (_event, ctx) => syncTools(ctx.model?.provider, ctx));
	pi.on("model_select", async (event, ctx) => syncTools(event.model.provider, ctx));
}
