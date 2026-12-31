// pipi's web-chat slash commands: /findchat, /paste, /loginweb, /profile, /note, /temporary.

import type { ExtensionAPI, ExtensionCommandContext } from "../../../core/extensions/types.ts";
import { bindChatKey } from "./tool-pipeline/chat-target.ts";
import {
	DEFAULT_CONTINUATION_NOTE,
	getContinuationNote,
	PASTE_CARRIER_PROMPT,
	setContinuationNote,
} from "./tool-pipeline/continuation-note.ts";
import { setPendingInjectedReply } from "./tool-pipeline/injected-reply.ts";
import { readTemporaryChat, TEMPORARY_CHAT_SUPPORT, writeTemporaryChat } from "./tool-pipeline/temporary-chat.ts";

/** One saved web chat, as every provider's chat registry lists it. */
interface WebChatEntry {
	chatKey: string;
	sessionId: string;
	lastActive: string;
	title?: string;
}

/** A provider's saved-chat list and how to reopen one. */
interface ChatRegistry {
	list: () => WebChatEntry[];
	open: (sessionId: string) => Promise<unknown>;
	refreshTitles?: () => Promise<unknown>;
}

// Loaded on use, like the providers themselves (see providers.ts).
const REGISTRIES: Record<string, () => Promise<ChatRegistry>> = {
	"deepseek-web-v2": async () => {
		const m = await import("./deepseek-web-v2/index.ts");
		return {
			list: m.listDeepSeekWebV2Chats,
			open: m.openDeepSeekWebV2Chat,
			refreshTitles: () => m.refreshDeepSeekChatTitles(),
		};
	},
	"qwen-web": async () => {
		const m = await import("./qwen-web/chat-registry.ts");
		return { list: m.listQwenWebChats, open: m.openQwenWebChat };
	},
	"claude-web": async () => {
		const m = await import("./claude-web/chat-registry.ts");
		return { list: m.listClaudeWebChats, open: m.openClaudeWebChat };
	},
	"chatgpt-web": async () => {
		const m = await import("./chatgpt-web/chat-registry.ts");
		return { list: m.listChatGPTWebChats, open: m.openChatGPTWebChat };
	},
	"gemini-web": async () => {
		const m = await import("./gemini-web/chat-registry.ts");
		return { list: m.listGeminiWebChats, open: m.openGeminiWebChat };
	},
	"grok-web": async () => {
		const m = await import("./grok-web/chat-registry.ts");
		return { list: m.listGrokWebChats, open: m.openGrokWebChat };
	},
	"kimi-web": async () => {
		const m = await import("./kimi-web/chat-registry.ts");
		return { list: m.listKimiWebChats, open: m.openKimiWebChat };
	},
	"copilot-web": async () => {
		const m = await import("./copilot-web/chat-registry.ts");
		return { list: m.listCopilotWebChats, open: m.openCopilotWebChat };
	},
};

/** Registers the web-chat slash commands. */
export function registerWebCommands(pi: ExtensionAPI): void {
	pi.registerCommand("findchat", {
		description: "Reopen a saved web chat and pin this session to it",
		handler: async (_args, ctx) => findChat(ctx),
	});

	pi.registerCommand("paste", {
		description: "Use a web reply you copied from the browser as the model's answer (after a lost reply)",
		handler: async (args, ctx) => {
			const provider = webProvider(ctx);
			if (!provider) return;
			const text = args.trim() || (await ctx.ui.editor("Paste the reply from the browser"))?.trim();
			if (!text) return;
			setPendingInjectedReply(text, provider);
			pi.sendUserMessage(PASTE_CARRIER_PROMPT);
		},
	});

	pi.registerCommand("loginweb", {
		description: "Open a web provider's sign-in page in pipi's browser (default: the current model's provider)",
		handler: async (args, ctx) => {
			const providers = Object.keys(REGISTRIES);
			const requested = args.trim();
			const current = ctx.model?.provider;
			const provider =
				(requested && providers.find((id) => id === requested || id.startsWith(requested))) ||
				(current && REGISTRIES[current] ? current : await ctx.ui.select("Sign in to which site?", providers));
			if (!provider) return;
			const { openWebProviderLogin } = await import("./web-login.ts");
			const result = await openWebProviderLogin(provider);
			ctx.ui.notify(
				`${result.outcome === "launched" ? "Opened" : "Brought forward"} ${result.name} (${result.url}) in profile "${result.profile}". Sign in there, then send your message.`,
				"info",
			);
		},
	});

	pi.registerCommand("profile", {
		description: "Switch, add, rename or delete browser profiles (one set of web logins each)",
		handler: async (_args, ctx) => manageProfiles(ctx),
	});

	pi.registerCommand("note", {
		description: "Show or set the note sent to web chats after each round of tool results",
		handler: async (args, ctx) => {
			const value = args.trim();
			if (!value) {
				ctx.ui.notify(`Note: ${getContinuationNote()}`, "info");
				return;
			}
			setContinuationNote(value === "reset" ? DEFAULT_CONTINUATION_NOTE : value);
			ctx.ui.notify(`Note set: ${getContinuationNote()}`, "info");
		},
	});

	pi.registerCommand("temporary", {
		description: "Toggle opening new web chats as temporary (incognito) chats",
		handler: async (args, ctx) => {
			const value = args.trim().toLowerCase();
			const on = value === "on" ? true : value === "off" ? false : !readTemporaryChat();
			writeTemporaryChat(on);
			const supported = Object.entries(TEMPORARY_CHAT_SUPPORT)
				.filter(([, method]) => method !== "none")
				.map(([id]) => id)
				.join(", ");
			ctx.ui.notify(`Temporary chats ${on ? "on" : "off"} (supported by ${supported}).`, "info");
		},
	});
}

const NEW_PROFILE = "+ New profile";
const RENAME_PROFILE = "Rename a profile";
const DELETE_PROFILE = "Delete a profile";

async function manageProfiles(ctx: ExtensionCommandContext): Promise<void> {
	const profiles = await import("./tool-pipeline/browser-profiles.ts");
	const list = profiles.listBrowserProfiles();
	const active = profiles.getActiveBrowserProfile();
	const labelOf = (entry: (typeof list)[number]) =>
		`${entry.name === active ? "* " : "  "}${profiles.describeBrowserProfile(entry)}`;
	const labels = list.map(labelOf);
	const picked = await ctx.ui.select(`Browser profile (active: ${active})`, [
		...labels,
		NEW_PROFILE,
		RENAME_PROFILE,
		DELETE_PROFILE,
	]);
	if (!picked) return;
	if (picked === NEW_PROFILE) {
		const name = await ctx.ui.input("New profile name", "work");
		if (!name?.trim()) return;
		const created = profiles.createBrowserProfile(name);
		profiles.setActiveBrowserProfile(created.name);
		ctx.ui.notify(`Created and switched to "${created.name}". Use /loginweb to sign in to each site.`, "info");
		return;
	}
	if (picked === RENAME_PROFILE || picked === DELETE_PROFILE) {
		const which = await ctx.ui.select(picked, labels);
		if (!which) return;
		const entry = list[labels.indexOf(which)];
		if (picked === RENAME_PROFILE) {
			const label = await ctx.ui.input(`New name for "${entry.name}"`, entry.label ?? "");
			if (label === undefined) return;
			profiles.setBrowserProfileLabel(entry.name, label.trim() || undefined);
			ctx.ui.notify(`Renamed "${entry.name}".`, "info");
			return;
		}
		const ok = await ctx.ui.confirm(
			`Delete profile "${entry.name}"?`,
			"Its browser data, including every site login in it, is deleted and cannot be recovered.",
		);
		if (!ok) return;
		profiles.deleteBrowserProfile(entry.name);
		ctx.ui.notify(`Deleted profile "${entry.name}".`, "info");
		return;
	}
	const entry = list[labels.indexOf(picked)];
	profiles.setActiveBrowserProfile(entry.name);
	ctx.ui.notify(`Switched to profile "${entry.name}". The next web turn uses its logins.`, "info");
}

/** The current model's provider when it is a web chat; otherwise says so and returns undefined. */
function webProvider(ctx: ExtensionCommandContext): string | undefined {
	const provider = ctx.model?.provider;
	if (provider && REGISTRIES[provider]) return provider;
	ctx.ui.notify("This command works with a web-chat model (pick one with /model).", "warning");
	return undefined;
}

async function findChat(ctx: ExtensionCommandContext): Promise<void> {
	const provider = webProvider(ctx);
	if (!provider) return;
	const registry = await REGISTRIES[provider]();
	// Best effort: the site's chat names need the provider's browser already running.
	await registry.refreshTitles?.().catch(() => undefined);
	const chats = registry.list();
	if (chats.length === 0) {
		ctx.ui.notify("No saved chats for this provider yet. Send a message first.", "info");
		return;
	}
	const labels = chats.map(
		(chat) =>
			`${chat.title ?? "(untitled)"}  ·  ${chat.lastActive.slice(0, 16).replace("T", " ")}  ·  ${chat.sessionId}`,
	);
	const picked = await ctx.ui.select("Reopen a chat", labels);
	if (!picked) return;
	const chat = chats[labels.indexOf(picked)];
	await registry.open(chat.sessionId);
	bindChatKey(provider, chat.chatKey, ctx.sessionManager.getSessionId());
	ctx.ui.notify(`Opened the chat; this session now sends to it.`, "info");
}
