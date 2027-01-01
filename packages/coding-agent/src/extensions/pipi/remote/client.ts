// `pipi attach`: control a shared pipi window on another PC through the Telegram board. A plain line view,
// no TUI: that window's reply streams in, what you type goes there.
//
//   pipi attach            paste the bot token (first time), pick a shared chat
//   pipi attach --forget   forget the bot token on this PC
//
// In the view: a line is sent as a message; /stop stops that window's turn; /quit (or Ctrl+C) leaves.

import os from "node:os";
import { createInterface, type Interface } from "node:readline";
import { type Action, type Board, boardKey, type HostSlot, prune, type Request, randomId, type Turn } from "./frame.ts";
import { Mailbox, Telegram } from "./mailbox.ts";
import { type Bot, loadBot, readRemote, saveBot, writeRemote } from "./store.ts";

const ACTIVE_POLL_MS = 500;
const IDLE_POLL_MS = 2000;
/** Written now and then so the shared window keeps streaming to this PC. */
const PING_MS = 4 * 60_000;
const WRITE_EVERY_MS = 800;

const dim = (text: string) => `\x1b[2m${text}\x1b[22m`;
const bold = (text: string) => `\x1b[1m${text}\x1b[22m`;

interface Open {
	request: Request;
	resolve: (result: { s: number; b?: string }) => void;
}

/** What has been printed of each turn, so only what is new gets printed. */
interface Shown {
	text: number;
	tools: number;
	done: boolean;
}

export class AttachClient {
	readonly deviceId: string;
	/** The shared window this PC controls. */
	readonly to: string;
	/** Set once the history is printed; turns are not printed before. */
	rendering = false;
	private readonly mailbox: Mailbox;
	private readonly print: (text: string) => void;
	private readonly open = new Map<string, Open>();
	private readonly shown = new Map<string, Shown>();
	private v = 0;
	private lastWrite = 0;
	private changed = true;
	private busy = false;
	private stopped = false;
	private midLine = false;

	constructor(mailbox: Mailbox, deviceId: string, to: string, print: (text: string) => void) {
		this.mailbox = mailbox;
		this.deviceId = deviceId;
		this.to = to;
		this.print = print;
	}

	/** Sends one action and waits for the shared window's result. */
	ask(m: Action, b?: string): Promise<{ s: number; b?: string }> {
		const request: Request = { k: randomId(), t: Date.now(), m, ...(b === undefined ? {} : { b }) };
		this.changed = true;
		return new Promise((resolve) => this.open.set(request.k, { request, resolve }));
	}

	/** Takes this PC off the board. */
	async stop(): Promise<void> {
		this.stopped = true;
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
				this.line(dim(`(connection: ${error instanceof Error ? error.message : String(error)}; retrying)`));
				await sleep(5000);
			}
			await sleep(this.busy || this.open.size ? ACTIVE_POLL_MS : IDLE_POLL_MS);
		}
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
			const next: Board = {
				hosts: board.hosts,
				devices: {
					...board.devices,
					[this.deviceId]: {
						v: this.v,
						seen: now,
						name: os.hostname(),
						to: this.to,
						reqs: [...this.open.values()].map((o) => o.request),
					},
				},
			};
			prune(next, now);
			await this.mailbox.write(next);
		}
	}

	onHost(host: HostSlot): void {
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
		for (const turn of host.turns) this.render(turn);
	}

	private render(turn: Turn): void {
		let shown = this.shown.get(turn.id);
		if (!this.rendering) {
			// Finished before the view opened: the history shows those. A live one is printed in full later.
			if (turn.done && !shown)
				this.shown.set(turn.id, { text: turn.text.length, tools: turn.tools.length, done: true });
			return;
		}
		if (!shown) {
			shown = { text: 0, tools: 0, done: false };
			this.shown.set(turn.id, shown);
			this.line(`\n${bold(`${turn.from} >`)} ${turn.user}`);
		}
		for (const tool of turn.tools.slice(shown.tools)) this.line(dim(`  · ${tool}`));
		shown.tools = turn.tools.length;
		if (turn.text.length < shown.text) shown.text = 0;
		const delta = turn.text.slice(shown.text);
		if (delta) {
			if (!this.midLine) this.print("\n");
			this.print(delta);
			this.midLine = !delta.endsWith("\n");
			shown.text = turn.text.length;
		}
		if (turn.done && !shown.done) {
			shown.done = true;
			if (this.midLine) this.print("\n");
			this.midLine = false;
		}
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

/** First run: the bot token, then the chat with the bot (found from a message sent to it). */
async function setup(rl: Interface, out: (text: string) => void): Promise<Bot | undefined> {
	const token = (await question(rl, "Bot token (the same one as on the other PC): "))?.trim();
	if (!token) return undefined;
	const tg = new Telegram(token);
	const me = await tg.getMe();
	let owner = await tg.findOwnerChat();
	while (!owner) {
		const go = await question(rl, `Send any message to @${me.username} in Telegram, then press Enter (q to stop): `);
		if (go === undefined || go.trim().toLowerCase() === "q") return undefined;
		owner = await tg.findOwnerChat();
	}
	const bot = { token, chatId: owner.chatId, botName: me.username ?? "" };
	saveBot(bot);
	out(dim(`Saved @${bot.botName} (your chat${owner.name ? ` as ${owner.name}` : ""}).\n`));
	return bot;
}

/** Entry of `pipi attach`; returns the exit code. */
export async function runAttach(args: string[]): Promise<number> {
	const out = (text: string) => process.stdout.write(text);
	if (args.includes("--forget")) {
		writeRemote({});
		out("The bot token is forgotten on this PC.\n");
		return 0;
	}
	if (args.includes("--help") || args.includes("-h")) {
		out("pipi attach: control a shared pipi window on another PC.\n  --forget  forget the bot token on this PC\n");
		return 0;
	}
	const rl = createInterface({ input: process.stdin, output: process.stdout });
	let client: AttachClient | undefined;
	try {
		const bot = loadBot() ?? (await setup(rl, out));
		if (!bot) return 1;
		const data = readRemote();
		const deviceId = data.deviceId ?? randomId(4);
		if (!data.deviceId) writeRemote({ ...data, deviceId });
		const mailbox = new Mailbox(new Telegram(bot.token), bot.chatId, boardKey(bot.token));

		await mailbox.read();
		const now = Date.now();
		const hosts = Object.entries(mailbox.board.hosts).filter(([, h]) => now - h.seen < 30 * 60_000);
		if (!hosts.length) {
			out("No shared chats. In a pipi window: /phone → Remote control → Share this chat.\n");
			return 1;
		}
		out(`${bold("Shared chats")}\n`);
		for (const [i, [, h]] of hosts.entries())
			out(`  ${i + 1}) ${h.name}  ${dim(h.info)}${h.busy ? "  (working)" : ""}\n`);
		const pick = hosts.length === 1 ? "1" : await question(rl, `Pick 1-${hosts.length}: `);
		const chosen = hosts[Number(pick) - 1];
		if (!chosen) return 1;

		client = new AttachClient(mailbox, deviceId, chosen[0], out);
		void client.run();
		out(dim(`Connecting to ${chosen[1].name}…\n`));
		const history = await client.ask("history");
		if (history.s === 200 && history.b) {
			for (const entry of JSON.parse(history.b) as { role: string; text: string }[])
				out(entry.role === "user" ? `\n${bold(">")} ${entry.text}\n` : `\n${entry.text}\n`);
		}
		client.rendering = true;
		out(dim("\nConnected. Type a message; /stop stops that window's turn, /quit leaves.\n"));

		for (;;) {
			const text = await question(rl, "");
			if (text === undefined || /^\/(quit|exit)$/i.test(text.trim())) break;
			const trimmed = text.trim();
			if (!trimmed) continue;
			const action: Action = /^\/stop$/i.test(trimmed) ? "stop" : "prompt";
			void client.ask(action, action === "prompt" ? trimmed : undefined).then((r) => {
				if (r.s !== 200) out(dim(`(not sent: ${r.b ?? r.s})\n`));
				else if (action === "stop") out(dim("(stopped)\n"));
			});
		}
		return 0;
	} catch (error) {
		out(`${error instanceof Error ? error.message : String(error)}\n`);
		return 1;
	} finally {
		await client?.stop();
		rl.close();
	}
}
