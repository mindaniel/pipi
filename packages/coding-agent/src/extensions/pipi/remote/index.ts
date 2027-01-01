// Remote control: share this window so another PC can pick it with `pipi attach` and control it, through a
// Telegram bot's pinned message. Both PCs only need the same bot token. The menu lives in the /phone box;
// `pipi --remote` shares the window at start.

import type { ExtensionAPI, ExtensionContext } from "../../../core/extensions/types.ts";
import { boardKey } from "./frame.ts";
import { RemoteHost } from "./host.ts";
import { Mailbox, Telegram } from "./mailbox.ts";
import { loadBot, readRemote, saveBot } from "./store.ts";

// Kept across /new and /resume, like the phone bridge.
let host: RemoteHost | undefined;

export function registerRemote(pi: ExtensionAPI): void {
	pi.registerFlag("remote", { description: "Share this window for pipi attach on another PC", type: "boolean" });
	pi.on("session_start", async (_event, ctx) => {
		if (host) {
			host.pi = pi;
			host.ctx = ctx;
		} else if (pi.getFlag("remote") === true) share(pi, ctx);
	});
	pi.on("session_shutdown", async (event) => {
		if (event.reason === "quit" || event.reason === "reload") {
			await host?.stop();
			host = undefined;
		} else if (host) host.ctx = undefined;
	});
	pi.on("input", async (event) => {
		host?.onInput(event.text);
	});
	pi.on("message_update", async (event) => host?.onMessageUpdate(event.message));
	pi.on("message_end", async (event) => host?.onMessageEnd(event.message));
	pi.on("tool_execution_start", async (event) => {
		if (!event.parentToolCallId) host?.onToolStart(event.toolName, event.args);
	});
	pi.on("agent_end", async () => host?.onAgentEnd());
}

function share(pi: ExtensionAPI, ctx: ExtensionContext): void {
	const bot = loadBot();
	if (!bot) {
		ctx.ui.notify("Remote control: paste the bot token first (/phone → Remote control).", "error");
		return;
	}
	host = new RemoteHost(pi, ctx, new Mailbox(new Telegram(bot.token), bot.chatId, boardKey(bot.token)));
	void host.run();
	ctx.ui.notify("This chat is shared. On the other PC run: pipi attach", "info");
}

/** The line shown in the /phone box. */
export function remoteLabel(): string {
	if (!readRemote().token) return "Remote control from other PCs: not set up";
	return `Remote control from other PCs: ${host ? "this chat is shared" : "off"}`;
}

/** The remote-control part of the /phone box. */
export async function remoteMenu(pi: ExtensionAPI, ctx: ExtensionContext): Promise<void> {
	const data = readRemote();
	const SHARE = host ? "Stop sharing this chat" : "Share this chat";
	const TOKEN = data.token ? `Change the bot token (now @${data.botName ?? "?"})` : "Paste the bot token";
	const picked = await ctx.ui.select(remoteLabel(), data.token ? [SHARE, TOKEN] : [TOKEN]);
	if (picked === SHARE) {
		if (host) {
			await host.stop();
			host = undefined;
			ctx.ui.notify("This chat is no longer shared.", "info");
		} else share(pi, ctx);
	} else if (picked === TOKEN && (await setupBot(ctx))) share(pi, ctx);
}

/** Token, then the chat with the bot, found from a message sent to it; true when saved. */
async function setupBot(ctx: ExtensionContext): Promise<boolean> {
	const token = (
		await ctx.ui.input("Bot token from @BotFather (use the same one on every PC; it is sealed here)", "")
	)?.trim();
	if (!token) return false;
	const tg = new Telegram(token);
	let botName: string;
	try {
		botName = (await tg.getMe()).username ?? "your bot";
	} catch (error) {
		ctx.ui.notify(`That token did not work: ${error instanceof Error ? error.message : String(error)}`, "error");
		return false;
	}
	let owner = await tg.findOwnerChat().catch(() => undefined);
	while (!owner) {
		const DONE = "Done";
		const answer = await ctx.ui.select(`Send any message to @${botName} in Telegram, then pick Done.`, [
			DONE,
			"Cancel",
		]);
		if (answer !== DONE) return false;
		owner = await tg.findOwnerChat().catch(() => undefined);
	}
	saveBot({ token, chatId: owner.chatId, botName });
	ctx.ui.notify(`Saved @${botName}${owner.name ? ` (your chat as ${owner.name})` : ""}.`, "info");
	return true;
}
