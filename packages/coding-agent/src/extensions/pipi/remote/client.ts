// `pipi attach`: control a pipi window on another PC through the Telegram mailbox. A plain line view, no TUI:
// the host's reply streams in, what you type goes to the host window.
//
//   pipi attach            pair (first time) and connect
//   pipi attach --forget   forget this PC's pairing
//
// In the view: a line is sent as a message; /stop stops the host's turn; /status; /quit (or Ctrl+C) leaves.

import os from "node:os";
import { createInterface, type Interface } from "node:readline";
import { type Action, type Answer, type Question, type Request, randomDigits, randomId, type Turn } from "./frame.ts";
import { Mailbox, Telegram } from "./mailbox.ts";
import { defaultPairRepo, githubToken, takePairing } from "./pairing.ts";
import { loadSecrets, readRemote, saveSecrets, writeRemote } from "./store.ts";

const ACTIVE_POLL_MS = 500;
const IDLE_POLL_MS = 2000;
/** A question with no result this long is sent again (another device may have overwritten it). */
const RESEND_MS = 3000;
/** Keeps the host writing answers while this view is open. */
const PING_MS = 4 * 60_000;
/** Another device's question is left for the host this long before it may be overwritten. */
const TURN_WAIT_MS = 4000;

const dim = (text: string) => `\x1b[2m${text}\x1b[22m`;
const bold = (text: string) => `\x1b[1m${text}\x1b[22m`;

interface Open {
	request: Request;
	sentAt: number;
	resolve: (result: { s: number; b?: string }) => void;
}

/** What has been printed of each turn, so only what is new gets printed. */
interface Shown {
	user: boolean;
	text: number;
	tools: number;
	done: boolean;
}

export class AttachClient {
	private readonly open = new Map<string, Open>();
	private readonly shown = new Map<string, Shown>();
	private lastSent = 0;
	private lastPing = Date.now();
	private busy = false;
	private stopped = false;
	private midLine = false;
	/** Another device's question is in the mailbox, since when; undefined when it is free to write. */
	private othersSince: number | undefined;

	private readonly mailbox: Mailbox;
	readonly deviceId: string;
	private readonly print: (text: string) => void;
	constructor(mailbox: Mailbox, deviceId: string, print: (text: string) => void) {
		this.mailbox = mailbox;
		this.deviceId = deviceId;
		this.print = print;
	}

	stop(): void {
		this.stopped = true;
	}

	/** Sends one action and waits for its result (202 "waiting" results are passed to `onWaiting`). */
	ask(m: Action, b?: string, onWaiting?: (text: string) => void): Promise<{ s: number; b?: string }> {
		const request: Request = { k: randomId(), t: Date.now(), m, ...(b === undefined ? {} : { b }) };
		return new Promise((resolve) => {
			this.open.set(request.k, {
				request,
				sentAt: 0,
				resolve: (result) => {
					if (result.s === 202) {
						onWaiting?.(result.b ?? "waiting");
						return;
					}
					this.open.delete(request.k);
					resolve(result);
				},
			});
		});
	}

	async run(): Promise<void> {
		while (!this.stopped) {
			try {
				await this.tick();
			} catch (error) {
				this.line(dim(`(connection: ${error instanceof Error ? error.message : String(error)}; retrying)`));
				await sleep(5000);
			}
			await sleep(this.busy || this.open.size ? ACTIVE_POLL_MS : IDLE_POLL_MS);
		}
	}

	async tick(now = Date.now()): Promise<void> {
		if (now - this.lastPing > PING_MS) {
			this.lastPing = now;
			void this.ask("status");
		}
		const incoming = await this.mailbox.read();
		if (incoming?.side === "a") this.onAnswer(incoming.frame);
		if (incoming) this.othersSince = incoming.side === "q" && incoming.device !== this.deviceId ? now : undefined;
		// Taking turns: a device that overwrote another's question would make both send forever.
		const free = this.othersSince === undefined || now - this.othersSince > TURN_WAIT_MS;
		const due = [...this.open.values()].filter((o) => now - o.sentAt > RESEND_MS);
		if (due.length && free && now - this.lastSent > 800) {
			const frame: Question = {
				f: randomId(),
				d: this.deviceId,
				reqs: [...this.open.values()].map((o) => o.request),
			};
			for (const o of this.open.values()) o.sentAt = now;
			this.lastSent = now;
			await this.mailbox.write("q", frame, this.deviceId);
		}
	}

	onAnswer(answer: Answer): void {
		this.busy = answer.busy;
		for (const result of answer.res) {
			if (result.d !== this.deviceId) continue;
			const waiting = this.open.get(result.k);
			if (!waiting) continue;
			// 409: an earlier copy of this question already ran.
			waiting.resolve(result.s === 409 ? { s: 200 } : result);
		}
		for (const turn of answer.turns) this.render(turn);
	}

	private render(turn: Turn): void {
		let shown = this.shown.get(turn.id);
		if (!this.rendering) {
			// Finished before the view opened: the history shows those. A live one is printed in full later.
			if (turn.done && !shown)
				this.shown.set(turn.id, { user: true, text: turn.text.length, tools: turn.tools.length, done: true });
			return;
		}
		if (!shown) {
			shown = { user: false, text: 0, tools: 0, done: false };
			this.shown.set(turn.id, shown);
		}
		if (!shown.user) {
			shown.user = true;
			this.line(`\n${bold(`${turn.from} >`)} ${turn.user}`);
		}
		for (const tool of turn.tools.slice(shown.tools)) this.line(dim(`  · ${tool}`));
		shown.tools = turn.tools.length;
		if (turn.text.length < shown.text) shown.text = 0;
		const delta = turn.text.slice(shown.text);
		if (delta) {
			if (!this.midLine) this.write("\n");
			this.write(delta);
			this.midLine = !delta.endsWith("\n");
			shown.text = turn.text.length;
		}
		if (turn.done && !shown.done) {
			shown.done = true;
			if (this.midLine) this.write("\n");
			this.midLine = false;
		}
	}

	/** Set once the history is printed; turns are not printed before. */
	rendering = false;

	private write(text: string): void {
		this.print(text);
	}

	private line(text: string): void {
		if (this.midLine) this.print("\n");
		this.midLine = false;
		this.print(`${text}\n`);
	}
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function question(rl: Interface, text: string): Promise<string | undefined> {
	return new Promise((resolve) => {
		let answered = false;
		rl.question(text, (answer) => {
			answered = true;
			resolve(answer);
		});
		rl.once("close", () => {
			if (!answered) resolve(undefined);
		});
	});
}

/** Entry of `pipi attach`; returns the exit code. */
export async function runAttach(args: string[]): Promise<number> {
	const out = (text: string) => process.stdout.write(text);
	if (args.includes("--forget")) {
		const data = readRemote();
		writeRemote({ ...data, token: undefined, key: undefined, chatId: undefined, deviceId: undefined });
		out("This PC's pairing is forgotten.\n");
		return 0;
	}
	if (args.includes("--help") || args.includes("-h")) {
		out(
			"pipi attach: control a pipi window on another PC (Telegram mailbox).\n  --forget  forget this PC's pairing\n",
		);
		return 0;
	}
	const rl = createInterface({ input: process.stdin, output: process.stdout });
	try {
		let data = readRemote();
		let secrets = loadSecrets(data);
		if (!secrets) {
			out(`${bold("Pair this PC")} (once). On the host window: /phone → Remote control → Add a device.\n`);
			const token = githubToken();
			if (!token) {
				out("Sign in to GitHub first: run `gh auth login`, then `pipi attach` again.\n");
				return 1;
			}
			const fallback = data.pairRepo ?? defaultPairRepo() ?? "";
			const repo =
				(await question(rl, `Private GitHub repo the host showed${fallback ? ` [${fallback}]` : ""}: `))?.trim() ||
				fallback;
			if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) {
				out("That is not owner/name.\n");
				return 1;
			}
			secrets = await takePairing(token, repo, (left) =>
				question(rl, `8-digit code from the host (${left} tries left): `),
			);
			data = saveSecrets({ ...data, pairRepo: repo }, secrets);
		}
		if (!data.deviceId) {
			data = { ...data, deviceId: randomId(4), deviceName: os.hostname() };
			writeRemote(data);
		}
		const mailbox = new Mailbox(new Telegram(secrets.token), secrets.chatId, Buffer.from(secrets.key, "base64"));
		const client = new AttachClient(mailbox, data.deviceId as string, out);
		void client.run();

		const code = randomDigits(6);
		out(dim(`Connecting as "${data.deviceName}"…\n`));
		const hello = await client.ask("hello", JSON.stringify({ name: data.deviceName, code }), () =>
			out(
				`The host window asks to allow this PC. Say yes there only if it shows ${bold(`${code.slice(0, 3)} ${code.slice(3)}`)}.\n`,
			),
		);
		if (hello.s !== 200) {
			out(`Not connected: ${hello.b ?? `status ${hello.s}`}\n`);
			client.stop();
			return 1;
		}
		out(`${bold("Connected")} ${dim(hello.b ?? "")}\n`);
		const history = await client.ask("history");
		if (history.s === 200 && history.b) {
			for (const entry of JSON.parse(history.b) as { role: string; text: string }[])
				out(entry.role === "user" ? `\n${bold(">")} ${entry.text}\n` : `\n${entry.text}\n`);
		}
		client.rendering = true;
		out(dim("\nType a message. /stop stops the host's turn, /status, /quit leaves.\n"));

		for (;;) {
			const text = await question(rl, "");
			if (text === undefined || /^\/(quit|exit)$/i.test(text.trim())) break;
			const trimmed = text.trim();
			if (!trimmed) continue;
			if (/^\/stop$/i.test(trimmed))
				void client.ask("stop").then((r) => out(dim(r.s === 200 ? "(stopped)\n" : `(stop: ${r.s})\n`)));
			else if (/^\/status$/i.test(trimmed)) void client.ask("status").then((r) => out(dim(`${r.b ?? r.s}\n`)));
			else
				void client.ask("prompt", trimmed).then((r) => {
					if (r.s !== 200) out(dim(`(not sent: ${r.b ?? r.s})\n`));
				});
		}
		client.stop();
		return 0;
	} catch (error) {
		out(`${error instanceof Error ? error.message : String(error)}\n`);
		return 1;
	} finally {
		rl.close();
	}
}
