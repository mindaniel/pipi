// /remote: share this chat so another PC can control it, or control a chat shared on another PC, in this
// same window: you type as usual, its messages show as usual. Both PCs only need the same Telegram bot token;
// `pipi --remote` shares the window at start. Each chat keeps its setting (shared, or controlling which chat):
// opening the chat again, or the restart after /update, turns it back on.

import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Container, Markdown, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
	ReplacedSessionContext,
} from "../../../core/extensions/types.ts";
import { UserMessageComponent } from "../../../modes/interactive/components/user-message.ts";
import { getMarkdownTheme } from "../../../modes/interactive/theme/theme.ts";
import { controlling, getControlling, setControlling } from "./control-state.ts";
import { RemoteController, type TurnView } from "./controller.ts";
import { fetchFile, mimeOf, saveUnique, sendFile } from "./files.ts";
import { boardKey, clock, doneLine, duration, type FileRef, randomId, sentLine, type Turn } from "./frame.ts";
import { RemoteHost } from "./host.ts";
import { Mailbox, Telegram } from "./mailbox.ts";
import { readBeacon, saveBeacon } from "./phone.ts";
import { type ChatRemote, chatRemote, loadBot, readRemote, saveBot, setChatRemote, writeRemote } from "./store.ts";

const LIVE_WIDGET = "remote-live";
/** Lines of the reply shown while it is written in the controlled chat. */
const LIVE_LINES = 15;
const QR_WIDGET = "remote-qr";
const SEND_FILE = "send_file";
/** Files the controlled chat sends land here. */
const DOWNLOADS = path.join(os.homedir(), "Downloads", "pipi-remote");
const USER = "remote-user";
const REPLY = "remote-reply";

// Kept across /new and /resume, which load the extension again for the new session.
let host: RemoteHost | undefined;
/** `--remote` shares the first chat only; later chats follow their own setting. */
let started = false;

/** What a controlled chat is shown in: the window after /remote, or a reopened chat. */
type View = Pick<ReplacedSessionContext, "ui" | "sessionManager" | "sendMessage">;

export function registerRemote(pi: ExtensionAPI): void {
	pi.registerFlag("remote", { description: "Share this chat for /remote on another PC", type: "boolean" });
	pi.registerMessageRenderer<{ from: string; times?: string }>(USER, (message, _options, theme) => {
		const box = new Container();
		const head = [message.details?.from, message.details?.times].filter(Boolean).join(" · ");
		box.addChild(new Text(theme.fg("dim", head), 1, 0));
		box.addChild(new UserMessageComponent(String(message.content)));
		return box;
	});
	pi.registerMessageRenderer<{ tools: string[]; times?: string }>(REPLY, (message, { outputPad, expanded }, theme) => {
		const box = new Container();
		const tools = message.details?.tools ?? [];
		if (tools.length) {
			const lines = expanded ? tools : tools.slice(-3);
			const more = tools.length > lines.length ? ` (+${tools.length - lines.length} more)` : "";
			box.addChild(new Text(theme.fg("dim", lines.map((t) => `· ${t}`).join("\n") + more), outputPad, 0));
		}
		box.addChild(new Markdown(String(message.content), outputPad, 0, getMarkdownTheme()));
		if (message.details?.times) box.addChild(new Text(theme.fg("dim", message.details.times), outputPad, 0));
		return box;
	});

	pi.on("session_start", async (_event, ctx) => {
		const kept = chatRemote(ctx.sessionManager.getSessionFile());
		const first = !started;
		started = true;
		if (host && kept?.kind === "share" && kept.id === host.id) {
			host.pi = pi;
			host.ctx = ctx;
			fileTool(pi, true);
			return;
		}
		// Another chat: sharing is per chat.
		await host?.stop();
		host = undefined;
		if (kept?.kind === "share" || (!kept && first && pi.getFlag("remote") === true)) share(pi, ctx, kept?.id);
		else if (kept?.kind === "control") void reconnect(pi, ctx, kept);
	});
	pi.on("session_shutdown", async (event) => {
		if (event.reason === "quit" || event.reason === "reload") {
			await host?.stop();
			host = undefined;
			await getControlling()?.control.stop();
			setControlling(undefined);
			return;
		}
		if (host) host.ctx = undefined;
		// Leaving the controlled view (/new, /resume) ends the control; its messages stay in that session.
		const leaving = getControlling();
		if (leaving) {
			await leaving.control.stop();
			setControlling(undefined);
		}
	});
	pi.on("input", async (event, ctx) => {
		const current = getControlling();
		if (current && controlling(ctx)) {
			const control = current.control;
			const text = event.text.trim();
			const stop = /^\/stop$/i.test(text);
			if (text) {
				ctx.ui.setWidget(LIVE_WIDGET, [stop ? "stopping…" : "sending…"]);
				void control.ask(stop ? "stop" : "prompt", stop ? undefined : text).then((result) => {
					if (result.s !== 200) ctx.ui.notify(`Not sent: ${result.b ?? result.s}`, "error");
				});
			}
			return { action: "handled" };
		}
		host?.onInput(event.text, event.streamingBehavior !== undefined);
		return { action: "continue" };
	});
	pi.on("message_start", async (event) => host?.onUserMessage(event.message));
	pi.on("message_update", async (event) => host?.onMessageUpdate(event.message));
	pi.on("message_end", async (event) => host?.onMessageEnd(event.message));
	pi.on("tool_execution_start", async (event) => {
		if (!event.parentToolCallId) host?.onToolStart(event.toolName, event.args);
	});
	pi.on("agent_end", async () => host?.onAgentEnd());

	pi.registerTool({
		name: SEND_FILE,
		label: SEND_FILE,
		description:
			"Send a file from this computer to the user on their phone or other PC (they control this chat remotely). Use it when they ask for a file, or to hand over something they cannot see from there, such as a report or a picture.",
		parameters: Type.Object({ path: Type.String({ description: "Path of the file to send" }) }),
		defaultActive: false,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			if (!host) throw new Error("This chat is not shared (/remote → Share this chat).");
			const text = await host.sendFile(path.resolve(ctx.cwd, params.path));
			return { content: [{ type: "text", text }], details: {} };
		},
	});

	pi.registerCommand("remote", {
		description: "Share this chat with another PC, or control a chat shared there (Telegram bot)",
		handler: async (_args, ctx) => remoteMenu(pi, ctx),
	});
}

function mailbox(): Mailbox | undefined {
	const bot = loadBot();
	return bot ? new Mailbox(new Telegram(bot.token), bot.chatId, boardKey(bot.token)) : undefined;
}

/** send_file is offered to the model only while this chat is shared. */
function fileTool(pi: ExtensionAPI, on: boolean): void {
	const active = pi.getActiveTools().filter((name) => name !== SEND_FILE);
	pi.setActiveTools(on ? [...active, SEND_FILE] : active);
}

function share(pi: ExtensionAPI, ctx: ExtensionContext, id?: string): void {
	const box = mailbox();
	if (!box) {
		ctx.ui.notify("Remote: paste the bot token first (/remote).", "error");
		return;
	}
	host = new RemoteHost(id ?? randomId(), pi, ctx, box);
	setChatRemote(ctx.sessionManager.getSessionFile(), { kind: "share", id: host.id });
	void host.run();
	fileTool(pi, true);
	// PCs set up before the chat id was kept in the bot: leave it there now, for the next PC.
	const key = boardKey(loadBot()?.token ?? "");
	void readBeacon(box.tg, key)
		.then((found) => (found === undefined ? saveBeacon(box.tg, key, box.chatId) : undefined))
		.catch(() => undefined);
	ctx.ui.notify("This chat is shared. Another PC: /remote → Control another chat. Phone: scan the code.", "info");
}

async function remoteMenu(pi: ExtensionAPI, ctx: ExtensionCommandContext): Promise<void> {
	ctx.ui.setWidget(QR_WIDGET, undefined);
	const data = readRemote();
	const TOKEN = data.token ? `Change the bot token (now @${data.botName ?? "?"})` : "Paste the bot token";
	if (!data.token) {
		if (await setupBot(ctx)) await remoteMenu(pi, ctx);
		return;
	}
	const SHARE = host ? "Stop sharing this chat" : "Share this chat";
	const CONTROL = "Control another chat";
	const QR = "Show the QR code for the phone";
	const controller = getControlling();
	const SEND = controller ? `Send a file to ${controller.name}` : "";
	const STOP_TURN = controller ? `Stop the turn running on ${controller.name}` : "";
	const LEAVE = controller ? `Stop controlling ${controller.name}` : "";
	const options = [controller ? "" : SHARE, CONTROL, SEND, STOP_TURN, LEAVE, QR, TOKEN].filter(Boolean);
	const title = controller ? `Controlling ${controller.name}` : host ? "This chat is shared" : "Remote";
	const picked = await ctx.ui.select(title, options);
	if (picked === SHARE) {
		if (host) {
			await host.stop();
			host = undefined;
			fileTool(pi, false);
			setChatRemote(ctx.sessionManager.getSessionFile(), undefined);
			ctx.ui.notify("This chat is no longer shared.", "info");
		} else {
			share(pi, ctx);
			if (host) await showQr(ctx);
		}
	} else if (picked === QR) await showQr(ctx);
	else if (picked === CONTROL) await control(pi, ctx);
	else if (picked === SEND && controller) await sendFiles(ctx, controller.control, controller.name);
	else if (picked === STOP_TURN && controller) void controller.control.ask("stop");
	else if (picked === LEAVE && controller) {
		await controller.control.stop();
		setControlling(undefined);
		setChatRemote(ctx.sessionManager.getSessionFile(), undefined);
		ctx.ui.setWidget(LIVE_WIDGET, undefined);
		ctx.ui.notify("Stopped controlling. This window is yours again (/new for a fresh chat).", "info");
	} else if (picked === TOKEN && (await setupBot(ctx))) ctx.ui.notify("Bot token saved.", "info");
}

/** Sends files from this PC to the controlled chat, with an optional message. */
async function sendFiles(ctx: ExtensionCommandContext, control: RemoteController, name: string): Promise<void> {
	const typed = (await ctx.ui.input(`File(s) to send to ${name} (paths, separated by ;)`, ""))?.trim();
	if (!typed) return;
	const files = typed
		.split(";")
		.map((p) => p.trim().replace(/^"|"$/g, ""))
		.filter(Boolean)
		.map((p) => path.resolve(ctx.cwd, p));
	const message = (await ctx.ui.input("Message with them (optional)", ""))?.trim() ?? "";
	const refs: FileRef[] = [];
	const up = Date.now();
	try {
		for (const file of files) {
			ctx.ui.setWidget(LIVE_WIDGET, [`Uploading ${path.basename(file)}…`]);
			const data = readFileSync(file);
			const fileName = path.basename(file);
			refs.push(
				await sendFile(control.box.tg, control.box.chatId, control.box.key, {
					name: fileName,
					mime: mimeOf(fileName),
					data,
				}),
			);
		}
	} catch (error) {
		ctx.ui.setWidget(LIVE_WIDGET, undefined);
		ctx.ui.notify(`Not sent: ${error instanceof Error ? error.message : String(error)}`, "error");
		return;
	}
	ctx.ui.setWidget(LIVE_WIDGET, [`Sending to ${name}…`]);
	ctx.ui.notify(
		`Uploaded ${refs.length} file${refs.length === 1 ? "" : "s"} in ${duration(Date.now() - up)}.`,
		"info",
	);
	const result = await control.ask("prompt", message, refs, up);
	ctx.ui.setWidget(LIVE_WIDGET, undefined);
	if (result.s !== 200) ctx.ui.notify(`Not sent: ${result.b ?? result.s}`, "error");
}

/** Lists the chats shared on the board, opens the picked one in a new local view and connects. */
async function control(pi: ExtensionAPI, ctx: ExtensionCommandContext): Promise<void> {
	const box = mailbox();
	if (!box) return;
	try {
		await box.read();
	} catch (error) {
		ctx.ui.notify(`Remote: ${error instanceof Error ? error.message : String(error)}`, "error");
		return;
	}
	const now = Date.now();
	const hosts = Object.entries(box.board.hosts).filter(([id, h]) => id !== host?.id && now - h.seen < 30 * 60_000);
	if (!hosts.length) {
		ctx.ui.notify("No shared chats. On the other PC: /remote → Share this chat.", "info");
		return;
	}
	const labels = hosts.map(([, h]) => `${h.name} · ${h.info}${h.busy ? " (working)" : ""}`);
	const picked = await ctx.ui.select("Control which chat?", labels);
	const chosen = hosts[labels.indexOf(picked ?? "")];
	if (!chosen) return;
	const [hostId, slot] = chosen;

	await getControlling()?.control.stop();
	setControlling(undefined);
	if (host) {
		// One job per window: the shared chat would be replaced by the controlled one.
		await host.stop();
		host = undefined;
		fileTool(pi, false);
	}
	const data = readRemote();
	const deviceId = data.deviceId ?? randomId(4);
	if (!data.deviceId) writeRemote({ ...data, deviceId });

	// Only the context handed to withSession is valid after the switch; the captured pi and ctx are not.
	await ctx.newSession({
		setup: async (sessionManager) => {
			sessionManager.appendSessionInfo(`Remote: ${slot.name}`);
		},
		withSession: async (view) => {
			setChatRemote(view.sessionManager.getSessionFile(), { kind: "control", host: hostId, name: slot.name });
			await attach(view, box, deviceId, hostId, slot.name, 0);
		},
	});
}

/** A chat that controlled another PC's chat, opened again: connects to it again, showing what it missed. */
async function reconnect(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	kept: Extract<ChatRemote, { kind: "control" }>,
): Promise<void> {
	const box = mailbox();
	if (!box) return;
	const data = readRemote();
	const deviceId = data.deviceId ?? randomId(4);
	if (!data.deviceId) writeRemote({ ...data, deviceId });
	await getControlling()?.control.stop();
	const since = Date.parse(ctx.sessionManager.getLeafEntry()?.timestamp ?? "") || 0;
	const view: View = {
		ui: ctx.ui,
		sessionManager: ctx.sessionManager,
		sendMessage: async (message) => pi.sendMessage(message),
	};
	await attach(view, box, deviceId, kept.host, kept.name, since);
}

/** Shows the chat `hostId` in `view` and sends what is typed there to it; its history after `since` comes first. */
async function attach(
	view: View,
	box: Mailbox,
	deviceId: string,
	hostId: string,
	name: string,
	since: number,
): Promise<void> {
	const live = (turn: Turn) => {
		// The reply so far, as the phone shows it; the last lines only, so the box stays above the editor.
		const lines = turn.text.split("\n").filter(Boolean).slice(-LIVE_LINES);
		const steps = turn.tools.length ? ` · ${turn.tools.length} step${turn.tools.length === 1 ? "" : "s"}` : "";
		const doing =
			turn.stage === "thinking"
				? "is thinking…"
				: turn.stage === "tool"
					? `is running ${turn.tools.at(-1) ?? "a tool"}…`
					: "is writing…";
		view.ui.setWidget(LIVE_WIDGET, [`${name} ${doing}${steps}  (/stop stops it)`, ...lines]);
	};
	// Sent after the view may be gone (left with /new): nothing to show it in then.
	const post = (message: Parameters<typeof view.sendMessage>[0]) => view.sendMessage(message).catch(() => undefined);
	const turnView: TurnView = {
		started: (turn) => {
			view.ui.setWidget(LIVE_WIDGET, undefined);
			void post({
				customType: USER,
				content: turn.user,
				display: true,
				details: { from: turn.from, times: sentLine(turn.at) },
			});
		},
		progress: live,
		finished: (turn) => {
			view.ui.setWidget(LIVE_WIDGET, undefined);
			void post({
				customType: REPLY,
				content: turn.text || "(no text)",
				display: true,
				details: { tools: turn.tools, times: doneLine(turn.at, Date.now()) },
			});
			for (const ref of turn.files ?? []) {
				const began = Date.now();
				void fetchFile(box.tg, box.key, ref)
					.then((data) => {
						const saved = saveUnique(DOWNLOADS, ref.name, data);
						const took = duration(Date.now() - began);
						view.ui.notify(`${name} sent ${ref.name}: saved to ${saved} (${took})`, "info");
					})
					.catch((error: Error) => view.ui.notify(`Could not fetch ${ref.name}: ${error.message}`, "error"));
			}
		},
		trouble: (message) => view.ui.setStatus("remote", `remote: ${message}`),
	};
	const control = new RemoteController(box, deviceId, hostId, turnView);
	setControlling({ control, sessionId: view.sessionManager.getSessionId(), name });
	void control.run();
	view.ui.setWidget(LIVE_WIDGET, [`Connecting to ${name}…`]);
	const history = await control.ask("history");
	view.ui.setWidget(LIVE_WIDGET, undefined);
	if (history.s === 200 && history.b)
		for (const entry of JSON.parse(history.b) as { role: string; text: string; at?: number }[]) {
			if (since && (entry.at ?? 0) <= since) continue;
			const times = entry.at ? clock(entry.at) : "";
			await view.sendMessage(
				entry.role === "user"
					? { customType: USER, content: entry.text, display: true, details: { from: name, times } }
					: { customType: REPLY, content: entry.text, display: true, details: { tools: [], times } },
			);
		}
	control.showing = true;
	view.ui.setStatus("remote", `controlling ${name}`);
	view.ui.notify(`Controlling ${name}. Type as usual; /stop stops its turn; /remote to leave.`, "info");
}

/** The phone page (web/), published on GitHub Pages. */
const SITE = "https://mindaniel.github.io/minh-mobile/pipi/";

/**
 * A QR code that opens the phone page already connected: the token rides after "#", which browsers never send
 * to the site, and the page takes it out of the address at once. Dark squares on light whatever the theme.
 */
async function showQr(ctx: ExtensionContext): Promise<void> {
	const bot = loadBot();
	if (!bot) return;
	const url = `${SITE}#t=${encodeURIComponent(bot.token)}`;
	// Loaded only when a code is shown: the encoder is not needed at start.
	const { renderUnicodeCompact } = await import("uqr");
	ctx.ui.setWidget(QR_WIDGET, (_tui, theme) => {
		// Block characters draw in the text colour: dark text (light theme) needs the code inverted.
		const code = renderUnicodeCompact(url, { border: 2, invert: theme.appearance === "light" });
		return new Text(
			`${code}\nScan with the phone to open pipi there (${SITE}).\nThe code holds your bot token: do not share a photo of it. (/remote again hides this)`,
			1,
			0,
		);
	});
}

/** Token, then the chat with the bot, found from a message sent to it; true when saved. */
async function setupBot(ctx: ExtensionContext): Promise<boolean> {
	const token = (
		await ctx.ui.input("Bot token from @BotFather (the same one on every PC; it is sealed here)", "")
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
	// Another PC set this bot up already: it left the chat id in the bot.
	const key = boardKey(token);
	let chatId = await readBeacon(tg, key).catch(() => undefined);
	while (chatId === undefined) {
		chatId = (await tg.findOwnerChat().catch(() => undefined))?.chatId;
		if (chatId !== undefined) break;
		const DONE = "Done";
		const answer = await ctx.ui.select(`Send any message to @${botName} in Telegram, then pick Done.`, [
			DONE,
			"Cancel",
		]);
		if (answer !== DONE) return false;
	}
	await saveBeacon(tg, key, chatId).catch(() => undefined);
	saveBot({ token, chatId, botName });
	ctx.ui.notify(`Saved @${botName}. In Telegram, /chats picks a shared chat.`, "info");
	return true;
}
