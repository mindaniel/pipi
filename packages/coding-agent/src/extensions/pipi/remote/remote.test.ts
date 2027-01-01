import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AttachClient } from "./client.ts";
import { type Answer, openFrame, openPairing, randomDigits, sealFrame, sealPairing } from "./frame.ts";
import { RemoteHost } from "./host.ts";
import { Mailbox, Telegram } from "./mailbox.ts";
import { readRemote, writeRemote } from "./store.ts";

vi.mock("../web/secrets.ts", () => ({ seal: (v: string) => v, unseal: (v: string) => v }));

/** A fake Bot API holding one chat's pinned document message. */
function fakeTelegram() {
	const files = new Map<string, Buffer>();
	let pinned:
		| { message_id: number; caption: string; document: { file_id: string; file_unique_id: string } }
		| undefined;
	let nextId = 1;
	const calls: string[] = [];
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
				pinned = { message_id: nextId++, caption: String(params.caption), document };
				return ok({ message_id: pinned.message_id });
			}
			case "pinChatMessage":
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
			default:
				return new Response(JSON.stringify({ ok: false, error_code: 404, description: "Not Found" }));
		}
	}) as typeof fetch;
	return { impl, calls, pinned: () => pinned };
}

function fakeHost() {
	let idle = true;
	const sent: string[] = [];
	const confirms: string[] = [];
	let allow = true;
	const ctx = {
		hasUI: true,
		cwd: "C:/work",
		model: { provider: "p", id: "m" },
		isIdle: () => idle,
		abort: vi.fn(),
		sessionManager: { getSessionFile: () => undefined },
		ui: {
			setStatus: () => {},
			confirm: async (_title: string, message: string) => {
				confirms.push(message);
				return allow;
			},
		},
	};
	const pi = { getSessionName: () => "chat", sendUserMessage: (text: string) => sent.push(text) };
	return {
		ctx,
		pi,
		sent,
		confirms,
		setIdle: (value: boolean) => {
			idle = value;
		},
		setAllow: (value: boolean) => {
			allow = value;
		},
	};
}

let home: string;
beforeEach(() => {
	home = mkdtempSync(path.join(os.tmpdir(), "pipi-remote-"));
	vi.stubEnv("PIPI_DIR", home);
});
afterEach(() => {
	rmSync(home, { recursive: true, force: true });
});

describe("frames", () => {
	it("seals and opens, and a question cannot pass as an answer", () => {
		const key = randomBytes(32);
		const frame: Answer = { f: "1", t: 1, res: [], busy: false, turns: [] };
		const sealed = sealFrame(key, "a", frame);
		expect(openFrame(key, "a", sealed)).toEqual(frame);
		expect(() => openFrame(key, "q", sealed)).toThrow();
		expect(() => openFrame(randomBytes(32), "a", sealed)).toThrow();
	});

	it("opens a pairing box only with its code", () => {
		const secrets = { token: "t", chatId: 5, key: "k" };
		const box = sealPairing("12345678", secrets);
		expect(openPairing("12345678", box)).toEqual(secrets);
		expect(openPairing("12345679", box)).toBeUndefined();
		expect(() => openPairing("12345678", { ...box, expires: Date.now() - 1 })).toThrow(/expired/);
	});

	it("makes digit codes", () => {
		expect(randomDigits(8)).toMatch(/^\d{8}$/);
	});
});

describe("remote control", () => {
	async function setup() {
		const tg = fakeTelegram();
		const key = randomBytes(32);
		const mailbox = () => new Mailbox(new Telegram("TOKEN", tg.impl), 1, key);
		const h = fakeHost();
		const host = new RemoteHost({ pi: h.pi as never, ctx: h.ctx as never, mailbox: mailbox() });
		const out: Record<string, string> = { a: "", b: "" };
		const a = new AttachClient(mailbox(), "deva", (text) => {
			out.a += text;
		});
		const b = new AttachClient(mailbox(), "devb", (text) => {
			out.b += text;
		});
		a.rendering = true;
		b.rendering = true;
		let clock = Date.now();
		/** One round each, spaced past the resend and write gaps. */
		const round = async () => {
			clock += 4000;
			vi.setSystemTime(clock);
			await a.tick(clock);
			await b.tick(clock);
			await host.tick();
		};
		return { tg, h, host, a, b, out, round };
	}

	beforeEach(() => {
		vi.useFakeTimers({ toFake: ["Date"] });
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	it("pairs a device after the host says yes to its code, then runs its prompt", async () => {
		const { h, a, round } = await setup();
		const hello = a.ask("hello", JSON.stringify({ name: "LAPTOP", code: "482913" }));
		for (let i = 0; i < 4; i++) await round();
		await expect(hello).resolves.toMatchObject({ s: 200 });
		expect(h.confirms[0]).toContain("482 913");
		expect(readRemote().devices?.map((d) => d.id)).toEqual(["deva"]);

		const prompt = a.ask("prompt", "list files");
		for (let i = 0; i < 3; i++) await round();
		await expect(prompt).resolves.toMatchObject({ s: 200 });
		expect(h.sent).toEqual(["list files"]);
	});

	it("refuses a device the host said no to, and anything from an unpaired device", async () => {
		const { h, a, b, round } = await setup();
		h.setAllow(false);
		const hello = a.ask("hello", JSON.stringify({ name: "X", code: "111111" }));
		const prompt = b.ask("prompt", "rm -rf");
		for (let i = 0; i < 5; i++) await round();
		await expect(hello).resolves.toMatchObject({ s: 403 });
		await expect(prompt).resolves.toMatchObject({ s: 403 });
		expect(h.sent).toEqual([]);
	});

	it("two devices writing the same mailbox both get through, each prompt run once", async () => {
		const { h, a, b, round } = await setup();
		writeRemote({
			devices: [
				{ id: "deva", name: "A", added: "" },
				{ id: "devb", name: "B", added: "" },
			],
		});
		const pa = a.ask("prompt", "from a");
		const pb = b.ask("prompt", "from b");
		// b overwrites a in the first round; a sends again.
		for (let i = 0; i < 6; i++) await round();
		await expect(pa).resolves.toMatchObject({ s: 200 });
		await expect(pb).resolves.toMatchObject({ s: 200 });
		expect(h.sent.sort()).toEqual(["from a", "from b"]);
	});

	it("streams the host window's turn to every device", async () => {
		const { host, a, b, out, round } = await setup();
		writeRemote({
			devices: [
				{ id: "deva", name: "A", added: "" },
				{ id: "devb", name: "B", added: "" },
			],
		});
		void a.ask("status");
		void b.ask("status");
		await round();
		host.onInput("hello there");
		host.onToolStart("bash", { command: "ls" });
		host.onMessageUpdate({ role: "assistant", content: [{ type: "text", text: "Hi" }] });
		await round();
		await round();
		host.onMessageEnd({ role: "assistant", content: [{ type: "text", text: "Hi, done." }] });
		host.onAgentEnd();
		await round();
		await round();
		for (const text of [out.a, out.b]) {
			expect(text).toContain("host >");
			expect(text).toContain("hello there");
			expect(text).toContain("· bash ls");
			expect(text).toContain("Hi, done.");
		}
	});

	it("never writes the token into what it prints or throws", async () => {
		const failing = (async () => {
			throw new Error("connect failed https://api.telegram.org/botSECRET/getChat");
		}) as typeof fetch;
		const mailbox = new Mailbox(new Telegram("SECRET", failing), 1, randomBytes(32));
		await expect(mailbox.read()).rejects.toThrow(/network error/);
		await mailbox.read().catch((error: Error) => expect(error.message).not.toContain("SECRET"));
	});
});
