// A shared window: this pipi window on the remote-control board (frame.ts), so a PC running `pipi attach`
// with the same bot token can pick it and control it.
//
// Every side rewrites the whole board but changes only its own slot, copying the others as last read. Two
// writes close together can lose one of them; the loser sees its slot older than its own copy on the next read
// and writes again. An attached PC's requests sit in its slot until this window's results for them show up.

import { spawnSync } from "node:child_process";
import os from "node:os";
import type { ExtensionAPI, ExtensionContext } from "../../../core/extensions/types.ts";
import { findCheckout, updatePipi } from "../update.ts";
import { readTranscript } from "../web/mirror.ts";
import { type Board, type HostSlot, prune, type Request, type Result, randomId, type Turn } from "./frame.ts";
import type { Mailbox } from "./mailbox.ts";
import { SeenStore } from "./store.ts";

const ACTIVE_POLL_MS = 500;
const IDLE_POLL_MS = 2500;
/** At most one board edit a second while a reply streams. */
const WRITE_EVERY_MS = 1000;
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
/** Carries a window's board id into the pipi it restarts as, so PCs controlling it stay connected. */
const ID_ENV = "PIPI_REMOTE_ID";

/** This window's board id: the one it had before an update restart, else a new one. */
function boardId(): string {
	const kept = process.env[ID_ENV];
	delete process.env[ID_ENV];
	return kept || randomId();
}

/**
 * Restarts pipi in this terminal once this process exits: the same command, reopening this chat's file and
 * sharing it again (--remote) under the same board id.
 */
function relaunchOnExit(id: string, sessionFile: string | undefined): void {
	const args: string[] = [];
	const given = process.argv.slice(2);
	for (let i = 0; i < given.length; i++) {
		const arg = given[i];
		if (arg === "--session" || arg === "--fork") i++;
		else if (!["-c", "--continue", "-r", "--resume", "--remote"].includes(arg)) args.push(arg);
	}
	args.push(...(sessionFile ? ["--session", sessionFile] : ["-c"]), "--remote");
	process.once("exit", () => {
		// Synchronous on purpose: the old process waits, holding nothing of the terminal, until the new one ends.
		const child = spawnSync(process.execPath, [...process.execArgv, process.argv[1], ...args], {
			stdio: "inherit",
			env: { ...process.env, [ID_ENV]: id },
		});
		process.exitCode = child.status ?? 0;
	});
}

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
	readonly id = boardId();
	pi: ExtensionAPI;
	ctx: ExtensionContext | undefined;
	private readonly mailbox: Mailbox;
	private readonly now: () => number;
	private readonly seen = new SeenStore();
	private stopped = false;
	private updating = false;
	/** Restarting after an update: the slot stays on the board for the new process. */
	private restarting = false;
	private v = 0;
	private results: { result: Result; at: number }[] = [];
	private turns: Turn[] = [];
	private turnDone = "";
	private dirty = true;
	private lastWrite = 0;
	/** Who sent the prompts not yet seen by the input event, oldest first. */
	private readonly senders: { name: string; text: string }[] = [];

	constructor(pi: ExtensionAPI, ctx: ExtensionContext, mailbox: Mailbox, now: () => number = Date.now) {
		this.pi = pi;
		this.ctx = ctx;
		this.mailbox = mailbox;
		this.now = now;
	}

	/** Takes this window off the board. */
	async stop(): Promise<void> {
		this.stopped = true;
		if (this.restarting) return;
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
		const mine = board.hosts[this.id];
		const lost = !mine || mine.v !== this.v;
		const streaming = this.dirty && this.watchers(board) > 0;
		if ((lost || streaming || now - this.lastWrite > HEARTBEAT_MS) && now - this.lastWrite >= WRITE_EVERY_MS) {
			this.dirty = false;
			this.lastWrite = now;
			this.v++;
			const next: Board = { hosts: { ...board.hosts, [this.id]: this.slot() }, devices: board.devices };
			prune(next, now);
			await this.mailbox.write(next);
		}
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
		this.results.push({ result: { d: device, k, s, ...(b === undefined ? {} : { b }) }, at: this.now() });
		this.dirty = true;
	}

	private onRequest(deviceId: string, name: string, request: Request): void {
		const key = `${deviceId}:${request.k}`;
		// Still in the PC's slot until it sees the result: already answered.
		if (this.seen.has(key)) return;
		this.seen.add(key);
		if (Math.abs(this.now() - request.t) > MAX_AGE_MS) {
			this.reply(deviceId, request.k, 408, "Too old; send it again.");
			return;
		}
		switch (request.m) {
			case "prompt": {
				const text = (request.b ?? "").trim();
				if (!text || !this.ctx) {
					this.reply(deviceId, request.k, text ? 503 : 400, "Not sent; try again.");
					return;
				}
				this.senders.push({ name, text });
				if (this.ctx.isIdle()) this.pi.sendUserMessage(text);
				else this.pi.sendUserMessage(text, { deliverAs: "followUp" });
				this.reply(deviceId, request.k, 200);
				return;
			}
			case "stop":
				this.ctx?.abort();
				this.reply(deviceId, request.k, 200);
				return;
			case "history": {
				const file = this.ctx?.sessionManager.getSessionFile();
				const entries = file ? (readTranscript(file) ?? []).slice(-6) : [];
				const text = entries.map(({ role, text: t }) => ({ role, text: t.slice(-4000) }));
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
			if (!ctx.isIdle()) return;
			this.restarting = true;
			relaunchOnExit(this.id, ctx.sessionManager.getSessionFile());
			ctx.shutdown();
		}, RESTART_AFTER_MS);
	}

	// Events of this window, forwarded by the extension.

	onInput(text: string): void {
		const index = this.senders.findIndex((sender) => sender.text === text.trim());
		const from = index >= 0 ? this.senders.splice(index, 1)[0].name : "here";
		this.turns = [...this.turns, { id: randomId(), from, user: text, text: "", tools: [], done: false }].slice(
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
		const text = [this.turnDone, messageText(message)].filter(Boolean).join("\n\n");
		turn.text = text.length > TURN_TEXT_MAX ? `…${text.slice(-TURN_TEXT_MAX)}` : text;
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
		this.dirty = true;
	}

	onAgentEnd(): void {
		const turn = this.live();
		if (turn) turn.done = true;
		this.dirty = true;
	}
}
