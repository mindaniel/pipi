import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RemoteController, type TurnView } from "./controller.ts";
import { FILE_KEEP_MS, fetchFile, PIECE_MAX, safeName, sendFile, sweepSent } from "./files.ts";
import {
	boardKey,
	doneLine,
	duration,
	emptyBoard,
	openBoard,
	randomId,
	sealBoard,
	sentLine,
	type Turn,
} from "./frame.ts";
import { RemoteHost } from "./host.ts";
import { Mailbox, Telegram } from "./mailbox.ts";
import { readBeacon, saveBeacon } from "./phone.ts";
import { chatRemote, setChatRemote } from "./store.ts";
import { readTranscript } from "./transcript.ts";

vi.mock("../web/secrets.ts", () => ({ seal: (v: string) => v, unseal: (v: string) => v }));
// The update itself is not run: a pull and rebuild, then a restart of the test process.
const updateCalls: string[] = [];
vi.mock("../update.ts", () => ({
	findCheckout: () => "C:/pipi",
	updatePipi: async (root: string, report: (text: string, level: string) => void) => {
		updateCalls.push(root);
		report("pipi is already up to date.", "info");
		return "current";
	},
}));

/** A fake Bot API holding one chat's pinned document message. */
function fakeTelegram() {
	const files = new Map<string, Buffer>();
	let pinned:
		| { message_id: number; caption: string; document: { file_id: string; file_unique_id: string } }
		| undefined;
	let nextId = 1;
	const calls: string[] = [];
	/** Incoming updates not yet confirmed (getUpdates with a higher offset drops them). */
	let updates: { update_id: number; message?: unknown; callback_query?: unknown }[] = [];
	let updateId = 100;
	const sent: { text: string; buttons?: string[] }[] = [];
	const messages = new Map<
		number,
		{ message_id: number; caption: string; document: { file_id: string; file_unique_id: string } }
	>();
	const deleted: number[] = [];
	let shortDescription = "";
	const store = (bytes: Buffer) => {
		const id = `f${nextId++}`;
		files.set(id, bytes);
		return { file_id: id, file_unique_id: `u${id}` };
	};
	const impl = (async (input: string | URL | Request, init?: RequestInit) => {
		const url = String(input);
		const fileMatch = /\/file\/bot[^/]+\/(.+)$/.exec(url);
		if (fileMatch) return new Response(new Uint8Array(files.get(fileMatch[1]) ?? Buffer.alloc(0)));
		const method = url.split("/").pop() as string;
		calls.push(method);
		const body = init?.body;
		const params: Record<string, unknown> = {};
		let blobs: Record<string, Blob> = {};
		if (body instanceof FormData) {
			blobs = {};
			for (const [key, value] of body.entries()) {
				if (typeof value === "string") params[key] = value;
				else blobs[key] = value;
			}
		} else if (typeof body === "string") Object.assign(params, JSON.parse(body));
		const ok = (result: unknown) => new Response(JSON.stringify({ ok: true, result }));
		switch (method) {
			case "getChat":
				return ok({ id: 1, pinned_message: pinned && structuredClone(pinned) });
			case "sendDocument": {
				const document = store(Buffer.from(await blobs.document.arrayBuffer()));
				const message = { message_id: nextId++, caption: String(params.caption ?? ""), document };
				messages.set(message.message_id, message);
				return ok({ message_id: message.message_id, document });
			}
			case "pinChatMessage":
				pinned = messages.get(Number(params.message_id));
				return ok(true);
			case "deleteMessage":
				deleted.push(Number(params.message_id));
				return ok(true);
			case "editMessageCaption":
				if (!pinned)
					return new Response(
						JSON.stringify({ ok: false, error_code: 400, description: "message to edit not found" }),
					);
				pinned.caption = String(params.caption);
				return ok(true);
			case "editMessageMedia": {
				if (!pinned)
					return new Response(
						JSON.stringify({ ok: false, error_code: 400, description: "message to edit not found" }),
					);
				const media = JSON.parse(String(params.media)) as { caption: string };
				pinned.caption = media.caption;
				pinned.document = store(Buffer.from(await blobs.frame.arrayBuffer()));
				return ok(true);
			}
			case "getFile":
				return ok({ file_path: params.file_id });
			case "getUpdates": {
				const offset = Number(params.offset ?? 0);
				updates = updates.filter((u) => u.update_id >= offset);
				return ok(updates);
			}
			case "sendMessage": {
				const markup = params.reply_markup as { inline_keyboard?: { text: string }[][] } | undefined;
				sent.push({ text: String(params.text), buttons: markup?.inline_keyboard?.map((row) => row[0].text) });
				return ok({ message_id: nextId++ });
			}
			case "answerCallbackQuery":
			case "sendChatAction":
			case "setMyCommands":
				return ok(true);
			case "setMyShortDescription":
				shortDescription = String(params.short_description);
				return ok(true);
			case "getMyShortDescription":
				return ok({ short_description: shortDescription });
			default:
				return new Response(JSON.stringify({ ok: false, error_code: 404, description: "Not Found" }));
		}
	}) as typeof fetch;
	return {
		impl,
		calls,
		sent,
		deleted,
		files,
		pinned: () => pinned,
		/** A message typed in a chat (1 is the owner's). */
		type: (text: string, chatId = 1) =>
			updates.push({ update_id: updateId++, message: { chat: { id: chatId }, text } }),
		/** A button of a sent list pressed. */
		press: (data: string) =>
			updates.push({ update_id: updateId++, callback_query: { id: "cb", data, message: { chat: { id: 1 } } } }),
	};
}

function fakeWindow() {
	let idle = true;
	const sent: string[] = [];
	const ctx = {
		cwd: "C:/work",
		model: { provider: "p", id: "m", input: ["text", "image"] },
		isIdle: () => idle,
		abort: vi.fn(),
		sessionManager: { getSessionFile: () => undefined },
		ui: { setStatus: () => {}, notify: () => {} },
	};
	const content: unknown[] = [];
	const pi = {
		getSessionName: () => "chat",
		sendUserMessage: (message: unknown) => {
			content.push(message);
			sent.push(typeof message === "string" ? message : ((message as { text?: string }[])[0]?.text ?? ""));
		},
	};
	return {
		ctx,
		pi,
		sent,
		content,
		setIdle: (value: boolean) => {
			idle = value;
		},
	};
}

let home: string;
beforeEach(() => {
	home = mkdtempSync(path.join(os.tmpdir(), "pipi-remote-"));
	vi.stubEnv("PIPI_DIR", home);
	vi.useFakeTimers({ toFake: ["Date"] });
});
afterEach(() => {
	vi.useRealTimers();
	rmSync(home, { recursive: true, force: true });
});

describe("board", () => {
	it("seals and opens with the key from the token only", () => {
		const board = emptyBoard();
		const sealed = sealBoard(boardKey("token-a"), board);
		expect(openBoard(boardKey("token-a"), sealed)).toEqual(board);
		expect(() => openBoard(boardKey("token-b"), sealed)).toThrow();
	});
});

describe("remote control", () => {
	function setup() {
		const tg = fakeTelegram();
		const mailbox = () => new Mailbox(new Telegram("TOKEN", tg.impl), 1, boardKey("TOKEN"));
		const w1 = fakeWindow();
		const w2 = fakeWindow();
		const h1 = new RemoteHost(randomId(), w1.pi as never, w1.ctx as never, mailbox());
		const h2 = new RemoteHost(randomId(), w2.pi as never, w2.ctx as never, mailbox());
		const out: Record<string, string[]> = { a: [], b: [] };
		const view = (log: string[]): TurnView => ({
			started: (turn) => log.push(`user ${turn.from}: ${turn.user}`),
			progress: (turn) => log.push(`live ${turn.text} [${turn.tools.join(",")}]`),
			finished: (turn) => log.push(`reply ${turn.text} [${turn.tools.join(",")}]`),
			trouble: (message) => log.push(`trouble ${message}`),
		});
		const a = new RemoteController(mailbox(), "deva", h1.id, view(out.a));
		const b = new RemoteController(mailbox(), "devb", h1.id, view(out.b));
		a.showing = true;
		b.showing = true;
		let clock = Date.now();
		/** One round each, in an order where every write lands between the others' read and write. */
		const round = async () => {
			clock += 1500;
			vi.setSystemTime(clock);
			await h1.tick();
			await h2.tick();
			await a.tick(clock);
			await b.tick(clock);
		};
		return { tg, mailbox, w1, w2, h1, h2, a, b, out, round };
	}

	it("lists every shared window for a PC to pick", async () => {
		const { mailbox, h1, h2, round } = setup();
		for (let i = 0; i < 3; i++) await round();
		const reader = mailbox();
		await reader.read();
		expect(Object.keys(reader.board.hosts).sort()).toEqual([h1.id, h2.id].sort());
	});

	it("runs prompts from two PCs in the picked window, each once, and not in the other window", async () => {
		const { w1, w2, a, b, round } = setup();
		const pa = a.ask("prompt", "from a");
		const pb = b.ask("prompt", "from b");
		for (let i = 0; i < 8; i++) await round();
		await expect(pa).resolves.toMatchObject({ s: 200 });
		await expect(pb).resolves.toMatchObject({ s: 200 });
		expect(w1.sent.sort()).toEqual(["from a", "from b"]);
		expect(w2.sent).toEqual([]);
	});

	it("streams the picked window's turn to every PC watching it", async () => {
		const { h1, a, b, out, round } = setup();
		void a.ask("history");
		void b.ask("history");
		for (let i = 0; i < 4; i++) await round();
		h1.onInput("hello there", false);
		h1.onToolStart("bash", { command: "ls" });
		h1.onMessageUpdate({ role: "assistant", content: [{ type: "text", text: "Hi" }] });
		await round();
		await round();
		h1.onMessageEnd({ role: "assistant", content: [{ type: "text", text: "Hi, done." }] });
		h1.onAgentEnd();
		for (let i = 0; i < 4; i++) await round();
		for (const log of [out.a, out.b]) {
			expect(log[0]).toBe("user here: hello there");
			expect(log).toContain("live Hi [bash ls]");
			expect(log.at(-1)).toBe("reply Hi, done. [bash ls]");
		}
	});

	it("a message sent while a turn runs waits: the running turn stays shown until the model takes it", async () => {
		const { h1, a, out, round } = setup();
		void a.ask("history");
		for (let i = 0; i < 4; i++) await round();
		h1.onInput("first", false);
		h1.onToolStart("bash", { command: "slow" });
		await round();
		h1.onInput("second", true);
		h1.onToolStart("bash", { command: "more" });
		for (let i = 0; i < 4; i++) await round();
		expect(out.a).not.toContain("user here: second");
		expect(out.a).toContain("live  [bash slow,bash more]");
		h1.onUserMessage({ role: "user" });
		h1.onMessageEnd({ role: "assistant", content: [{ type: "text", text: "Second done." }] });
		h1.onAgentEnd();
		for (let i = 0; i < 4; i++) await round();
		expect(out.a.filter((line) => line.startsWith("user") || line.startsWith("reply"))).toEqual([
			"user here: first",
			"reply  [bash slow,bash more]",
			"user here: second",
			"reply Second done. []",
		]);
	});

	it("runs /update from a controlling PC in the shared window and answers with its outcome", async () => {
		const { a, round } = setup();
		const update = a.ask("update");
		for (let i = 0; i < 4; i++) await round();
		await expect(update).resolves.toEqual({
			d: "deva",
			k: expect.any(String),
			s: 200,
			b: "pipi is already up to date.",
		});
		expect(updateCalls).toEqual(["C:/pipi"]);
	});

	it("a thinking model does not rewrite the board on every thinking update", async () => {
		const { tg, h1, a, out, round } = setup();
		void a.ask("history");
		for (let i = 0; i < 4; i++) await round();
		h1.onInput("think hard", false);
		await round();
		const edits = () => tg.calls.filter((c) => c.startsWith("edit")).length;
		const before = edits();
		for (let i = 0; i < 10; i++) {
			h1.onMessageUpdate({ role: "assistant", content: [{ type: "thinking", thinking: `step ${i}` }] });
			await round();
		}
		// One write for the stage changing to "thinking", none for the thinking itself.
		expect(edits() - before).toBe(1);
		expect(out.a).toContain("live  []");
	});

	it("takes a stopped window off the list", async () => {
		const { mailbox, h1, h2, round } = setup();
		for (let i = 0; i < 3; i++) await round();
		await h2.stop();
		const reader = mailbox();
		await reader.read();
		expect(Object.keys(reader.board.hosts)).toEqual([h1.id]);
	});

	it("never writes the token into what it throws", async () => {
		const failing = (async () => {
			throw new Error("connect failed https://api.telegram.org/botSECRET/getChat");
		}) as typeof fetch;
		const mailbox = new Mailbox(new Telegram("SECRET", failing), 1, boardKey("SECRET"));
		const error = await mailbox.read().catch((e: Error) => e);
		expect(String(error)).toMatch(/network error/);
		expect(String(error)).not.toContain("SECRET");
	});
});

describe("the phone (Telegram chat)", () => {
	function setup() {
		const tg = fakeTelegram();
		const mailbox = () => new Mailbox(new Telegram("TOKEN", tg.impl), 1, boardKey("TOKEN"));
		const w1 = fakeWindow();
		const w2 = fakeWindow();
		const h1 = new RemoteHost(randomId(), w1.pi as never, w1.ctx as never, mailbox());
		const h2 = new RemoteHost(randomId(), w2.pi as never, w2.ctx as never, mailbox());
		let clock = Date.now();
		const round = async () => {
			clock += 1500;
			vi.setSystemTime(clock);
			await h1.tick();
			await h2.tick();
		};
		return { tg, w1, w2, h1, h2, round };
	}

	it("one window takes the phone; a message runs there once and its reply comes back as a message", async () => {
		const { tg, w1, w2, h1, round } = setup();
		for (let i = 0; i < 3; i++) await round();
		tg.type("hello from the phone");
		tg.type("a stranger", 99);
		for (let i = 0; i < 3; i++) await round();
		expect(w1.sent).toEqual(["hello from the phone"]);
		expect(w2.sent).toEqual([]);
		h1.onInput("hello from the phone", false);
		h1.onMessageEnd({ role: "assistant", content: [{ type: "text", text: "Hi phone." }] });
		h1.onAgentEnd();
		await vi.waitFor(() =>
			expect(tg.sent.map((m) => m.text)).toEqual([
				expect.stringMatching(/^Hi phone\.\n\n— sent \d\d:\d\d:\d\d · received .*\ndone .*took/),
			]),
		);
	});

	it("/chats lists the shared chats as buttons, and a press moves the phone to that chat", async () => {
		const { tg, w1, w2, h2, round } = setup();
		for (let i = 0; i < 3; i++) await round();
		tg.type("/start chats");
		await round();
		expect(tg.sent.at(-1)?.buttons).toHaveLength(2);
		tg.press(`to:${h2.id}`);
		for (let i = 0; i < 3; i++) await round();
		expect(tg.sent.at(-1)?.text).toMatch(/^Talking to /);
		tg.type("now you");
		for (let i = 0; i < 3; i++) await round();
		expect(w2.sent).toEqual(["now you"]);
		expect(w1.sent).toEqual([]);
	});

	it("/stop and /update from the phone answer there", async () => {
		const { tg, w1, round } = setup();
		for (let i = 0; i < 3; i++) await round();
		tg.type("/stop");
		tg.type("/update");
		for (let i = 0; i < 3; i++) await round();
		await vi.waitFor(() =>
			expect(tg.sent.map((m) => m.text)).toEqual(
				expect.arrayContaining([
					"Stopped.",
					expect.stringMatching(/^Updating pipi on /),
					"pipi is already up to date.",
				]),
			),
		);
		expect(w1.ctx.abort).toHaveBeenCalledOnce();
	});

	it("keeps the chat id in the bot, readable only with the token's key", async () => {
		const tg = fakeTelegram();
		const bot = new Telegram("TOKEN", tg.impl);
		await saveBeacon(bot, boardKey("TOKEN"), 4242);
		expect(await readBeacon(bot, boardKey("TOKEN"))).toBe(4242);
		expect(await readBeacon(bot, boardKey("OTHER"))).toBeUndefined();
	});
});

describe("chat history", () => {
	it("folds an agent turn into one reply, without thinking or tool output", () => {
		const file = path.join(home, "s.jsonl");
		const line = (value: unknown) => `${JSON.stringify(value)}\n`;
		writeFileSync(
			file,
			line({ type: "session", id: "s1" }) +
				line({ type: "message", message: { role: "user", content: [{ type: "text", text: "list the files" }] } }) +
				line({
					type: "message",
					message: {
						role: "assistant",
						content: [
							{ type: "thinking", thinking: "hidden" },
							{ type: "toolCall", name: "bash", arguments: { command: "ls" } },
						],
					},
				}) +
				line({ type: "message", message: { role: "toolResult", content: [{ type: "text", text: "x" }] } }) +
				line({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "Two files." }] } }),
		);
		const entries = readTranscript(file);
		expect(entries.map((entry) => entry.role)).toEqual(["user", "assistant"]);
		expect(entries[1].text).toContain("`bash` ls");
		expect(entries[1].text).toContain("Two files.");
		expect(entries[1].text).not.toContain("hidden");
	});
});

describe("files", () => {
	function setup() {
		const tg = fakeTelegram();
		const mailbox = () => new Mailbox(new Telegram("TOKEN", tg.impl), 1, boardKey("TOKEN"));
		const w = fakeWindow();
		const h = new RemoteHost(randomId(), w.pi as never, w.ctx as never, mailbox());
		const turns: Turn[] = [];
		const view: TurnView = {
			started: () => {},
			progress: () => {},
			finished: (t) => turns.push(t),
			trouble: () => {},
		};
		const pc = new RemoteController(mailbox(), "pc", h.id, view);
		pc.showing = true;
		let clock = Date.now();
		const round = async () => {
			clock += 1500;
			vi.setSystemTime(clock);
			await h.tick();
			await pc.tick(clock);
		};
		return { tg, w, h, pc, turns, round };
	}

	it("a file sent with a prompt is saved for the agent, named in the prompt, and removed from the chat", async () => {
		const { tg, w, pc, round } = setup();
		for (let i = 0; i < 2; i++) await round();
		const ref = await sendFile(pc.box.tg, 1, pc.box.key, {
			name: "notes.txt",
			mime: "text/plain",
			data: Buffer.from("hello file"),
		});
		const asked = pc.ask("prompt", "read this", [ref]);
		for (let i = 0; i < 4; i++) await round();
		await expect(asked).resolves.toMatchObject({ s: 200 });
		expect(w.sent[0]).toMatch(/^read this\n\n\[Files sent from .*notes\.txt \(10 B\)\]$/s);
		const dir = path.join(home, "uploads", new Date().toISOString().slice(0, 10));
		expect(readFileSync(path.join(dir, readdirSync(dir)[0]), "utf8")).toBe("hello file");
		expect(tg.deleted).toEqual(ref.parts.map((p) => p.m));
	});

	it("a turn carries when it was uploaded, sent, received, started and done, to the PC that sent it", async () => {
		const { w, h, pc, turns, round } = setup();
		for (let i = 0; i < 2; i++) await round();
		const up = Date.now() - 5000;
		const ref = await sendFile(pc.box.tg, 1, pc.box.key, {
			name: "a.txt",
			mime: "text/plain",
			data: Buffer.from("x"),
		});
		const asked = pc.ask("prompt", "look", [ref], up);
		for (let i = 0; i < 4; i++) await round();
		await expect(asked).resolves.toMatchObject({ s: 200 });
		h.onInput(w.sent[0], false);
		h.onMessageEnd({ role: "assistant", content: [{ type: "text", text: "Seen." }] });
		h.onAgentEnd();
		for (let i = 0; i < 4; i++) await round();
		const at = turns.at(-1)?.at;
		expect(at?.up).toBe(up);
		expect(at?.sent).toBeGreaterThan(up);
		expect(at?.got).toBeGreaterThanOrEqual(at?.sent ?? Infinity);
		expect(at?.end).toBeGreaterThanOrEqual(at?.start ?? Infinity);
		expect(sentLine(at)).toMatch(/^sent \d\d:\d\d:\d\d \(upload \d+s\) · received \d\d:\d\d:\d\d \(\+/);
		expect(doneLine(at)).toMatch(/^done \d\d:\d\d:\d\d \(took /);
		expect(duration(65_000)).toBe("1m05s");
	});

	it("a picture also goes to a model that reads images", async () => {
		const { w, pc, round } = setup();
		for (let i = 0; i < 2; i++) await round();
		const ref = await sendFile(pc.box.tg, 1, pc.box.key, {
			name: "shot.png",
			mime: "image/png",
			data: Buffer.from([1, 2, 3]),
		});
		const asked = pc.ask("prompt", "", [ref]);
		for (let i = 0; i < 4; i++) await round();
		await expect(asked).resolves.toMatchObject({ s: 200 });
		expect(w.content[0]).toEqual([
			{ type: "text", text: expect.stringContaining("shot.png") },
			{ type: "image", data: Buffer.from([1, 2, 3]).toString("base64"), mimeType: "image/png" },
		]);
	});

	it("send_file puts the file on the turn, sealed, and a controlling PC gets the same bytes", async () => {
		const { tg, h, pc, turns, round } = setup();
		for (let i = 0; i < 2; i++) await round();
		const file = path.join(home, "report.bin");
		// Over one piece: two messages.
		const data = Buffer.alloc(PIECE_MAX + 1000, 7);
		writeFileSync(file, data);
		h.onInput("make the report", false);
		expect(await h.sendFile(file)).toMatch(/^Sent report\.bin/);
		h.onAgentEnd();
		for (let i = 0; i < 3; i++) await round();
		const ref = turns[0]?.files?.[0];
		expect(ref?.parts).toHaveLength(2);
		// What the chat holds is sealed, not the file.
		expect([...tg.files.values()].some((stored) => stored.subarray(0, 64).equals(data.subarray(0, 64)))).toBe(false);
		expect((await fetchFile(pc.box.tg, pc.box.key, ref as never)).equals(data)).toBe(true);
	});

	it("sent files are deleted from the chat after a day, not before", async () => {
		const { tg, h, pc, round } = setup();
		for (let i = 0; i < 2; i++) await round();
		const file = path.join(home, "old.txt");
		writeFileSync(file, "x");
		h.onInput("make it", false);
		await h.sendFile(file);
		const sentAt = Date.now();
		expect(await sweepSent(pc.box.tg, sentAt + FILE_KEEP_MS - 60_000)).toBe(0);
		expect(await sweepSent(pc.box.tg, sentAt + FILE_KEEP_MS + 60_000)).toBe(1);
		expect(tg.deleted).toHaveLength(1);
		// Already done: nothing left to delete.
		expect(await sweepSent(pc.box.tg, sentAt + FILE_KEEP_MS + 120_000)).toBe(0);
	});

	it("saves under a plain name only", () => {
		expect(safeName("../../etc/passwd")).toBe("passwd");
		expect(safeName("C:\\x\\a:b?.txt")).toBe("a_b_.txt");
		expect(safeName("..")).toBe("file");
	});
});

describe("settings per chat", () => {
	it("each chat keeps its own setting, and a chat whose file is gone is forgotten", () => {
		const a = path.join(home, "a.jsonl");
		const b = path.join(home, "b.jsonl");
		writeFileSync(a, "");
		writeFileSync(b, "");
		setChatRemote(a, { kind: "share", id: "board-a" });
		setChatRemote(b, { kind: "control", host: "castle-id", name: "castle" });
		expect(chatRemote(a)).toEqual({ kind: "share", id: "board-a" });
		expect(chatRemote(b)).toEqual({ kind: "control", host: "castle-id", name: "castle" });
		rmSync(a);
		setChatRemote(b, undefined);
		expect(chatRemote(a)).toBeUndefined();
		expect(chatRemote(b)).toBeUndefined();
		expect(chatRemote(undefined)).toBeUndefined();
	});
});
