import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readTranscript, settled } from "../src/extensions/pipi/web/mirror.ts";

vi.mock("../src/extensions/pipi/web/secrets.ts", () => ({ unseal: () => "test-token" }));

const line = (value: unknown) => `${JSON.stringify(value)}\n`;
const user = (id: string, text: string) =>
	line({ type: "message", id, message: { role: "user", content: [{ type: "text", text }] } });
const assistant = (id: string, content: unknown[]) =>
	line({ type: "message", id, message: { role: "assistant", content, provider: "p", model: "m" } });

let root: string;
let session: string;

beforeEach(() => {
	// Not under the temp folder: runs there are left off the phone.
	root = mkdtempSync(path.join(process.cwd(), ".mirror-test-"));
	mkdirSync(path.join(root, "agent", "sessions", "--work--"), { recursive: true });
	session = path.join(root, "agent", "sessions", "--work--", "a.jsonl");
	writeFileSync(
		session,
		line({ type: "session", id: "s1", cwd: path.join(process.cwd(), "work") }) +
			user("u1", "list the files") +
			assistant("a1", [
				{ type: "thinking", thinking: "hidden" },
				{ type: "toolCall", name: "bash", arguments: { command: "ls" } },
			]) +
			line({ type: "message", id: "t1", message: { role: "toolResult", content: [{ type: "text", text: "x" }] } }) +
			assistant("a2", [{ type: "text", text: "Two files." }]),
	);
});

afterEach(() => {
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
	rmSync(root, { recursive: true, force: true });
});

describe("terminal chats on the phone", () => {
	it("folds an agent turn into one reply, without thinking or tool output", () => {
		const entries = readTranscript(session) ?? [];
		expect(entries.map((entry) => [entry.role, entry.lastId])).toEqual([
			["user", "u1"],
			["assistant", "a2"],
		]);
		expect(entries[1]?.text).toContain("`bash` ls");
		expect(entries[1]?.text).toContain("Two files.");
		expect(entries[1]?.text).not.toContain("hidden");
		expect(settled(entries)).toHaveLength(1);
		expect(readTranscript(session, "a2")).toEqual([]);
		expect(readTranscript(session, "gone")).toBeUndefined();
	});

	it("creates an issue, and sends a phone message into the open window without echoing it", async () => {
		vi.stubEnv("MINH_MOBILE_HOME", root);
		vi.stubEnv("HOME", root);
		vi.stubEnv("USERPROFILE", root);
		vi.stubEnv("PI_CODING_AGENT_DIR", path.join(root, "agent"));
		writeFileSync(
			path.join(root, "config.json"),
			JSON.stringify({ repo: "o/r", token: "sealed", allowedUsers: ["o"], cwd: root, pollSeconds: 3 }),
		);
		const posted: string[] = [];
		const incoming: unknown[] = [];
		let unchanged = 0;
		vi.stubGlobal("fetch", async (url: string, init: { method: string; body?: string; headers: object }) => {
			const route = url.replace("https://api.github.com/repos/o/r", "");
			let data: unknown = [];
			if (init.method === "POST") {
				posted.push((JSON.parse(init.body ?? "{}") as { body: string }).body);
				data = { number: 7, id: posted.length };
			} else if (route.startsWith("/issues/comments")) data = incoming.splice(0);
			else if (route.startsWith("/contents")) data = {};
			const headers = new Headers(route.startsWith("/issues?") ? { etag: '"same"' } : {});
			if (route.startsWith("/issues?") && "If-None-Match" in init.headers) {
				unchanged++;
				return { ok: false, status: 304, headers, json: async () => undefined };
			}
			return { ok: true, status: 200, headers, json: async () => data };
		});

		const { registerPhone } = await import("../src/extensions/pipi/web/phone.ts");
		const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
		const sent: string[] = [];
		const pi = {
			registerFlag: () => {},
			registerCommand: () => {},
			getFlag: () => true,
			on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => handlers.set(name, handler),
			sendUserMessage: (text: string) => {
				sent.push(text);
				appendFileSync(session, user("u2", text) + assistant("a3", [{ type: "text", text: "Done." }]));
			},
		};
		const ctx = {
			ui: { notify: () => {}, setStatus: () => {} },
			modelRegistry: { getAvailable: () => [] },
			sessionManager: { getSessionFile: () => session },
			isIdle: () => true,
		};
		registerPhone(pi as never);
		await handlers.get("session_start")?.({}, ctx);
		try {
			await vi.waitFor(() => expect(posted).toHaveLength(2), { timeout: 10_000 });
			expect(posted[0]).toContain("list the files");
			expect(posted[1]).toContain("Two files.");

			const now = new Date(Date.now() + 1000).toISOString();
			incoming.push({ id: 100, body: "and now?", created_at: now, issue_url: "x/issues/7", user: { login: "o" } });
			await vi.waitFor(() => expect(posted).toHaveLength(3), { timeout: 40_000 });
			expect(sent).toEqual(["and now?"]);
			expect(posted[2]).toContain("Done.");
			expect(posted[2]).toContain('"kind":"reply"');
			// The issue list was asked again with its ETag, and "unchanged" was no error.
			expect(unchanged).toBeGreaterThan(0);
		} finally {
			await handlers.get("session_shutdown")?.({ reason: "quit" }, ctx);
		}
	}, 60_000);
});
