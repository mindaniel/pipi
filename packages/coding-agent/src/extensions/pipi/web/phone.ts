// The phone bridge: chat with pipi from the phone app through a private GitHub repo (clinemin's /setupweb).
//
// Same protocol as clinemin's bridge, so the existing phone app keeps working: an issue is a chat, its body
// the first message; a comment from an allowed user is a message; the bridge's own comments start with a
// hidden `<!-- minh {...} -->` marker; an `<!-- minh-options {...} -->` line picks provider, model and folder;
// `/stop` stops the running turn. Each chat runs in its own pipi RPC worker. The settings and the sealed
// token come from clinemin's ~/.minh-mobile/config.json; pipi keeps its own progress in ~/.pipi/phone.json.
//
// Run it with `/phone on` in a pipi window, or `pipi --phone` to keep a bridge running.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "../../../core/extensions/types.ts";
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

interface BridgeConfig {
	repo: string;
	token: string;
	allowedUsers: string[];
	cwd: string;
	folders?: string[];
	provider?: string;
	model?: string;
	pollSeconds: number;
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
	chats: Record<string, { options?: ChatOptions; closed?: boolean }>;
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

/** Registers /phone and --phone. */
export function registerPhone(pi: ExtensionAPI): void {
	let bridge: Bridge | undefined;
	pi.registerFlag("phone", { description: "Run the phone bridge (chats from the phone app)", type: "boolean" });
	pi.on("session_start", async (_event, ctx) => {
		if (pi.getFlag("phone") === true && !bridge) bridge = startBridge(ctx);
	});
	pi.on("session_shutdown", async () => {
		bridge?.stop();
		bridge = undefined;
	});
	pi.registerCommand("phone", {
		description: "Phone app bridge: start or stop it, pick its model and folder, show the QR code",
		handler: async (args, ctx) => {
			ctx.ui.setWidget(QR_WIDGET, undefined);
			const word = args.trim().toLowerCase();
			if (word === "off" || word === "on") {
				if (word === "off") {
					bridge?.stop();
					bridge = undefined;
					ctx.ui.notify("Phone bridge off.", "info");
				} else if (!bridge) {
					bridge = startBridge(ctx);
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
				const picked = await ctx.ui.select(
					`Phone bridge: ${bridge ? `on, watching ${bridge.config.repo}` : "off"}`,
					[bridge ? STOP : START, model, folder, qr, address],
				);
				if (picked === undefined) return;
				if (picked === START) {
					bridge = startBridge(ctx);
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

function startBridge(ctx: ExtensionContext): Bridge | undefined {
	let config: BridgeConfig;
	try {
		config = loadConfig();
	} catch (error) {
		ctx.ui.notify(`Phone bridge: ${error instanceof Error ? error.message : String(error)}`, "error");
		return undefined;
	}
	const bridge = new Bridge(config, ctx);
	void bridge.run();
	ctx.ui.notify(`Phone bridge on: watching ${config.repo}.`, "info");
	return bridge;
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
	};
}

class Bridge {
	readonly config: BridgeConfig;
	private readonly ctx: ExtensionContext;
	private state: BridgeState;
	private stopped = false;
	private readonly workers = new Map<number, { worker: RpcWorker; key: string }>();
	private readonly queues = new Map<number, Promise<void>>();
	private readonly running = new Map<number, AbortController>();
	private optionsPublishedAt = 0;

	constructor(config: BridgeConfig, ctx: ExtensionContext) {
		this.config = config;
		this.ctx = ctx;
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
				if (Date.now() - this.optionsPublishedAt > OPTIONS_REFRESH_MS) await this.publishOptions();
				await this.tick();
			} catch (error) {
				this.ctx.ui.setStatus("phone", `phone: ${error instanceof Error ? error.message : String(error)}`);
				await sleep(15_000);
			}
			await sleep(this.config.pollSeconds * 1000);
		}
		this.ctx.ui.setStatus("phone", undefined);
	}

	private async gh<T>(method: string, route: string, body?: unknown): Promise<T> {
		const res = await fetch(`${API}${route}`, {
			method,
			headers: {
				Authorization: `Bearer ${this.config.token}`,
				Accept: "application/vnd.github+json",
				"User-Agent": "pipi-phone",
				...(body ? { "Content-Type": "application/json" } : {}),
			},
			body: body ? JSON.stringify(body) : undefined,
			signal: AbortSignal.timeout(30_000),
		});
		if (!res.ok) throw new Error(`GitHub ${method} ${route.split("?")[0]}: ${res.status}`);
		return (res.status === 204 ? undefined : await res.json()) as T;
	}

	/** Publishes .minh/options.json: the providers, models and folders the phone can pick (never keys). */
	private async publishOptions(): Promise<void> {
		this.optionsPublishedAt = Date.now();
		const byProvider = new Map<string, { id: string; name: string }[]>();
		for (const model of this.ctx.modelRegistry.getAvailable()) {
			const list = byProvider.get(model.provider) ?? [];
			list.push({ id: model.id, name: model.name || model.id });
			byProvider.set(model.provider, list);
		}
		const current = this.ctx.model;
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
		if (next > this.state.commentsSince) this.state.commentsSince = next;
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
			return;
		}
		this.enqueue(issue, comment.body);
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
		// The phone's pick, else the /phone box's, else this session's own model.
		const provider = options.provider ?? this.config.provider ?? this.ctx.model?.provider;
		const model = options.provider ? options.model : (this.config.model ?? this.ctx.model?.id);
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
