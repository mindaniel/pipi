// /runbatch: send a prompt, then each batch file as its own message, and save each reply next to its batch.
//
// Ported from clinemin's batch runner. Every message carries the raw-message marker, so a web chat gets
// exactly the prompt and batch text (no system prompt, no history labels), and tools are switched off for
// the run so a ```powershell block in a reply is saved, not executed. The prompt opens a new web chat, and
// the batches follow in it. A new chat (with the prompt again) is opened every `fresh` batches, when the
// chat nears its context limit, when the site ends the chat, and after a profile rotation.
//
// Profile rotation (`/runbatch profiles a,b,c`): when the site answers with its usage-limit notice, the run
// moves to the next browser profile that is not spent. When all are spent it waits for the earliest reset.

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { appendFile, mkdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ExtensionAPI, ExtensionCommandContext } from "../../../core/extensions/types.ts";
import { RAW_WEB_MESSAGE_MARKER } from "./shared.ts";

/** Share of the model's context window at which a new chat is opened. */
const AUTO_FRESH_CONTEXT_RATIO = 0.9;
/** Web chats that get slow or end well before their window: renew them earlier (Qwen ends near 600k). */
const WEB_CHAT_FRESH_TOKENS: Record<string, number> = { "qwen-web": 400_000 };
const RESET_MARGIN_MS = 2 * 60_000;
const FIVE_HOURS_MS = 5 * 60 * 60_000;
const ONE_DAY_MS = 24 * 60 * 60_000;
const PAGE_FAILURE_PAUSE_MS = 15 * 60_000;
const LOG_FILE = path.join(os.homedir(), ".pipi", "logs", "runbatch.log");

interface Batch {
	path: string;
	status: "pending" | "running" | "done" | "error";
	detail?: string;
}

interface RunState {
	prompt?: { text: string; source?: string };
	batches: Batch[];
	/** New chat every N batches; 0 = only when needed (auto). */
	fresh: number;
	profiles: string[];
	/** Epoch ms before which a profile is not used, by profile name. */
	spentUntil: Record<string, number>;
	refusals: Record<string, number>;
	/** Browser failures in a row; two set the profile aside for PAGE_FAILURE_PAUSE_MS. */
	pageFailures: number;
	running: boolean;
	stopRequested: boolean;
	/** Open a new chat (prompt first) before the next batch. */
	needFreshChat: boolean;
	lastReply: string | null;
}

/** Registers /runbatch and the --runbatch flag. */
export function registerRunBatch(pi: ExtensionAPI): void {
	const state: RunState = {
		batches: [],
		fresh: 0,
		profiles: [],
		spentUntil: {},
		refusals: {},
		pageFailures: 0,
		running: false,
		stopRequested: false,
		needFreshChat: true,
		lastReply: null,
	};

	pi.registerFlag("runbatch", {
		description: 'Start /runbatch at launch: --runbatch "<prompt file> <batch folder or files>"',
		type: "string",
	});
	pi.on("session_start", async (_event, ctx) => {
		const value = pi.getFlag("runbatch");
		if (typeof value === "string" && value.trim() && !state.running && state.batches.length === 0) {
			await handle(pi, state, value, ctx as ExtensionCommandContext);
		}
	});

	pi.registerCommand("runbatch", {
		description:
			"Run batch files through the model: /runbatch <prompt file> <folder|files>, or prompt/add/go/stop/clear/fresh N/profiles a,b/status",
		handler: async (args, ctx) => handle(pi, state, args, ctx),
	});
}

async function handle(pi: ExtensionAPI, state: RunState, args: string, ctx: ExtensionCommandContext): Promise<void> {
	const [word = "", ...rest] = args.trim().split(/\s+/);
	const restText = args.trim().slice(word.length).trim();
	switch (word.toLowerCase()) {
		case "":
		case "status":
			ctx.ui.notify(describe(state), "info");
			return;
		case "prompt":
			setPrompt(state, restText);
			ctx.ui.notify(`Prompt set (${state.prompt?.text.length ?? 0} chars).`, "info");
			return;
		case "add":
			ctx.ui.notify(`Queued ${addBatches(state, restText)} batch file(s).`, "info");
			return;
		case "go":
		case "start":
			start(pi, state, ctx);
			return;
		case "stop":
			state.stopRequested = true;
			ctx.abort();
			ctx.ui.notify("Stopping after the current turn. /runbatch go carries on in the same chat.", "info");
			return;
		case "clear":
		case "new":
			state.needFreshChat = true;
			state.batches = state.batches.filter((b) => b.status !== "done");
			ctx.ui.notify("The next run starts a new chat with the prompt.", "info");
			return;
		case "reset":
			state.prompt = undefined;
			state.batches = [];
			state.needFreshChat = true;
			ctx.ui.notify("Prompt and queue cleared.", "info");
			return;
		case "fresh":
			state.fresh = rest[0] === "auto" || !rest[0] ? 0 : Math.max(0, Number(rest[0]) || 0);
			ctx.ui.notify(state.fresh ? `New chat every ${state.fresh} batches.` : "New chat only when needed.", "info");
			return;
		case "profiles":
			state.profiles = restText
				.split(/[\s,]+/)
				.map((name) => name.trim())
				.filter(Boolean);
			ctx.ui.notify(
				state.profiles.length ? `Rotating over: ${state.profiles.join(", ")}` : "Profile rotation off.",
				"info",
			);
			return;
		default: {
			// `/runbatch <prompt file> <batches...>`: the first path is the prompt unless one is already set.
			const paths = parsePathList(args);
			if (!state.prompt && paths[0] && isFile(paths[0])) {
				setPrompt(state, paths[0]);
				paths.shift();
			}
			const added = addBatches(state, paths.map((p) => `"${p}"`).join(" "));
			if (state.prompt && pendingCount(state) > 0) {
				ctx.ui.notify(`Prompt set, ${added} batch file(s) queued. Starting.`, "info");
				start(pi, state, ctx);
			} else {
				ctx.ui.notify(`${describe(state)}\nSet a prompt and add batches, then /runbatch go.`, "info");
			}
		}
	}
}

function setPrompt(state: RunState, value: string): void {
	const bare = value.trim().replace(/^["']|["']$/g, "");
	state.prompt = isFile(bare) ? { text: readFileSync(bare, "utf8"), source: bare } : { text: value.trim() };
	state.needFreshChat = true;
}

function addBatches(state: RunState, text: string): number {
	let added = 0;
	for (const p of parsePathList(text)) {
		const files = isDir(p) ? unrepliedBatches(p) : isFile(p) ? [p] : [];
		for (const file of files) {
			if (state.batches.some((b) => b.path === file)) continue;
			state.batches.push({ path: file, status: "pending" });
			added++;
		}
	}
	state.batches.sort((a, b) => byFileName(a.path, b.path));
	return added;
}

function pendingCount(state: RunState): number {
	return state.batches.filter((b) => b.status === "pending" || b.status === "error").length;
}

function describe(state: RunState): string {
	const count = (s: Batch["status"]) => state.batches.filter((b) => b.status === s).length;
	return [
		`runbatch: ${state.running ? "running" : "idle"}`,
		`prompt: ${state.prompt ? (state.prompt.source ?? `${state.prompt.text.length} chars`) : "(none)"}`,
		`batches: ${state.batches.length} (${count("done")} done, ${count("pending")} pending, ${count("error")} failed)`,
		`fresh: ${state.fresh || "auto"}${state.profiles.length ? `, profiles: ${state.profiles.join(", ")}` : ""}`,
	].join("\n");
}

function start(pi: ExtensionAPI, state: RunState, ctx: ExtensionCommandContext): void {
	if (state.running) {
		ctx.ui.notify("A run is already going. /runbatch stop to stop it.", "warning");
		return;
	}
	if (!state.prompt) {
		ctx.ui.notify("No prompt set: /runbatch prompt <file or text>.", "warning");
		return;
	}
	if (pendingCount(state) === 0) {
		ctx.ui.notify("No pending batches: /runbatch add <folder or files>.", "warning");
		return;
	}
	state.running = true;
	state.stopRequested = false;
	const toolsBefore = pi.getActiveTools();
	pi.setActiveTools([]);
	void runLoop(state, ctx, (text) => pi.sendUserMessage(text))
		.catch((error: unknown) =>
			log(ctx, `runbatch stopped: ${error instanceof Error ? error.message : String(error)}`),
		)
		.finally(() => {
			state.running = false;
			try {
				pi.setActiveTools(toolsBefore);
			} catch {
				// The session was replaced by a new chat; its tools were set up fresh.
			}
		});
}

type Send = (text: string) => void | Promise<void>;

/** Runs pending batches in the current session; a new chat continues in a replacement session. */
async function runLoop(state: RunState, ctx: ExtensionCommandContext, send: Send): Promise<void> {
	let sinceFresh = 0;
	let chatChars = 0;
	for (;;) {
		if (state.stopRequested) {
			log(ctx, "runbatch paused. /runbatch go carries on.");
			return;
		}
		const batch = state.batches.find((b) => b.status === "pending" || b.status === "error");
		if (!batch) {
			log(ctx, `runbatch finished: ${state.batches.filter((b) => b.status === "done").length} batch(es) saved.`);
			return;
		}
		if (!(await useAvailableProfile(state, ctx))) return;
		const window =
			WEB_CHAT_FRESH_TOKENS[ctx.model?.provider ?? ""] ??
			(ctx.model?.contextWindow ?? 128_000) * AUTO_FRESH_CONTEXT_RATIO;
		if (state.fresh > 0 && sinceFresh >= state.fresh) state.needFreshChat = true;
		if (chatChars / 3 >= window) state.needFreshChat = true;

		if (state.needFreshChat) {
			state.needFreshChat = false;
			const promptText = state.prompt?.text ?? "";
			await ctx.newSession({
				withSession: async (next) => {
					log(next, "runbatch: new chat, sending the prompt");
					const reply = await turn(
						next,
						(text) => next.sendUserMessage(text),
						batchMessage(promptText, chatTag()),
					);
					if (reply.error && !reply.text) {
						log(next, `runbatch: the prompt got no reply (${reply.error}). Stopping; /runbatch go retries.`);
						state.needFreshChat = true;
						return;
					}
					await runLoop(state, next, (text) => next.sendUserMessage(text));
				},
			});
			return;
		}

		batch.status = "running";
		const content = readFileSync(batch.path, "utf8");
		log(ctx, `runbatch: ${path.basename(batch.path)}`);
		const reply = await turn(ctx, send, batchMessage(content));
		chatChars += content.length + reply.text.length;
		sinceFresh++;

		if (state.stopRequested && !reply.text) {
			batch.status = "pending";
			continue;
		}
		const verdict = await judge(state, reply, content, ctx);
		if (verdict.kind === "saved") {
			const out = replyPathFor(batch.path);
			await writeFile(out, `${reply.text.trim()}\n`, "utf8");
			batch.status = "done";
			batch.detail = out;
			state.lastReply = reply.text;
			const profile = await activeProfile();
			state.refusals[profile] = 0;
			state.pageFailures = 0;
			log(ctx, `runbatch: saved ${path.basename(out)}`);
			continue;
		}
		batch.status = "error";
		batch.detail = verdict.reason;
		log(ctx, `runbatch: ${path.basename(batch.path)} not saved: ${verdict.reason}`);
		if (verdict.kind === "new-chat") state.needFreshChat = true;
		if (verdict.kind === "stop") {
			state.stopRequested = true;
		}
	}
}

/** Sends one message and waits for the turn, returning the reply text and any error it ended with. */
async function turn(ctx: ExtensionCommandContext, send: Send, text: string): Promise<{ text: string; error?: string }> {
	const before = ctx.sessionManager.getBranch().length;
	await send(text);
	await ctx.waitForIdle();
	const texts: string[] = [];
	let error: string | undefined;
	for (const entry of ctx.sessionManager.getBranch().slice(before)) {
		if (entry.type !== "message" || entry.message.role !== "assistant") continue;
		for (const part of entry.message.content)
			if (part.type === "text" && part.text.trim()) texts.push(part.text.trim());
		if (entry.message.stopReason === "error") error = entry.message.errorMessage;
	}
	return { text: texts.join("\n\n"), error };
}

type Verdict = { kind: "saved" } | { kind: "retry" | "new-chat" | "stop"; reason: string };

/** Decides what a batch's reply means: save it, retry it, open a new chat, or rotate/stop on a limit. */
async function judge(
	state: RunState,
	reply: { text: string; error?: string },
	content: string,
	ctx: ExtensionCommandContext,
): Promise<Verdict> {
	const errorText = reply.error ?? "";
	if (isLimitNotice(reply.text) || isLimitNotice(errorText)) {
		await markSpent(state, `${reply.text}\n${errorText}`);
		return state.profiles.length > 1
			? { kind: "new-chat", reason: "usage limit reached; rotating profile" }
			: { kind: "stop", reason: "usage limit reached" };
	}
	if (isChatEndedError(errorText) || isContextOverflowError(errorText)) {
		return { kind: "new-chat", reason: "the chat is full; continuing in a new one" };
	}
	if (!reply.text) {
		if (isPageFailureError(errorText)) {
			state.pageFailures++;
			if (state.pageFailures >= 2) {
				state.pageFailures = 0;
				state.spentUntil[await activeProfile()] = Date.now() + PAGE_FAILURE_PAUSE_MS;
			}
			return { kind: "new-chat", reason: `browser error: ${firstLine(errorText)}` };
		}
		return { kind: "stop", reason: `no reply${errorText ? ` (${firstLine(errorText)})` : ""}` };
	}
	const wrong = wrongReplyReason(content, reply.text, state.lastReply);
	if (wrong) {
		ctx.ui.notify(`runbatch: ${wrong}`, "warning");
		return { kind: "new-chat", reason: wrong };
	}
	return { kind: "saved" };
}

async function activeProfile(): Promise<string> {
	const profiles = await import("./tool-pipeline/browser-profiles.ts");
	return profiles.getActiveBrowserProfile();
}

async function markSpent(state: RunState, notice: string): Promise<void> {
	const now = Date.now();
	const profile = await activeProfile();
	const refusals = (state.refusals[profile] ?? 0) + 1;
	state.refusals[profile] = refusals;
	const said = readLimitNotice(notice, now);
	let until =
		said.resetAt && said.resetAt > now
			? said.resetAt + RESET_MARGIN_MS
			: now + (said.weekly ? ONE_DAY_MS : FIVE_HOURS_MS);
	// Refused again with nothing saved since: probably the weekly cap even when the notice does not say so.
	if (refusals >= 2 && !said.resetAt) until = Math.max(until, now + (refusals === 2 ? 12 : 24) * 3_600_000);
	state.spentUntil[profile] = until;
}

/**
 * Switches to a usable profile when rotating, waiting for the earliest reset when all are spent.
 * Returns false when the run was stopped while waiting.
 */
async function useAvailableProfile(state: RunState, ctx: ExtensionCommandContext): Promise<boolean> {
	if (state.profiles.length === 0) {
		const until = state.spentUntil[await activeProfile()];
		return until === undefined || until <= Date.now() || waitUntil(state, ctx, until);
	}
	const profiles = await import("./tool-pipeline/browser-profiles.ts");
	for (;;) {
		const now = Date.now();
		const current = profiles.getActiveBrowserProfile();
		const order = [current, ...state.profiles.filter((p) => p !== current)].filter((p) => state.profiles.includes(p));
		const free = order.find((p) => (state.spentUntil[p] ?? 0) <= now);
		if (free) {
			if (free !== current) {
				profiles.setActiveBrowserProfile(free);
				state.needFreshChat = true;
				log(ctx, `runbatch: switched to profile "${free}"`);
			}
			return true;
		}
		const earliest = Math.min(...state.profiles.map((p) => state.spentUntil[p] ?? now));
		if (!(await waitUntil(state, ctx, earliest))) return false;
	}
}

async function waitUntil(state: RunState, ctx: ExtensionCommandContext, until: number): Promise<boolean> {
	log(ctx, `runbatch: every profile is spent; waiting until ${new Date(until).toLocaleString()}`);
	while (Date.now() < until) {
		if (state.stopRequested) return false;
		ctx.ui.setStatus("runbatch", `runbatch waiting ${Math.ceil((until - Date.now()) / 60_000)} min`);
		await new Promise((resolve) => setTimeout(resolve, Math.min(30_000, until - Date.now())));
	}
	ctx.ui.setStatus("runbatch", undefined);
	state.needFreshChat = true;
	return true;
}

function log(ctx: ExtensionCommandContext, line: string): void {
	ctx.ui.notify(line, "info");
	void mkdir(path.dirname(LOG_FILE), { recursive: true })
		.then(() => appendFile(LOG_FILE, `${new Date().toISOString()} ${line}\n`, "utf8"))
		.catch(() => undefined);
}

function firstLine(text: string): string {
	return text.split("\n")[0]?.slice(0, 200) ?? "";
}

/** A tag that makes the web provider open a new chat even when the prompt text is the same as before. */
function chatTag(): string {
	return `run${Date.now().toString(36)}`;
}

/** The message as sent: marked so the web chat gets exactly this text. */
function batchMessage(text: string, tag?: string): string {
	return `${RAW_WEB_MESSAGE_MARKER}${tag ? `#${tag}` : ""}\n${text.trim()}`;
}

/** File paths in text: quoted, bare, several per line; a whole line that is one existing file may have spaces. */
function parsePathList(text: string): string[] {
	const out: string[] = [];
	for (const line of text.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		const bare = trimmed.replace(/^["']|["']$/g, "");
		if (isFile(bare) || isDir(bare)) {
			out.push(bare);
			continue;
		}
		for (const m of trimmed.matchAll(/"([^"]+)"|'([^']+)'|(\S+)/g)) out.push(m[1] ?? m[2] ?? m[3] ?? "");
	}
	return out.filter(Boolean);
}

function isFile(p: string): boolean {
	try {
		return existsSync(p) && statSync(p).isFile();
	} catch {
		return false;
	}
}

function isDir(p: string): boolean {
	try {
		return existsSync(p) && statSync(p).isDirectory();
	} catch {
		return false;
	}
}

function isReplyFile(name: string): boolean {
	return /_reply(_\d+)?\.txt$/i.test(name);
}

/** The batch .txt files under a folder (recursively) that have no reply yet, in file-name order. */
function unrepliedBatches(dir: string): string[] {
	const out: string[] = [];
	const walk = (d: string) => {
		let names: string[];
		try {
			names = readdirSync(d);
		} catch {
			return;
		}
		const replied = new Set(
			names.filter(isReplyFile).map((n) => n.replace(/_reply(_\d+)?\.txt$/i, "").toLowerCase()),
		);
		for (const n of names) {
			const full = path.join(d, n);
			if (isDir(full)) walk(full);
			else if (
				/\.txt$/i.test(n) &&
				!isReplyFile(n) &&
				!/_reply(?![a-z])/i.test(n) &&
				!replied.has(n.replace(/\.txt$/i, "").toLowerCase())
			)
				out.push(full);
		}
	};
	walk(dir);
	return out.sort(byFileName);
}

/** Natural path order: batch_9 before batch_10, case ignored. */
function byFileName(a: string, b: string): number {
	return a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });
}

/** `<dir>/<stem>_reply.txt`, or `_reply_2`, `_reply_3` ... when taken. */
function replyPathFor(batchPath: string): string {
	const dir = path.dirname(batchPath);
	const stem = path.basename(batchPath, path.extname(batchPath));
	let candidate = path.join(dir, `${stem}_reply.txt`);
	for (let n = 2; existsSync(candidate); n++) candidate = path.join(dir, `${stem}_reply_${n}.txt`);
	return candidate;
}

/** A short reply that is the site's usage-limit notice rather than an answer. */
function isLimitNotice(reply: string): boolean {
	const t = reply.trim();
	return (
		t.length > 0 &&
		t.length < 600 &&
		/(reached|hit) (your|the|today['’]?s) [\w .-]{0,40}limit|usage limit|daily limit|chat limit|out of (free )?messages/i.test(
			t,
		)
	);
}

function isChatEndedError(text: string): boolean {
	return /\(chat ended\)|the request is ended/i.test(text);
}

function isContextOverflowError(text: string): boolean {
	return /exceeds the (available )?context size|maximum output token limit|context[_ ]length[_ ]exceeded|maximum context length|prompt is too long/i.test(
		text,
	);
}

function isPageFailureError(text: string): boolean {
	return /could not read \w+'s finished reply|stopped responding to CDP|CDP timeout|timeout waiting for completion|issue connecting to|Qwen error|did not send the message|Could not connect to Chrome DevTools/i.test(
		text,
	);
}

const WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

/** What a limit notice says: whether it is a weekly cap, and the local reset time it names, if any. */
function readLimitNotice(text: string, now: number): { weekly: boolean; resetAt?: number } {
	const t = text.toLowerCase();
	const weekly = /week|7[- ]day|seven[- ]day/.test(t);
	const inHours = /\bin\s+(\d+(?:\.\d+)?)\s*(hours?|hrs?|h|minutes?|mins?|m)\b/.exec(t);
	if (inHours) {
		const n = Number(inHours[1]);
		return { weekly, resetAt: now + (/^m/.test(inHours[2] ?? "") ? n * 60_000 : n * 3_600_000) };
	}
	const m =
		/(?:resets?|reset at|until|back at|back on|available|try again)[^0-9]{0,24}?(?:\b(sun|mon|tue|wed|thu|fri|sat)[a-z]*\.?,?\s+)?(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/.exec(
			t,
		);
	if (!m) {
		if (!weekly && /today['’]?s|daily/.test(t)) {
			const d = new Date(now);
			d.setHours(24, 0, 0, 0);
			return { weekly, resetAt: d.getTime() };
		}
		return { weekly };
	}
	let hour = Number(m[2]);
	const min = Number(m[3] ?? 0);
	if (m[4] === "pm" && hour < 12) hour += 12;
	if (m[4] === "am" && hour === 12) hour = 0;
	if ((!m[4] && !m[3]) || hour > 23 || min > 59) return { weekly };
	const d = new Date(now);
	d.setHours(hour, min, 0, 0);
	const day = m[1] ? WEEKDAYS.indexOf(m[1]) : -1;
	if (day >= 0) {
		let add = (day - d.getDay() + 7) % 7;
		if (add === 0 && d.getTime() <= now) add = 7;
		d.setDate(d.getDate() + add);
	} else if (d.getTime() <= now) {
		d.setDate(d.getDate() + 1);
	}
	return { weekly, resetAt: d.getTime() };
}

/** Why a reply is not this batch's answer (a repeat of the last one, or other report ids), else undefined. */
function wrongReplyReason(batchContent: string, reply: string, lastReply: string | null): string | undefined {
	const t = reply.trim();
	if (lastReply !== null && t.length > 0 && t === lastReply.trim()) {
		return "the reply is the same as the previous batch's (the site probably refused the turn)";
	}
	const want = new Set([...batchContent.matchAll(/^=== REPORT ([^\s|=]+)/gm)].map((m) => m[1] ?? ""));
	const got = [...t.matchAll(/"report_id"\s*:\s*"?([^",}\s]+)/g)].map((m) => m[1] ?? "");
	if (want.size > 0 && got.length > 0 && !got.some((id) => want.has(id))) {
		return `the reply answers other reports (${got.slice(0, 3).join(", ")}), not this batch's`;
	}
	return undefined;
}
