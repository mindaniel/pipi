// Controlling a shared window on another PC from this one: this PC's slot on the board (frame.ts) holds its
// requests until that window's results show up, and that window's turns are handed to a view as they change.

import os from "node:os";
import {
	type Action,
	type Board,
	type FileRef,
	type HostSlot,
	prune,
	type Request,
	randomId,
	type Turn,
} from "./frame.ts";
import type { Mailbox } from "./mailbox.ts";

const ACTIVE_POLL_MS = 500;
const IDLE_POLL_MS = 2000;
/** Written now and then so the shared window keeps streaming to this PC. */
const PING_MS = 4 * 60_000;
const WRITE_EVERY_MS = 800;

/** Where the controlled window's turns go. */
export interface TurnView {
	/** A turn seen for the first time (after the history). */
	started(turn: Turn): void;
	/** The live turn changed. */
	progress(turn: Turn): void;
	/** A turn finished. */
	finished(turn: Turn): void;
	/** The connection failed; it keeps trying. */
	trouble(message: string): void;
}

interface Open {
	request: Request;
	resolve: (result: { s: number; b?: string }) => void;
}

export class RemoteController {
	readonly deviceId: string;
	/** The shared window this PC controls. */
	readonly to: string;
	/** Set once the history is shown; turns finished before that are not handed to the view. */
	showing = false;
	private readonly mailbox: Mailbox;
	private readonly view: TurnView;
	private readonly open = new Map<string, Open>();
	/** Per turn: text and tool count last handed to the view, and whether it finished. */
	private readonly known = new Map<string, { text: number; tools: number; stage?: string; done: boolean }>();
	private v = 0;
	private lastWrite = 0;
	private changed = true;
	private busy = false;
	private stopped = false;

	constructor(mailbox: Mailbox, deviceId: string, to: string, view: TurnView) {
		this.mailbox = mailbox;
		this.deviceId = deviceId;
		this.to = to;
		this.view = view;
	}

	/** Sends one action and waits for the shared window's result. */
	/** `u`: when the upload of `f` began. */
	ask(m: Action, b?: string, f?: FileRef[], u?: number): Promise<{ s: number; b?: string }> {
		const request: Request = {
			k: randomId(),
			t: Date.now(),
			m,
			...(b === undefined ? {} : { b }),
			...(f ? { f } : {}),
			...(u === undefined ? {} : { u }),
		};
		this.changed = true;
		return new Promise((resolve) => this.open.set(request.k, { request, resolve }));
	}

	/** Takes this PC off the board. */
	async stop(): Promise<void> {
		this.stopped = true;
		for (const open of this.open.values()) open.resolve({ s: 499, b: "Stopped controlling." });
		this.open.clear();
		await this.mailbox.read().catch(() => false);
		const board = this.mailbox.board;
		if (!board.devices[this.deviceId]) return;
		delete board.devices[this.deviceId];
		await this.mailbox.write(board).catch(() => undefined);
	}

	async run(): Promise<void> {
		while (!this.stopped) {
			try {
				await this.tick();
			} catch (error) {
				if (this.stopped) break;
				this.view.trouble(error instanceof Error ? error.message : String(error));
				await sleep(5000);
			}
			await sleep(this.busy || this.open.size ? ACTIVE_POLL_MS : IDLE_POLL_MS);
		}
	}

	/** The mailbox, for sending and fetching files. */
	get box(): Mailbox {
		return this.mailbox;
	}

	/** The shared window's slot, as last read. */
	host(): HostSlot | undefined {
		return this.mailbox.board.hosts[this.to];
	}

	async tick(now = Date.now()): Promise<void> {
		if (await this.mailbox.read()) {
			const host = this.host();
			if (host) this.onHost(host);
		}
		const board = this.mailbox.board;
		const mine = board.devices[this.deviceId];
		const lost = !mine || mine.v !== this.v;
		if ((lost || this.changed || now - this.lastWrite > PING_MS) && now - this.lastWrite >= WRITE_EVERY_MS) {
			this.changed = false;
			this.lastWrite = now;
			this.v++;
			const reqs = [...this.open.values()].map((o) => o.request);
			const slot = { v: this.v, seen: now, name: os.hostname(), to: this.to, reqs };
			const next: Board = { ...board, devices: { ...board.devices, [this.deviceId]: slot } };
			prune(next, now);
			await this.mailbox.write(next);
		}
	}

	onHost(host: HostSlot): void {
		// A read that was under way when control stopped: the view may belong to a session that is gone.
		if (this.stopped) return;
		this.busy = host.busy;
		for (const result of host.res) {
			if (result.d !== this.deviceId) continue;
			const waiting = this.open.get(result.k);
			if (!waiting) continue;
			this.open.delete(result.k);
			// The request leaves this PC's slot with the next write.
			this.changed = true;
			waiting.resolve(result);
		}
		for (const turn of host.turns) this.onTurn(turn);
	}

	private onTurn(turn: Turn): void {
		const known = this.known.get(turn.id);
		if (!this.showing) {
			// Finished before the view opened: the history shows those. A live one is shown in full later.
			if (turn.done && !known)
				this.known.set(turn.id, { text: turn.text.length, tools: turn.tools.length, done: true });
			return;
		}
		if (!known) {
			this.known.set(turn.id, { text: turn.text.length, tools: turn.tools.length, done: turn.done });
			this.view.started(turn);
			if (turn.done) this.view.finished(turn);
			else this.view.progress(turn);
			return;
		}
		if (known.done) return;
		if (turn.text.length !== known.text || turn.tools.length !== known.tools || turn.stage !== known.stage) {
			known.text = turn.text.length;
			known.tools = turn.tools.length;
			known.stage = turn.stage;
			if (!turn.done) this.view.progress(turn);
		}
		if (turn.done) {
			known.done = true;
			this.view.finished(turn);
		}
	}
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}
