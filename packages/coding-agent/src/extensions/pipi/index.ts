// pipi's built-in extension: browser-driven web-chat providers and the tools they need.

import type { ExtensionAPI } from "../../core/extensions/types.ts";
import { registerBackgroundBash } from "./background-bash.ts";
import { registerCommandStats } from "./command-usage.ts";
import { registerLlamaServer } from "./llama-server.ts";
import { registerRemote } from "./remote/index.ts";
import { registerThemes } from "./themes.ts";
import { createApplyPatchTool } from "./tools/apply-patch-tool.ts";
import { registerUpdateCommand } from "./update.ts";
import { registerWebCommands } from "./web/commands.ts";
import { createWebStream } from "./web/pi-adapter.ts";
import { WEB_PROVIDERS } from "./web/providers.ts";
import { registerRunBatch } from "./web/runbatch.ts";
import { registerTeam } from "./web/team.ts";

/** Tools a web chat gets: it writes ```powershell fences and patch blocks, nothing else. */
const WEB_TOOLS = ["powershell", "apply_patch"];

const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

/** Registers pipi's providers and tools with pi. */
export default function pipiExtension(pi: ExtensionAPI): void {
	pi.registerTool({ ...createApplyPatchTool(), defaultActive: false });
	registerWebCommands(pi);
	registerUpdateCommand(pi);
	registerRunBatch(pi);
	registerLlamaServer(pi);
	registerThemes(pi);
	registerTeam(pi);
	registerRemote(pi);
	registerCommandStats(pi);
	registerBackgroundBash(pi);

	const webProviderIds = new Set<string>();
	for (const provider of WEB_PROVIDERS) {
		webProviderIds.add(provider.id);
		pi.registerProvider(provider.id, {
			name: provider.name,
			baseUrl: provider.baseUrl,
			apiKey: "browser-session",
			api: "pipi-web",
			models: provider.models.map((model) => ({
				id: model.id,
				name: model.name,
				reasoning: model.reasoning,
				input: ["text"],
				cost: ZERO_COST,
				contextWindow: model.contextWindow,
				maxTokens: 64_000,
			})),
			streamSimple: createWebStream(provider.load),
		});
	}

	// A web chat can only send PowerShell and patches, so its session runs with exactly those tools; the
	// tools in use before are restored when the user switches back to a regular model.
	let toolsBeforeWeb: string[] | undefined;
	const syncTools = (provider: string | undefined) => {
		const onWeb = provider !== undefined && webProviderIds.has(provider);
		if (onWeb && !toolsBeforeWeb) {
			toolsBeforeWeb = pi.getActiveTools();
			pi.setActiveTools(WEB_TOOLS);
		} else if (!onWeb && toolsBeforeWeb) {
			pi.setActiveTools(toolsBeforeWeb);
			toolsBeforeWeb = undefined;
		}
	};
	pi.on("session_start", async (_event, ctx) => syncTools(ctx.model?.provider));
	pi.on("model_select", async (event) => syncTools(event.model.provider));
}
