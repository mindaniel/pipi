// The host: this pipi window, controlled from other PCs through the Telegram mailbox (mailbox.ts).
//
// Every device writes its questions into the same pinned message, its id at the start of the caption; the host
// answers with one frame for all of them: the live turns (the same for everyone, they watch the same window)
// plus each device's results. A device that gets overwritten sees no result and sends again; ids already run
// get 409. A new device is let in only after the host window says yes to its code, like Bluetooth pairing.

import type { ExtensionAPI, ExtensionContext } from "../../../core/extensions/types.ts";
import { readTranscript } from "../web/mirror.ts";
import { type Answer, type Question, type Request, type Result, randomId, type Turn } from "./frame.ts";
import { Mailbox, Telegram } from "./mailbox.ts";
import { type Device, loadSecrets, readRemote, SeenStore, writeRemote } from "./store.ts";

const ACTIVE_POLL_MS = 500;
const IDLE_POLL_MS = 2500;
/** Stay on the fast poll this long after a device was heard from. */
const ACTIVE_FOR_MS = 60_000;
/** At most one answer edit a second while a reply streams. */
const WRITE_EVERY_MS = 1000;
const MAX_AGE_MS = 180_000;
const KEEP_RESULTS_MS = 60_000;
const KEEP_TURNS = 4;
/** Answers are written only while a device was heard from this recently (devices ping every few minutes). */
const WATCHED_FOR_MS = 10 * 60_000;
const TURN_TEXT_MAX = 60_000;

export interface RemoteHostDeps {
	pi: ExtensionAPI;
	ctx: ExtensionContext;
	mailbox?: Mailbox;
	now?: () => number;
}

interface Pending {
	result: Result;
	at: number;
}

type Block = { type?: string; text?: string; name?: string; arguments?: unknown };

function toolLine(name: string, args: unknown): string {
	const a = (args ?? {}) as Record<string, unknown>;
	const main = a.command ?? a.path ?? a.file_path ?? a.pattern ?? a.query ?? a.url;
	const text = typeof main === "string" ? main.replace(/\s+/g, " ").trim() : "";
	return `${name}${text ? ` ${text.length > 100 ? `${text.slice(0, 100)}…` : text}` : ""}`;
}

function messageText(message: unknown): string {
	const m = message as { content?: unknown; errorMessage?: string };
	const parts: string[] = [];
	if (typeof m.content === "string") parts.push(m.content);
	else if (Array.isArray(m.content))
		for (const block of m.content as Block[]) if (block.type === "text" && block.text) parts.push(block.text);
	if (m.errorMessage) parts.push(`Error: ${m.errorMessage}`);
	return parts.join("\n").trim();
}

export class RemoteHost {
	pi: ExtensionAPI;
	ctx: ExtensionContext | undefined;
	private readonly mailbox: Mailbox;
	private readonly now: () => number;
	private readonly seen = new SeenStore();
	private stopped = false;
	private results: Pending[] = [];
	private turns: Turn[] = [];
	private turnDone = "";
	private dirty = true;
	private lastWrite = 0;
	private heardAt = 0;
	/** Who sent the prompts not yet seen by the input event, oldest first. */
	private readonly senders: { name: string; text: string }[] = [];
	private readonly asking = new Set<string>();

	constructor(deps: RemoteHostDeps) {
		this.pi = deps.pi;
		this.ctx = deps.ctx;
		this.now = deps.now ?? Date.now;
		if (deps.mailbox) this.mailbox = deps.mailbox;
		else {
			const secrets = loadSecrets();
			if (!secrets) throw new Error("no Telegram bot set up yet");
			this.mailbox = new Mailbox(new Telegram(secrets.token), secrets.chatId, Buffer.from(secrets.key, "base64"));
		}
	}

	stop(): void {
		this.stopped = true;
	}

	get devices(): Device[] {
		return readRemote().devices ?? [];
	}

	async run(): Promise<void> {
		while (!this.stopped) {
			let wait = IDLE_POLL_MS;
			try {
				await this.tick();
				const busy = this.ctx ? !this.ctx.isIdle() : false;
				if (busy || this.now() - this.heardAt < ACTIVE_FOR_MS || this.asking.size) wait = ACTIVE_POLL_MS;
				this.ctx?.ui.setStatus(
					"remote",
					`remote: on (${this.devices.length} device${this.devices.length === 1 ? "" : "s"})`,
				);
			} catch (error) {
				this.ctx?.ui.setStatus("remote", `remote: ${error instanceof Error ? error.message : String(error)}`);
				wait = 10_000;
			}
			await new Promise((resolve) => setTimeout(resolve, wait));
		}
		this.ctx?.ui.setStatus("remote", undefined);
	}

	/** One round: read the mailbox, run what is new, answer when there is something to say. */
	async tick(): Promise<void> {
		const incoming = await this.mailbox.read();
		if (incoming?.side === "q") this.onQuestion(incoming.frame);
		// A device's question sitting unanswered, or the mailbox gone: answer even with nothing new.
		if (incoming && incoming.side !== "a") this.dirty = true;
		const now = this.now();
		this.results = this.results.filter((pending) => now - pending.at < KEEP_RESULTS_MS);
		const watched = now - this.heardAt < WATCHED_FOR_MS || this.results.length > 0;
		if (this.dirty && watched && now - this.lastWrite >= WRITE_EVERY_MS) {
			this.dirty = false;
			this.lastWrite = now;
			await this.mailbox.write("a", this.answer());
		}
	}

	answer(): Answer {
		return {
			f: randomId(),
			t: this.now(),
			res: this.results.map((pending) => pending.result),
			busy: this.ctx ? !this.ctx.isIdle() : false,
			turns: this.turns,
			info: this.info(),
		};
	}

	private info(): string {
		const ctx = this.ctx;
		if (!ctx) return "";
		const model = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "no model";
		const name = this.pi.getSessionName();
		return [ctx.cwd, model, name].filter(Boolean).join(" · ");
	}

	private reply(device: string, k: string, s: number, b?: string): void {
		this.results = this.results.filter((pending) => !(pending.result.d === device && pending.result.k === k));
		this.results.push({ result: { d: device, k, s, ...(b === undefined ? {} : { b }) }, at: this.now() });
		this.dirty = true;
	}

	onQuestion(frame: Question): void {
		this.heardAt = this.now();
		const device = this.devices.find((known) => known.id === frame.d);
		for (const request of frame.reqs.slice(0, 20)) this.onRequest(frame.d, device, request);
	}

	private onRequest(deviceId: string, device: Device | undefined, request: Request): void {
		const { k } = request;
		if (typeof k !== "string" || !k) return;
		if (this.seen.has(`${deviceId}:${k}`)) {
			// Already run; a repeat only needs its result again.
			if (!this.results.some((pending) => pending.result.d === deviceId && pending.result.k === k))
				this.reply(deviceId, k, 409);
			else this.dirty = true;
			return;
		}
		if (Math.abs(this.now() - request.t) > MAX_AGE_MS) {
			this.reply(deviceId, k, 408);
			return;
		}
		if (request.m === "hello") {
			this.seen.add(`${deviceId}:${k}`);
			this.hello(deviceId, device, k, request.b ?? "");
			return;
		}
		if (!device) {
			this.reply(deviceId, k, 403, "This device is not allowed here. Pair it again.");
			return;
		}
		this.seen.add(`${deviceId}:${k}`);
		switch (request.m) {
			case "prompt": {
				const text = (request.b ?? "").trim();
				if (!text) {
					this.reply(deviceId, k, 400);
					return;
				}
				if (!this.ctx) {
					this.reply(deviceId, k, 503, "The window is switching sessions; send again.");
					return;
				}
				this.senders.push({ name: device.name, text });
				if (this.ctx.isIdle()) this.pi.sendUserMessage(text);
				else this.pi.sendUserMessage(text, { deliverAs: "followUp" });
				this.reply(deviceId, k, 200);
				return;
			}
			case "stop":
				this.ctx?.abort();
				this.reply(deviceId, k, 200);
				return;
			case "status":
				this.reply(deviceId, k, 200, this.info());
				return;
			case "history": {
				const file = this.ctx?.sessionManager.getSessionFile();
				const entries = file ? (readTranscript(file) ?? []).slice(-8) : [];
				this.reply(deviceId, k, 200, JSON.stringify(entries.map(({ role, text }) => ({ role, text }))));
				return;
			}
			default:
				this.reply(deviceId, k, 400, "Unknown action.");
				return;
		}
	}

	/** A device asks to be let in: the host window shows its code and the user says yes or no. */
	private hello(deviceId: string, device: Device | undefined, k: string, body: string): void {
		if (device) {
			this.reply(deviceId, k, 200, this.info());
			return;
		}
		let name = "device";
		let code = "";
		try {
			const parsed = JSON.parse(body) as { name?: unknown; code?: unknown };
			name = String(parsed.name ?? name).slice(0, 40);
			code = String(parsed.code ?? "")
				.replace(/\D/g, "")
				.slice(0, 6);
		} catch {
			// Kept as an unnamed device without a code, which is refused below.
		}
		const ctx = this.ctx;
		if (!ctx?.hasUI || code.length !== 6 || this.asking.has(deviceId)) {
			this.reply(deviceId, k, 403, "The host window cannot ask right now.");
			return;
		}
		this.asking.add(deviceId);
		this.reply(deviceId, k, 202, "Waiting for the host window to say yes.");
		const shown = `${code.slice(0, 3)} ${code.slice(3)}`;
		void ctx.ui
			.confirm(
				"Remote control: new device",
				`"${name}" wants to control this window. Allow it only if its screen shows the code ${shown}.`,
			)
			.then((yes) => {
				if (yes) {
					const data = readRemote();
					data.devices = [
						...(data.devices ?? []).filter((d) => d.id !== deviceId),
						{ id: deviceId, name, added: new Date().toISOString() },
					];
					writeRemote(data);
					this.reply(deviceId, k, 200, this.info());
				} else this.reply(deviceId, k, 403, "The host window said no.");
			})
			.catch(() => this.reply(deviceId, k, 403, "The host window did not answer."))
			.finally(() => this.asking.delete(deviceId));
	}

	// Events of the host window, forwarded by the extension.

	onInput(text: string): void {
		const index = this.senders.findIndex((sender) => sender.text === text.trim());
		const from = index >= 0 ? this.senders.splice(index, 1)[0].name : "host";
		this.turns.push({ id: randomId(), from, user: text, text: "", tools: [], done: false });
		this.turns = this.turns.slice(-KEEP_TURNS);
		this.turnDone = "";
		this.dirty = true;
	}

	private live(): Turn | undefined {
		const turn = this.turns.at(-1);
		return turn && !turn.done ? turn : undefined;
	}

	onMessageUpdate(message: unknown): void {
		const turn = this.live();
		if (!turn || (message as { role?: string }).role !== "assistant") return;
		const text = [this.turnDone, messageText(message)].filter(Boolean).join("\n\n");
		turn.text = text.length > TURN_TEXT_MAX ? `…${text.slice(-TURN_TEXT_MAX)}` : text;
		this.dirty = true;
	}

	onMessageEnd(message: unknown): void {
		if ((message as { role?: string }).role !== "assistant") return;
		this.onMessageUpdate(message);
		const turn = this.live();
		if (turn) this.turnDone = turn.text;
	}

	onToolStart(name: string, args: unknown): void {
		const turn = this.live();
		if (!turn) return;
		turn.tools.push(toolLine(name, args));
		if (turn.tools.length > 200) turn.tools = turn.tools.slice(-200);
		this.dirty = true;
	}

	onAgentEnd(): void {
		const turn = this.live();
		if (turn) turn.done = true;
		this.dirty = true;
	}
}
