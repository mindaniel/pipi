// The phone bridge: chat with pipi from the phone app through a private GitHub repo (clinemin's /setupweb).
//
// Same protocol as clinemin's bridge, so the existing phone app keeps working: an issue is a chat, its body
// the first message; a comment from an allowed user is a message; the bridge's own comments start with a
// hidden `<!-- minh {...} -->` marker; an `<!-- minh-options {...} -->` line picks provider, model and folder;
// `/stop` stops the running turn. Each chat runs in its own pipi RPC worker. Terminal chats are copied to issues
// too (mirror.ts); a phone message in the chat open in the bridge's window goes into that window. The settings and the sealed
// token come from clinemin's ~/.minh-mobile/config.json; pipi keeps its own progress in ~/.pipi/phone.json.
//
// Run it with `/phone on` in a pipi window, or `pipi --phone` to keep a bridge running.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { getSessionsDir } from "../../../config.ts";
import type { ExtensionAPI, ExtensionContext } from "../../../core/extensions/types.ts";
import { remoteLabel, remoteMenu } from "../remote/index.ts";
import {
	describeChat,
	type LocalChat,
	lastEntryId,
	listSessionFiles,
	type MirrorEntry,
	readTranscript,
	settled,
} from "./mirror.ts";
import { askWorker, type RpcWorker, startRpcWorker } from "./rpc-worker.ts";
import { unseal } from "./secrets.ts";

const CONFIG_FILE = path.join(
	process.env.MINH_MOBILE_HOME?.trim() || path.join(os.homedir(), ".minh-mobile"),
	"config.json",
);
const STATE_FILE = path.join(os.homedir(), ".pipi", "phone.json");
const API = "https://api.github.com";
const MAX_COMMENT_CHARS = 60_000;
const OPTIONS_REFRESH_MS = 30 * 60_000;
const MIRROR_EVERY_MS = 20_000;
/** A terminal chat's last reply is copied once its file has been still this long. */
const MIRROR_QUIET_MS = 15_000;
/** GitHub writes per round, to stay within its limits. */
const MIRROR_WRITES = 10;
const MIRROR_DAYS = 7;
const MIRROR_BACKFILL_CHATS = 15;
const MIRROR_BACKFILL_ENTRIES = 6;

interface BridgeConfig {
	repo: string;
	token: string;
	allowedUsers: string[];
	cwd: string;
	folders?: string[];
	provider?: string;
	model?: string;
	pollSeconds: number;
	mirrorTerminal: boolean;
}

interface ChatOptions {
	provider?: string;
	model?: string;
	cwd?: string;
	createFolder?: boolean;
}

interface BridgeState {
	startedAt: string;
	lastCommentId: number;
	commentsSince: string;
	openedIssues: number[];
	/** `sessionFile` is set for a mirrored terminal chat: phone messages continue that session. */
	chats: Record<string, { options?: ChatOptions; closed?: boolean; sessionFile?: string }>;
	/** Terminal chats by session id: their issue and the last entry copied there. */
	mirrors?: Record<string, { issue: number; file: string; lastId: string }>;
}

/** The pipi window the bridge runs in; replaced when that window switches sessions. */
interface Host {
	pi: ExtensionAPI;
	ctx: ExtensionContext;
}

interface Issue {
	number: number;
	title: string;
	body: string | null;
	state: string;
	created_at: string;
	user: { login: string };
	pull_request?: unknown;
}

interface Comment {
	id: number;
	body: string;
	created_at: string;
	updated_at: string;
	issue_url: string;
	user: { login: string };
}

const MARKER = /^<!-- minh (\{.*?\}) -->\r?\n?/;
const OPTIONS = /^<!-- minh-options (\{.*?\}) -->\r?\n?/;

/** Choices made in the /phone box; they win over clinemin's ~/.minh-mobile/config.json. */
interface PhoneSettings {
	provider?: string;
	model?: string;
	cwd?: string;
	siteUrl?: string;
	mirrorTerminal?: boolean;
}

const SETTINGS_FILE = path.join(os.homedir(), ".pipi", "phone-settings.json");

function readSettings(): PhoneSettings {
	try {
		return JSON.parse(readFileSync(SETTINGS_FILE, "utf8")) as PhoneSettings;
	} catch {
		return {};
	}
}

function saveSettings(settings: PhoneSettings): void {
	mkdirSync(path.dirname(SETTINGS_FILE), { recursive: true });
	writeFileSync(SETTINGS_FILE, `${JSON.stringify(settings, null, "\t")}\n`, "utf8");
}

/** The phone app's address: the saved one, else GitHub Pages of minh-mobile under the chat repo's owner. */
function siteUrl(settings: PhoneSettings): string {
	if (settings.siteUrl) return settings.siteUrl;
	let owner = "";
	try {
		owner = (JSON.parse(readFileSync(CONFIG_FILE, "utf8")) as { repo?: string }).repo?.split("/")[0] ?? "";
	} catch {
		// No setup yet; the box says so when the bridge is started.
	}
	return owner ? `https://${owner}.github.io/minh-mobile/` : "";
}

const QR_WIDGET = "phone-qr";

/** Shows a QR code of the phone app's address above the editor, dark squares on light whatever the theme. */
async function showQr(ctx: ExtensionContext, url: string): Promise<void> {
	if (!url) return;
	// Loaded here: only /phone needs the QR encoder.
	const { renderUnicodeCompact } = await import("uqr");
	const { Text } = await import("@earendil-works/pi-tui");
	ctx.ui.setWidget(QR_WIDGET, (_tui, theme) => {
		// Block characters draw in the text colour: dark text (light theme) needs the code inverted.
		const code = renderUnicodeCompact(url, { border: 2, invert: theme.appearance === "light" });
		return new Text(`${code}\nScan to open the phone app: ${url}\n(/phone again hides this)`, 1, 0);
	});
}

// Kept across /new and /resume, which load the extension again for the new session.
let bridge: Bridge | undefined;

/** Registers /phone and --phone. */
export function registerPhone(pi: ExtensionAPI): void {
	pi.registerFlag("phone", { description: "Run the phone bridge (chats from the phone app)", type: "boolean" });
	pi.on("session_start", async (_event, ctx) => {
		if (bridge) bridge.host = { pi, ctx };
		else if (pi.getFlag("phone") === true) bridge = startBridge({ pi, ctx });
	});
	pi.on("session_shutdown", async (event) => {
		if (event.reason === "quit" || event.reason === "reload") {
			bridge?.stop();
			bridge = undefined;
		} else if (bridge) {
			// The old context is no longer usable; session_start brings the new one.
			bridge.host = undefined;
		}
	});
	pi.registerCommand("phone", {
		description: "Phone app bridge and remote control from other PCs: start or stop, model, folder, QR code",
		handler: async (args, ctx) => {
			ctx.ui.setWidget(QR_WIDGET, undefined);
			const word = args.trim().toLowerCase();
			if (word === "off" || word === "on") {
				if (word === "off") {
					bridge?.stop();
					bridge = undefined;
					ctx.ui.notify("Phone bridge off.", "info");
				} else if (!bridge) {
					bridge = startBridge({ pi, ctx });
					if (bridge) await showQr(ctx, siteUrl(readSettings()));
				}
				return;
			}
			for (;;) {
				const settings = readSettings();
				const url = siteUrl(settings);
				const START = "Start the bridge";
				const STOP = "Stop the bridge";
				const model = `Model for new phone chats: ${settings.provider ? `${settings.provider}/${settings.model ?? ""}` : "this session's model"}`;
				const folder = `Folder for new phone chats: ${settings.cwd ?? "the one from the phone setup"}`;
				const qr = `Show the QR code (${url || "no address yet"})`;
				const address = "Change the phone app address";
				const mirroring = settings.mirrorTerminal !== false;
				const mirror = `Show terminal chats on the phone: ${mirroring ? "on" : "off"}`;
				const remote = remoteLabel();
				const picked = await ctx.ui.select(
					`Phone bridge: ${bridge ? `on, watching ${bridge.config.repo}` : "off"}`,
					[bridge ? STOP : START, mirror, model, folder, qr, address, remote],
				);
				if (picked === undefined) return;
				if (picked === remote) {
					await remoteMenu(pi, ctx);
					return;
				}
				if (picked === mirror) {
					saveSettings({ ...settings, mirrorTerminal: !mirroring });
					if (bridge) bridge.config.mirrorTerminal = !mirroring;
					continue;
				}
				if (picked === START) {
					bridge = startBridge({ pi, ctx });
					if (bridge) await showQr(ctx, url);
					return;
				}
				if (picked === STOP) {
					bridge?.stop();
					bridge = undefined;
					ctx.ui.notify("Phone bridge off.", "info");
					return;
				}
				if (picked === qr) {
					await showQr(ctx, url);
					return;
				}
				if (picked === model) {
					const CURRENT = "Use this session's model";
					const choices = ctx.modelRegistry.getAvailable().map((m) => `${m.provider}/${m.id}`);
					const choice = await ctx.ui.select("Model for new phone chats", [CURRENT, ...choices]);
					if (choice === CURRENT) saveSettings({ ...settings, provider: undefined, model: undefined });
					else if (choice) {
						const slash = choice.indexOf("/");
						saveSettings({ ...settings, provider: choice.slice(0, slash), model: choice.slice(slash + 1) });
					}
					continue;
				}
				if (picked === folder) {
					const value = await ctx.ui.input("Folder for new phone chats", settings.cwd ?? ctx.cwd);
					if (value !== undefined) saveSettings({ ...settings, cwd: value.trim() || undefined });
					continue;
				}
				if (picked === address) {
					const value = await ctx.ui.input("Phone app address", url);
					if (value !== undefined) saveSettings({ ...settings, siteUrl: value.trim() || undefined });
				}
			}
		},
	});
}

function startBridge(host: Host): Bridge | undefined {
	const { ctx } = host;
	let config: BridgeConfig;
	try {
		config = loadConfig();
	} catch (error) {
		ctx.ui.notify(`Phone bridge: ${error instanceof Error ? error.message : String(error)}`, "error");
		return undefined;
	}
	const started = new Bridge(config, host);
	void started.run();
	ctx.ui.notify(`Phone bridge on: watching ${config.repo}.`, "info");
	return started;
}

/** Reads the phone setup; the token is unsealed in memory only (Windows DPAPI, as clinemin sealed it). */
function loadConfig(): BridgeConfig {
	if (!existsSync(CONFIG_FILE))
		throw new Error(`no phone setup yet (${CONFIG_FILE}). Run /setupweb in clinemin once.`);
	const raw = JSON.parse(readFileSync(CONFIG_FILE, "utf8")) as Partial<BridgeConfig>;
	const settings = readSettings();
	if (!raw.repo || !raw.token || !raw.cwd || !raw.allowedUsers?.length)
		throw new Error(`${CONFIG_FILE} is incomplete.`);
	return {
		repo: raw.repo,
		token: unseal(raw.token),
		allowedUsers: raw.allowedUsers.map((user) => user.toLowerCase()),
		cwd: settings.cwd ?? raw.cwd,
		folders: raw.folders,
		provider: settings.provider ?? raw.provider,
		model: settings.provider ? settings.model : raw.model,
		pollSeconds: Math.max(3, raw.pollSeconds ?? 5),
		mirrorTerminal: settings.mirrorTerminal ?? raw.mirrorTerminal !== false,
	};
}

class Bridge {
	readonly config: BridgeConfig;
	host: Host | undefined;
	private mirroredAt = 0;
	/** Texts the phone put into this window, so the copier does not post them back. */
	private readonly injected: { sessionFile: string; text: string }[] = [];
	private state: BridgeState;
	private stopped = false;
	private readonly workers = new Map<number, { worker: RpcWorker; key: string }>();
	private readonly queues = new Map<number, Promise<void>>();
	private readonly running = new Map<number, AbortController>();
	private optionsPublishedAt = 0;

	constructor(config: BridgeConfig, host: Host) {
		this.config = config;
		this.host = host;
		this.state = readState();
	}

	stop(): void {
		this.stopped = true;
		for (const controller of this.running.values()) controller.abort();
		for (const { worker } of this.workers.values()) worker.child.kill();
		this.workers.clear();
	}

	async run(): Promise<void> {
		while (!this.stopped) {
			try {
				// No host for a moment while the window switches sessions.
				if (this.host) {
					if (Date.now() - this.optionsPublishedAt > OPTIONS_REFRESH_MS) await this.publishOptions();
					await this.tick();
					if (this.config.mirrorTerminal && Date.now() - this.mirroredAt >= MIRROR_EVERY_MS) {
						this.mirroredAt = Date.now();
						await this.syncMirrors();
					}
				}
			} catch (error) {
				this.host?.ctx.ui.setStatus("phone", `phone: ${error instanceof Error ? error.message : String(error)}`);
				await sleep(15_000);
			}
			await sleep(this.config.pollSeconds * 1000);
		}
		this.host?.ctx.ui.setStatus("phone", undefined);
	}

	/** Last answer of each GET: asked again with its ETag, an unchanged one costs nothing of GitHub's rate limit. */
	private readonly cache = new Map<string, { etag: string; data: unknown }>();

	private async gh<T>(method: string, route: string, body?: unknown): Promise<T> {
		const cached = method === "GET" ? this.cache.get(route) : undefined;
		const res = await fetch(`${API}${route}`, {
			method,
			headers: {
				Authorization: `Bearer ${this.config.token}`,
				Accept: "application/vnd.github+json",
				"User-Agent": "pipi-phone",
				...(body ? { "Content-Type": "application/json" } : {}),
				...(cached ? { "If-None-Match": cached.etag } : {}),
			},
			body: body ? JSON.stringify(body) : undefined,
			signal: AbortSignal.timeout(30_000),
		});
		if (cached && res.status === 304) return cached.data as T;
		if (!res.ok) throw new Error(`GitHub ${method} ${route.split("?")[0]}: ${res.status}`);
		const data = (res.status === 204 ? undefined : await res.json()) as T;
		const etag = method === "GET" ? res.headers.get("etag") : null;
		if (etag) {
			// Only the routes in use now: the comments route changes with its `since`.
			if (this.cache.size > 20) this.cache.clear();
			this.cache.set(route, { etag, data });
		}
		return data;
	}

	/** Publishes .minh/options.json: the providers, models and folders the phone can pick (never keys). */
	private async publishOptions(): Promise<void> {
		const ctx = this.host?.ctx;
		if (!ctx) return;
		this.optionsPublishedAt = Date.now();
		const byProvider = new Map<string, { id: string; name: string }[]>();
		for (const model of ctx.modelRegistry.getAvailable()) {
			const list = byProvider.get(model.provider) ?? [];
			list.push({ id: model.id, name: model.name || model.id });
			byProvider.set(model.provider, list);
		}
		const current = ctx.model;
		const catalog = {
			defaults: {
				provider: this.config.provider ?? current?.provider,
				model: this.config.model ?? current?.id,
				mode: "act",
				autoApprove: true,
				cwd: this.config.cwd,
			},
			folders: [this.config.cwd, ...(this.config.folders ?? [])],
			providers: [...byProvider.entries()].map(([id, models]) => ({
				id,
				name: id,
				model: models[0]?.id,
				models: models.slice(0, 300),
			})),
		};
		const route = `/repos/${this.config.repo}/contents/.minh/options.json`;
		const existing = await this.gh<{ sha?: string }>("GET", route).catch(() => undefined);
		await this.gh("PUT", route, {
			message: "pipi: models the phone can pick",
			content: Buffer.from(`${JSON.stringify(catalog, null, 1)}\n`).toString("base64"),
			...(existing?.sha ? { sha: existing.sha } : {}),
		}).catch(() => undefined);
	}

	private async tick(): Promise<void> {
		const issues = await this.gh<Issue[]>(
			"GET",
			`/repos/${this.config.repo}/issues?state=all&sort=updated&direction=desc&per_page=50`,
		);
		for (const issue of [...issues].reverse()) this.onIssue(issue);
		const comments = await this.gh<Comment[]>(
			"GET",
			`/repos/${this.config.repo}/issues/comments?since=${encodeURIComponent(this.state.commentsSince)}&sort=updated&direction=asc&per_page=100`,
		);
		for (const comment of comments) this.onComment(comment);
		// A minute back, so a comment GitHub indexes late is still seen next time (ids skip repeats).
		const next = new Date(Date.now() - 60_000).toISOString();
		// Moved only after news, so that a quiet chat repo is asked the same question and answers "unchanged".
		if (comments.length > 0 && next > this.state.commentsSince) this.state.commentsSince = next;
		writeState(this.state);
	}

	private allowed(login: string): boolean {
		return this.config.allowedUsers.includes(login.toLowerCase());
	}

	private onIssue(issue: Issue): void {
		if (issue.pull_request || !this.allowed(issue.user.login)) return;
		this.state.chats[issue.number] ??= {};
		const chat = this.state.chats[issue.number];
		if (issue.state === "closed") {
			if (!chat.closed) {
				chat.closed = true;
				this.running.get(issue.number)?.abort();
				this.workers.get(issue.number)?.worker.child.kill();
				this.workers.delete(issue.number);
			}
			return;
		}
		chat.closed = false;
		if (this.state.openedIssues.includes(issue.number) || issue.created_at < this.state.startedAt) return;
		this.state.openedIssues.push(issue.number);
		const options = readOptions(issue.body ?? "");
		if (options) chat.options = options;
		this.enqueue(issue.number, (issue.body ?? "").replace(OPTIONS, "").trim() || issue.title);
	}

	private onComment(comment: Comment): void {
		if (comment.id <= this.state.lastCommentId || comment.created_at < this.state.startedAt) return;
		this.state.lastCommentId = comment.id;
		if (MARKER.test(comment.body) || !this.allowed(comment.user.login)) return;
		const issue = Number(/\/issues\/(\d+)$/.exec(comment.issue_url)?.[1]);
		if (!issue) return;
		const options = readOptions(comment.body);
		if (options) {
			this.state.chats[issue] ??= {};
			const chat = this.state.chats[issue];
			chat.options = { ...chat.options, ...options };
			return;
		}
		if (/^\/stop$/i.test(comment.body.trim())) {
			this.running.get(issue)?.abort();
			if (this.isOpenHere(issue)) this.host?.ctx.abort();
			return;
		}
		// A chat open in this window is answered by this window, and the copier posts the reply.
		if (this.isOpenHere(issue)) this.sendHere(issue, comment.body);
		else this.enqueue(issue, comment.body);
	}

	private isOpenHere(issue: number): boolean {
		const file = this.state.chats[issue]?.sessionFile;
		const open = this.host?.ctx.sessionManager.getSessionFile();
		return !!file && !!open && path.resolve(open) === path.resolve(file);
	}

	private sendHere(issue: number, text: string): void {
		const sessionFile = this.state.chats[issue]?.sessionFile;
		if (!this.host || !sessionFile) return;
		this.injected.push({ sessionFile: path.resolve(sessionFile), text: text.trim() });
		this.host.pi.sendUserMessage(text, { deliverAs: "followUp" });
	}

	/** Copies new messages of terminal chats into their issues, creating the issue for a new chat. */
	private async syncMirrors(now = Date.now()): Promise<void> {
		this.state.mirrors ??= {};
		const mirrors = this.state.mirrors;
		const open = this.host?.ctx.sessionManager.getSessionFile();
		const openFile = open ? path.resolve(open) : undefined;
		const busy = this.host ? !this.host.ctx.isIdle() : true;
		const files = listSessionFiles(getSessionsDir(), now - MIRROR_DAYS * 86_400_000, openFile ? [openFile] : []);
		const known = new Map(Object.values(mirrors).map((mirror) => [path.resolve(mirror.file), mirror]));
		const fresh = [...files].filter(([file]) => !known.has(file)).sort((a, b) => b[1] - a[1]);
		const wanted = [...[...files].filter(([file]) => known.has(file)), ...fresh.slice(0, MIRROR_BACKFILL_CHATS)];
		let budget = MIRROR_WRITES;
		for (const [file, updatedMs] of wanted) {
			if (budget <= 0 || this.stopped) break;
			const still = file === openFile ? !busy : now - updatedMs >= MIRROR_QUIET_MS;
			let mirror = known.get(file);
			let entries: MirrorEntry[];
			if (!mirror) {
				const chat = describeChat(file, updatedMs);
				if (!chat) continue;
				const all = readTranscript(file) ?? [];
				const ready = still ? all : settled(all);
				const first = ready[0];
				if (first?.role !== "user") continue;
				mirror = await this.createMirror(chat, first);
				mirrors[chat.id] = mirror;
				writeState(this.state);
				budget--;
				entries = ready.slice(1);
				if (entries.length > MIRROR_BACKFILL_ENTRIES) {
					entries = entries.slice(-MIRROR_BACKFILL_ENTRIES);
					await this.comment(mirror.issue, { kind: "notice" }, "_Earlier messages are in the terminal chat._");
					budget--;
				}
			} else {
				// A turn the phone is running in this chat is already written to its issue.
				if (this.running.has(mirror.issue)) continue;
				const after = readTranscript(file, mirror.lastId);
				// Archived on the phone, or the copied entry is gone: catch up without writing.
				if (!after || this.state.chats[mirror.issue]?.closed) {
					mirror.lastId = lastEntryId(file) ?? mirror.lastId;
					continue;
				}
				entries = still ? after : settled(after);
			}
			for (const entry of entries) {
				if (budget <= 0 || this.stopped) break;
				const sent =
					entry.role === "user"
						? this.injected.findIndex((item) => item.sessionFile === file && item.text === entry.text)
						: -1;
				if (sent >= 0) this.injected.splice(sent, 1);
				else {
					const marker = entry.role === "user" ? { kind: "user" } : { kind: "reply", state: "done" };
					await this.comment(mirror.issue, marker, clip(entry.text));
					budget--;
				}
				mirror.lastId = entry.lastId;
				writeState(this.state);
			}
		}
		writeState(this.state);
	}

	private async createMirror(chat: LocalChat, first: MirrorEntry) {
		const options = {
			...(chat.provider ? { provider: chat.provider, model: chat.model } : {}),
			...(chat.cwd ? { cwd: chat.cwd } : {}),
		};
		const title = (chat.name ?? first.text).replace(/\s+/g, " ").trim().slice(0, 80);
		const issue = await this.gh<{ number: number }>("POST", `/repos/${this.config.repo}/issues`, {
			title,
			body: `<!-- minh-options ${JSON.stringify(options)} -->\n${clip(first.text)}`,
		});
		// Known before the next round, so the issue's text is not run as a new phone chat.
		this.state.openedIssues.push(issue.number);
		this.state.chats[issue.number] = { options, sessionFile: chat.file };
		return { issue: issue.number, file: chat.file, lastId: first.lastId };
	}

	private async comment(issue: number, marker: Record<string, unknown>, text: string): Promise<void> {
		await this.gh("POST", `/repos/${this.config.repo}/issues/${issue}/comments`, {
			body: withMarker(marker, text),
		});
	}

	/** Turns in one chat run one after another; chats run side by side. */
	private enqueue(issue: number, text: string): void {
		const previous = this.queues.get(issue) ?? Promise.resolve();
		this.queues.set(
			issue,
			previous.then(() => this.runTurn(issue, text)).catch(() => undefined),
		);
	}

	private async runTurn(issue: number, text: string): Promise<void> {
		const options = this.state.chats[issue]?.options ?? {};
		const sessionFile = this.state.chats[issue]?.sessionFile;
		// The phone's pick, else the /phone box's, else this session's own model.
		const provider = options.provider ?? this.config.provider ?? this.host?.ctx.model?.provider;
		const model = options.provider ? options.model : (this.config.model ?? this.host?.ctx.model?.id);
		const cwd = path.resolve(this.config.cwd, options.cwd ?? ".");
		if (options.createFolder) mkdirSync(cwd, { recursive: true });
		const key = `${provider}|${model}|${cwd}`;
		let entry = this.workers.get(issue);
		if (entry && entry.key !== key) {
			// Different settings: a new worker, resumed from the chat's session so it keeps the conversation.
			entry.worker.child.kill();
			entry = undefined;
		}
		if (!entry) {
			entry = {
				key,
				worker: startRpcWorker({
					provider,
					model,
					cwd,
					sessionDir: path.join(os.homedir(), ".pipi", "phone-sessions", String(issue)),
					sessionFile,
				}),
			};
			this.workers.set(issue, entry);
		}
		const comment = await this.gh<{ id: number }>("POST", `/repos/${this.config.repo}/issues/${issue}/comments`, {
			body: withMarker({ kind: "reply", state: "working" }, "_Working…_"),
		});
		const controller = new AbortController();
		this.running.set(issue, controller);
		let state: "done" | "error" | "stopped" = "done";
		let reply: string;
		try {
			reply = (await askWorker(entry.worker, text, controller.signal)).all;
		} catch (error) {
			state = controller.signal.aborted ? "stopped" : "error";
			reply = controller.signal.aborted
				? "_Stopped._"
				: `**Error:** ${error instanceof Error ? error.message : String(error)}`;
		} finally {
			if (sessionFile) {
				// The terminal may add to this chat next, so the next phone turn reads the file afresh.
				entry.worker.child.kill();
				this.workers.delete(issue);
				const mirror = Object.values(this.state.mirrors ?? {}).find((item) => item.issue === issue);
				if (mirror) mirror.lastId = lastEntryId(sessionFile) ?? mirror.lastId;
				writeState(this.state);
			}
			this.running.delete(issue);
		}
		await this.writeReply(issue, comment.id, reply || "_(no reply)_", state);
	}

	/** Puts the reply in the working comment, continuing in new comments past GitHub's size limit. */
	private async writeReply(issue: number, commentId: number, text: string, state: string): Promise<void> {
		const parts: string[] = [];
		for (let rest = text; rest.length > 0; ) {
			let cut = rest.length <= MAX_COMMENT_CHARS ? rest.length : rest.lastIndexOf("\n", MAX_COMMENT_CHARS);
			if (cut <= 0) cut = MAX_COMMENT_CHARS;
			parts.push(rest.slice(0, cut));
			rest = rest.slice(cut);
		}
		for (let i = 0; i < parts.length; i++) {
			const marker = { kind: "reply", state, ...(i > 0 ? { part: i + 1 } : {}) };
			const body = withMarker(marker, parts[i] ?? "");
			if (i === 0) await this.gh("PATCH", `/repos/${this.config.repo}/issues/comments/${commentId}`, { body });
			else await this.gh("POST", `/repos/${this.config.repo}/issues/${issue}/comments`, { body });
		}
	}
}

function clip(text: string): string {
	return text.length > MAX_COMMENT_CHARS
		? `${text.slice(0, MAX_COMMENT_CHARS)}\n\n_…cut; the rest is in the terminal chat._`
		: text;
}

function withMarker(marker: Record<string, unknown>, text: string): string {
	return `<!-- minh ${JSON.stringify(marker)} -->\n${text}`;
}

function readOptions(body: string): ChatOptions | undefined {
	const match = OPTIONS.exec(body);
	if (!match?.[1]) return undefined;
	try {
		const raw = JSON.parse(match[1]) as Record<string, unknown>;
		const text = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : undefined);
		return {
			provider: text(raw.provider),
			model: text(raw.model),
			cwd: text(raw.cwd),
			createFolder: raw.createFolder === true,
		};
	} catch {
		return undefined;
	}
}

function readState(): BridgeState {
	try {
		return JSON.parse(readFileSync(STATE_FILE, "utf8")) as BridgeState;
	} catch {
		// First start: only issues and comments from now on count, so old chats are not answered again.
		const now = new Date().toISOString();
		return { startedAt: now, lastCommentId: 0, commentsSince: now, openedIssues: [], chats: {} };
	}
}

function writeState(state: BridgeState): void {
	mkdirSync(path.dirname(STATE_FILE), { recursive: true });
	writeFileSync(STATE_FILE, `${JSON.stringify(state, null, "\t")}\n`, "utf8");
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}
