// A shared window: this pipi window on the remote-control board (frame.ts), so a PC running `pipi attach`
// with the same bot token can pick it and control it.
//
// Every side rewrites the whole board but changes only its own slot, copying the others as last read. Two
// writes close together can lose one of them; the loser sees its slot older than its own copy on the next read
// and writes again. An attached PC's requests sit in its slot until this window's results for them show up.

import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ImageContent } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "../../../core/extensions/types.ts";
import { isRestarting, restartPipi } from "../restart.ts";
import { findCheckout, updatePipi } from "../update.ts";
import { dropFile, fetchFile, keepSent, mimeOf, saveUnique, sendFile, sweepSent } from "./files.ts";
import {
	type Board,
	doneLine,
	duration,
	type FileRef,
	type HostSlot,
	type PhoneSlot,
	prune,
	type Request,
	type Result,
	randomId,
	sentLine,
	type Times,
	type Turn,
} from "./frame.ts";
import type { Mailbox } from "./mailbox.ts";
import { answerPick, type PhoneEvent, readPhone, sendPhone, sendPicker, showTyping } from "./phone.ts";
import { pipiDir, SeenStore } from "./store.ts";
import { readTranscript } from "./transcript.ts";

const ACTIVE_POLL_MS = 500;
const IDLE_POLL_MS = 2500;
/** At most one board edit a second while a reply streams. */
const WRITE_EVERY_MS = 1000;
/** A streaming reply is written at most this often: each write is an edit of the pinned message. */
const STREAM_EVERY_MS = 2000;
/** Written now and then even when nothing changed, so the window stays on the list. */
const HEARTBEAT_MS = 5 * 60_000;
/** Turns are streamed only while an attached PC wrote this recently (PCs ping every few minutes). */
const WATCHED_FOR_MS = 10 * 60_000;
const MAX_AGE_MS = 180_000;
const KEEP_RESULTS_MS = 60_000;
const KEEP_TURNS = 3;
const TURN_TEXT_MAX = 20_000;
/** Time for the update's result to reach the board before the window restarts. */
const RESTART_AFTER_MS = 4000;
/** Pictures larger than this go as a file path only, not as an image for the model. */
const IMAGE_MAX = 5 * 1024 * 1024;
/** send_file refuses larger files: each 19 MB piece is a message, and the other side downloads them all. */
const SEND_MAX = 200 * 1024 * 1024;
/** Telegram takes documents up to 50 MB from a bot. */
const TELEGRAM_DOC_MAX = 50 * 1024 * 1024;
/** Sent files older than a day are deleted from the chat (files.ts sweepSent), checked this often. */
const SWEEP_EVERY_MS = 3600_000;

export function sizeText(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
	return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** The phone's requests go through the same path as a PC's, under this device id. */
const PHONE = "phone";
/** The window reading the phone refreshes its claim this often; silent twice as long, another takes over. */
const PHONE_BEAT_MS = 60_000;
const PHONE_STALE_MS = 3 * 60_000;
/** Replies to messages typed elsewhere go to the phone while it sent something this recently. */
const PHONE_ACTIVE_MS = 15 * 60_000;
const TYPING_EVERY_MS = 5000;
type Block = { type?: string; text?: string };

function toolLine(name: string, args: unknown): string {
	const a = (args ?? {}) as Record<string, unknown>;
	const main = a.command ?? a.path ?? a.file_path ?? a.pattern ?? a.query ?? a.url;
	const text = typeof main === "string" ? main.replace(/\s+/g, " ").trim() : "";
	return `${name}${text ? ` ${text.length > 100 ? `${text.slice(0, 100)}…` : text}` : ""}`;
}

function messageText(message: { content?: unknown; errorMessage?: string }): string {
	const parts: string[] = [];
	if (typeof message.content === "string") parts.push(message.content);
	else if (Array.isArray(message.content))
		for (const block of message.content as Block[]) if (block.type === "text" && block.text) parts.push(block.text);
	if (message.errorMessage) parts.push(`Error: ${message.errorMessage}`);
	return parts.join("\n").trim();
}

export class RemoteHost {
	/** This chat's id on the board: kept with the chat (remote/store.ts), so it stays the same across restarts. */
	readonly id: string;
	pi: ExtensionAPI;
	ctx: ExtensionContext | undefined;
	private readonly mailbox: Mailbox;
	private readonly now: () => number;
	private readonly seen = new SeenStore();
	private stopped = false;
	private updating = false;
	private v = 0;
	private results: { result: Result; at: number }[] = [];
	private turns: Turn[] = [];
	private turnDone = "";
	private dirty = true;
	/** A result waits to be written: sooner than a streaming reply. */
	private answered = false;
	private lastWrite = 0;
	/** The phone slot as this window last wrote it, while it reads (or just handed off) the phone. */
	private phone: PhoneSlot | undefined;
	private phoneDirty = false;
	private phoneActiveAt = 0;
	private typingAt = 0;
	private sweptAt = 0;
	/** Who sent the prompts not yet seen by the input event, oldest first. */
	private readonly senders: { name: string; text: string; at: Omit<Times, "start"> }[] = [];
	/** Messages waiting in pi's queue behind the running turn, oldest first. */
	private readonly queued: string[] = [];

	constructor(id: string, pi: ExtensionAPI, ctx: ExtensionContext, mailbox: Mailbox, now: () => number = Date.now) {
		this.id = id;
		this.pi = pi;
		this.ctx = ctx;
		this.mailbox = mailbox;
		this.now = now;
	}

	/** Takes this window off the board. */
	async stop(): Promise<void> {
		this.stopped = true;
		// Restarting after an update: the slot stays on the board for the new process.
		if (isRestarting()) return;
		await this.mailbox.read().catch(() => false);
		const board = this.mailbox.board;
		if (!board.hosts[this.id]) return;
		delete board.hosts[this.id];
		await this.mailbox.write(board).catch(() => undefined);
	}

	async run(): Promise<void> {
		while (!this.stopped) {
			let wait = IDLE_POLL_MS;
			try {
				await this.tick();
				const watched = this.watchers(this.mailbox.board) > 0;
				if (watched || (this.ctx && !this.ctx.isIdle())) wait = ACTIVE_POLL_MS;
				this.ctx?.ui.setStatus("remote", `shared (${this.watchers(this.mailbox.board)} watching)`);
			} catch (error) {
				this.ctx?.ui.setStatus("remote", `shared: ${error instanceof Error ? error.message : String(error)}`);
				wait = 10_000;
			}
			await new Promise((resolve) => setTimeout(resolve, wait));
		}
		this.ctx?.ui.setStatus("remote", undefined);
	}

	private watchers(board: Board): number {
		const now = this.now();
		return Object.values(board.devices).filter((d) => d.to === this.id && now - d.seen < WATCHED_FOR_MS).length;
	}

	/** One round: read the board, run new requests, write this window's slot when there is something to say. */
	async tick(): Promise<void> {
		await this.mailbox.read();
		const board = this.mailbox.board;
		const now = this.now();
		for (const [deviceId, device] of Object.entries(board.devices))
			if (device.to === this.id)
				for (const request of device.reqs.slice(0, 20)) this.onRequest(deviceId, device.name, request);
		this.results = this.results.filter((r) => now - r.at < KEEP_RESULTS_MS);
		await this.phoneRound(board, now);
		if (now - this.sweptAt >= SWEEP_EVERY_MS) {
			this.sweptAt = now;
			void sweepSent(this.mailbox.tg, now).catch(() => undefined);
		}
		const mine = board.hosts[this.id];
		const lost = !mine || mine.v !== this.v;
		const streaming = this.dirty && this.watchers(board) > 0;
		const urgent = lost || this.answered || this.phoneDirty || now - this.lastWrite > HEARTBEAT_MS;
		const gap = urgent ? WRITE_EVERY_MS : STREAM_EVERY_MS;
		if ((urgent || streaming) && now - this.lastWrite >= gap) {
			this.dirty = false;
			this.answered = false;
			this.phoneDirty = false;
			this.lastWrite = now;
			this.v++;
			const phone = this.phone ?? board.phone;
			const next: Board = {
				hosts: { ...board.hosts, [this.id]: this.slot() },
				devices: board.devices,
				...(phone ? { phone } : {}),
			};
			prune(next, now);
			await this.mailbox.write(next);
		}
	}

	/**
	 * The phone: read the bot's messages when this window has them, or claim them when their window went
	 * silent. A claim is written first and read only after it held for a round, so two windows never both
	 * answer the same message.
	 */
	private async phoneRound(board: Board, now: number): Promise<void> {
		const slot = board.phone;
		if (slot?.to !== this.id) {
			const gone = !slot || !board.hosts[slot.to] || now - slot.seen > PHONE_STALE_MS;
			// Handed off, or another window claimed it: stop reading.
			this.phone = undefined;
			if (gone && this.ctx) {
				this.phone = { to: this.id, seen: now, offset: slot?.offset ?? 0 };
				this.phoneDirty = true;
			}
			return;
		}
		this.phone ??= { ...slot };
		// A write of another side carried an older copy: put this window's back.
		if (slot.offset < this.phone.offset) this.phoneDirty = true;
		if (now - this.phone.seen > PHONE_BEAT_MS) {
			this.phone.seen = now;
			this.phoneDirty = true;
		}
		const { tg, chatId } = this.mailbox;
		let read: Awaited<ReturnType<typeof readPhone>>;
		try {
			read = await readPhone(tg, chatId, this.phone.offset);
		} catch {
			// A setup on another PC reading at the same moment, or the network: next round.
			return;
		}
		if (read.offset !== this.phone.offset) {
			this.phone.offset = read.offset;
			this.phoneDirty = true;
		}
		for (const event of read.events) await this.onPhone(board, event);
		const busy = this.ctx ? !this.ctx.isIdle() : false;
		if (busy && now - this.phoneActiveAt < PHONE_ACTIVE_MS && now - this.typingAt > TYPING_EVERY_MS) {
			this.typingAt = now;
			await showTyping(tg, chatId).catch(() => undefined);
		}
	}

	private async onPhone(board: Board, event: PhoneEvent): Promise<void> {
		const { tg, chatId } = this.mailbox;
		const t = event.kind === "text" && event.date ? event.date : this.now();
		const k = `u${event.id}`;
		if (event.kind === "pick") {
			const target = board.hosts[event.to];
			if (!target || event.to === this.id) {
				await answerPick(tg, event.callbackId, target ? "Already this chat." : "That chat is gone.");
				if (target) await sendPhone(tg, chatId, `Talking to ${target.name} · ${target.info}`);
				return;
			}
			if (this.phone) this.phone = { ...this.phone, to: event.to, seen: t };
			this.phoneDirty = true;
			await answerPick(tg, event.callbackId, `Now ${target.name}`);
			await sendPhone(tg, chatId, `Talking to ${target.name} · ${target.info}`);
			return;
		}
		const text = event.text.trim();
		if (/^\/(chats|start)\b/i.test(text)) {
			const now = this.now();
			const chats = Object.entries(board.hosts)
				.filter(([, host]) => now - host.seen < 30 * 60_000)
				.map(([id, host]) => ({ id, label: `${id === this.id ? "• " : ""}${host.name} · ${host.info}` }));
			await sendPicker(tg, chatId, chats);
			return;
		}
		this.phoneActiveAt = this.now();
		const action = /^\/stop\b/i.test(text) ? "stop" : /^\/update\b/i.test(text) ? "update" : "prompt";
		if (action === "update") await sendPhone(tg, chatId, `Updating pipi on ${os.hostname()}…`);
		this.onRequest(PHONE, PHONE, { k, t, m: action, ...(action === "prompt" ? { b: text } : {}) });
	}

	slot(): HostSlot {
		return {
			v: this.v,
			seen: this.now(),
			name: os.hostname(),
			info: this.info(),
			busy: this.ctx ? !this.ctx.isIdle() : false,
			turns: this.turns,
			res: this.results.map((r) => r.result),
		};
	}

	private info(): string {
		const ctx = this.ctx;
		if (!ctx) return "";
		const model = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "no model";
		return [ctx.cwd, model, this.pi.getSessionName()].filter(Boolean).join(" · ");
	}

	private reply(device: string, k: string, s: number, b?: string): void {
		if (device === PHONE) {
			// The phone is no PC on the board: its answers are messages. A sent prompt needs none.
			if (b !== undefined) void sendPhone(this.mailbox.tg, this.mailbox.chatId, b).catch(() => undefined);
			return;
		}
		this.results.push({ result: { d: device, k, s, ...(b === undefined ? {} : { b }) }, at: this.now() });
		this.dirty = true;
		this.answered = true;
	}

	private onRequest(deviceId: string, name: string, request: Request): void {
		const key = `${deviceId}:${request.k}`;
		// Still in the PC's slot until it sees the result: already answered.
		if (this.seen.has(key)) return;
		this.seen.add(key);
		const at = { sent: request.t, got: this.now(), ...(request.u !== undefined ? { up: request.u } : {}) };
		// The phone's messages are read once, in order, and carry Telegram's time: a late one still counts.
		if (deviceId !== PHONE && Math.abs(this.now() - request.t) > MAX_AGE_MS) {
			this.reply(deviceId, request.k, 408, "Too old; send it again.");
			return;
		}
		switch (request.m) {
			case "prompt": {
				const text = (request.b ?? "").trim();
				const files = request.f ?? [];
				if ((!text && !files.length) || !this.ctx) {
					this.reply(deviceId, request.k, text || files.length ? 503 : 400, "Not sent; try again.");
					return;
				}
				if (files.length) void this.promptWithFiles(deviceId, name, request.k, text, files, at);
				else {
					this.prompt(name, text, at);
					this.reply(deviceId, request.k, 200);
				}
				return;
			}
			case "stop":
				this.ctx?.abort();
				this.reply(deviceId, request.k, 200, "Stopped.");
				return;
			case "history": {
				const file = this.ctx?.sessionManager.getSessionFile();
				const entries = file ? readTranscript(file).slice(-6) : [];
				const text = entries.map(({ role, text: t, at }) => ({
					role,
					text: t.slice(-4000),
					...(at ? { at } : {}),
				}));
				this.reply(deviceId, request.k, 200, JSON.stringify(text));
				return;
			}
			case "update":
				void this.update(deviceId, request.k);
				return;
			default:
				this.reply(deviceId, request.k, 400, "Unknown action.");
		}
	}

	private prompt(name: string, text: string, at: Omit<Times, "start">, images: ImageContent[] = []): void {
		if (!this.ctx) return;
		this.senders.push({ name, text, at });
		const content = images.length ? [{ type: "text" as const, text }, ...images] : text;
		if (this.ctx.isIdle()) this.pi.sendUserMessage(content);
		else this.pi.sendUserMessage(content, { deliverAs: "followUp" });
	}

	/**
	 * A prompt with files: they are fetched and saved under ~/.pipi/uploads/<date>/, the prompt names their paths,
	 * and pictures also go to the model as images when it reads images.
	 */
	private async promptWithFiles(
		deviceId: string,
		name: string,
		k: string,
		text: string,
		files: FileRef[],
		at: Omit<Times, "start">,
	): Promise<void> {
		const { tg, chatId, key } = this.mailbox;
		const total = sizeText(files.reduce((sum, ref) => sum + ref.size, 0));
		const count = `${files.length} file${files.length === 1 ? "" : "s"}`;
		this.ctx?.ui.notify(
			`${name} sent ${count} (${total}): ${sentLine({ ...at, start: this.now() })}. Fetching…`,
			"info",
		);
		const dir = path.join(pipiDir(), "uploads", new Date().toISOString().slice(0, 10));
		const lines: string[] = [];
		const images: ImageContent[] = [];
		const readsImages = this.ctx?.model?.input.includes("image") ?? false;
		try {
			for (const ref of files.slice(0, 10)) {
				const data = await fetchFile(tg, key, ref);
				const saved = saveUnique(dir, ref.name, data);
				await dropFile(tg, chatId, ref);
				lines.push(`- ${saved} (${sizeText(ref.size)})`);
				if (readsImages && ref.mime.startsWith("image/") && ref.size <= IMAGE_MAX)
					images.push({ type: "image", data: data.toString("base64"), mimeType: ref.mime });
			}
		} catch (error) {
			this.reply(
				deviceId,
				k,
				502,
				`Could not fetch the files: ${error instanceof Error ? error.message : String(error)}`,
			);
			return;
		}
		this.ctx?.ui.notify(`Fetched ${count} from ${name} in ${duration(this.now() - (at.got ?? this.now()))}.`, "info");
		const note = `[Files sent from ${name}, saved at:\n${lines.join("\n")}]`;
		this.prompt(name, text ? `${text}\n\n${note}` : note, at, images);
		this.reply(deviceId, k, 200);
	}

	/**
	 * send_file: puts a file in the chat for the controlling PCs and the phone page (on the live turn), and as a
	 * plain document for the Telegram chat when the phone is in use there.
	 */
	async sendFile(file: string): Promise<string> {
		const data = readFileSync(file);
		if (data.length > SEND_MAX)
			throw new Error(`${file} is ${sizeText(data.length)}; the limit is ${sizeText(SEND_MAX)}.`);
		const { tg, chatId, key } = this.mailbox;
		const name = path.basename(file);
		const mime = mimeOf(name);
		const ref = await sendFile(tg, chatId, key, { name, mime, data });
		keepSent(
			chatId,
			ref.parts.map((part) => part.m),
		);
		const turn = this.turns.at(-1);
		if (turn) {
			turn.files = [...(turn.files ?? []), ref];
			this.dirty = true;
		}
		if (
			this.phone?.to === this.id &&
			this.now() - this.phoneActiveAt < PHONE_ACTIVE_MS &&
			data.length <= TELEGRAM_DOC_MAX
		) {
			const form = new FormData();
			form.set("chat_id", String(chatId));
			form.set("document", new Blob([new Uint8Array(data)]), name);
			const plain = await tg.call<{ message_id: number }>("sendDocument", form).catch(() => undefined);
			if (plain) keepSent(chatId, [plain.message_id]);
		}
		return `Sent ${name} (${sizeText(data.length)}).`;
	}

	/** /update sent from a controlling PC: pull and rebuild this pipi, then restart into the new build. */
	private async update(deviceId: string, k: string): Promise<void> {
		const root = findCheckout();
		if (!root || this.updating) {
			this.reply(deviceId, k, 409, root ? "An update is already running." : "No pipi checkout found here.");
			return;
		}
		this.updating = true;
		this.ctx?.ui.notify("Updating pipi (asked from another PC)…", "info");
		const lines: string[] = [];
		let outcome: Awaited<ReturnType<typeof updatePipi>>;
		try {
			outcome = await updatePipi(root, (text, level) => {
				lines.push(text);
				this.ctx?.ui.notify(text, level);
			});
		} catch (error) {
			// The PC that asked waits for an answer: send the failure instead of nothing.
			this.reply(deviceId, k, 500, `Update failed: ${error instanceof Error ? error.message : String(error)}`);
			return;
		} finally {
			this.updating = false;
		}
		const ctx = this.ctx;
		if (outcome !== "updated") {
			this.reply(deviceId, k, outcome === "current" ? 200 : 500, lines.at(-1) ?? outcome);
			return;
		}
		const canRestart = !!ctx && ctx.isIdle();
		this.reply(
			deviceId,
			k,
			200,
			canRestart
				? `${lines[0] ?? "Updated."} Restarting into the new version…`
				: `${lines[0] ?? "Updated."} It is busy, so it keeps running the old version until restarted.`,
		);
		if (!canRestart || !ctx) return;
		setTimeout(() => {
			if (ctx.isIdle()) restartPipi(ctx);
		}, RESTART_AFTER_MS);
	}

	// Events of this window, forwarded by the extension.

	/**
	 * A message typed or sent in. One sent while a turn runs waits in pi's queue: its turn starts only when the
	 * model takes it (onUserMessage), else the running turn would vanish from the other sides' view.
	 */
	onInput(text: string, queued: boolean): void {
		if (queued) this.queued.push(text);
		else this.startTurn(text);
	}

	/** A user message entered the conversation: a queued one ends the running turn and starts its own. */
	onUserMessage(message: { role?: string }): void {
		if (message.role !== "user") return;
		const text = this.queued.shift();
		if (text === undefined) return;
		this.finishTurn();
		this.startTurn(text);
	}

	private startTurn(text: string): void {
		const index = this.senders.findIndex((sender) => sender.text === text.trim());
		const sender = index >= 0 ? this.senders.splice(index, 1)[0] : undefined;
		const from = sender?.name ?? "here";
		const at: Times = { ...sender?.at, start: this.now() };
		if (sender) this.ctx?.ui.notify(`From ${from}: ${sentLine(at)}`, "info");
		this.turns = [...this.turns, { id: randomId(), from, user: text, text: "", tools: [], done: false, at }].slice(
			-KEEP_TURNS,
		);
		this.turnDone = "";
		this.dirty = true;
	}

	private live(): Turn | undefined {
		const turn = this.turns.at(-1);
		return turn && !turn.done ? turn : undefined;
	}

	onMessageUpdate(message: { role?: string; content?: unknown; errorMessage?: string }): void {
		const turn = this.live();
		if (!turn || message.role !== "assistant") return;
		const joined = [this.turnDone, messageText(message)].filter(Boolean).join("\n\n");
		const text = joined.length > TURN_TEXT_MAX ? `…${joined.slice(-TURN_TEXT_MAX)}` : joined;
		const last = Array.isArray(message.content) ? (message.content as Block[]).at(-1)?.type : "text";
		const stage = last === "thinking" ? "thinking" : last === "toolCall" ? "tool" : "writing";
		// Thinking streams many small updates that change nothing shown: no write for those.
		if (text === turn.text && stage === turn.stage) return;
		turn.text = text;
		turn.stage = stage;
		this.dirty = true;
	}

	onMessageEnd(message: { role?: string; content?: unknown; errorMessage?: string }): void {
		if (message.role !== "assistant") return;
		this.onMessageUpdate(message);
		const turn = this.live();
		if (turn) this.turnDone = turn.text;
	}

	onToolStart(name: string, args: unknown): void {
		const turn = this.live();
		if (!turn) return;
		turn.tools = [...turn.tools, toolLine(name, args)].slice(-100);
		turn.stage = "tool";
		this.dirty = true;
	}

	onAgentEnd(): void {
		// Messages still queued when the run ends were not delivered (aborted): pi hands them back to the editor.
		this.queued.length = 0;
		this.finishTurn();
	}

	private finishTurn(): void {
		const turn = this.live();
		if (turn) {
			turn.done = true;
			turn.stage = undefined;
			if (turn.at) turn.at.end = this.now();
			this.toPhone(turn);
		}
		this.dirty = true;
	}

	/** A finished turn goes to the phone when the phone sent it, or while the phone is in use. */
	private toPhone(turn: Turn): void {
		if (this.phone?.to !== this.id) return;
		const fromPhone = turn.from === PHONE;
		if (!fromPhone && this.now() - this.phoneActiveAt > PHONE_ACTIVE_MS) return;
		const steps = turn.tools.length ? `(${turn.tools.length} step${turn.tools.length === 1 ? "" : "s"})\n` : "";
		const head = fromPhone ? "" : `${turn.from}: ${turn.user}\n\n`;
		const times = [sentLine(turn.at), doneLine(turn.at)].filter(Boolean).join("\n");
		const body = `${head}${steps}${turn.text || "(no text)"}${times ? `\n\n— ${times}` : ""}`;
		void sendPhone(this.mailbox.tg, this.mailbox.chatId, body).catch(() => undefined);
	}
}
