// Keeps a local llama.cpp router server running for pi's llama.cpp provider, and keeps llama.cpp up to date.
//
// pi's llama extension talks to a router server on 127.0.0.1:9931 but does not install or start one. This
// starts `llama-server --models-dir <dir>` there in the background when a session starts (only when the binary
// is already installed, so a plain start never downloads anything), installs llama.cpp on `/llamaserver
// install`, and checks for a newer llama.cpp build at most once a day. A newer build is downloaded in the
// background into `bin.next` and swapped in the next time the server is started.

import { spawn, spawnSync } from "node:child_process";
import { createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import type { ExtensionAPI, ExtensionContext } from "../../core/extensions/types.ts";
import {
	addModels,
	findModels,
	listModels,
	PRESET_FILE,
	parseContext,
	removeModel,
	setContext,
} from "./llama-models.ts";

const PORT = 9931;
const SERVER_URL = `http://127.0.0.1:${PORT}`;
const RELEASES_API = "https://api.github.com/repos/ggml-org/llama.cpp/releases?per_page=20";
const UPDATE_CHECK_MS = 24 * 60 * 60_000;
const STATE_FILE = path.join(os.homedir(), ".pipi", "llamacpp.json");

/** Settings and update bookkeeping, in ~/.pipi/llamacpp.json (editable by hand). */
interface LlamaState {
	/** Folder holding bin/ and models/. Default: clinemin's ~/.cline/llamacpp when present, else ~/.pipi/llamacpp. */
	installDir?: string;
	/** Folder of .gguf models the router serves. Default: <installDir>/models. */
	modelsDir?: string;
	/** Start the router when a session starts. Default true. */
	autoStart?: boolean;
	/** Check for newer llama.cpp builds once a day. Default true. */
	autoUpdate?: boolean;
	/** Extra llama-server arguments, e.g. "--ctx-size 32768". */
	extraArgs?: string;
	lastUpdateCheck?: number;
}

function readState(): LlamaState {
	try {
		return JSON.parse(readFileSync(STATE_FILE, "utf8")) as LlamaState;
	} catch {
		return {};
	}
}

function writeState(state: LlamaState): void {
	mkdirSync(path.dirname(STATE_FILE), { recursive: true });
	writeFileSync(STATE_FILE, `${JSON.stringify(state, null, "\t")}\n`, "utf8");
}

function installDir(state: LlamaState): string {
	if (state.installDir) return state.installDir;
	const clinemin = path.join(os.homedir(), ".cline", "llamacpp");
	return existsSync(path.join(clinemin, "bin")) ? clinemin : path.join(os.homedir(), ".pipi", "llamacpp");
}

const EXE = process.platform === "win32" ? "llama-server.exe" : "llama-server";

function binaryPath(state: LlamaState): string {
	return path.join(installDir(state), "bin", EXE);
}

/** Registers the router autostart, the daily update check and /llamaserver. */
export function registerLlamaServer(pi: ExtensionAPI): void {
	// pi's llama.cpp provider finds its server through LLAMA_BASE_URL (or /login llama.cpp). Point it at the
	// server pipi manages, unless the user set one.
	if (existsSync(binaryPath(readState()))) process.env.LLAMA_BASE_URL ??= SERVER_URL;
	pi.on("session_start", async (_event, ctx) => {
		const state = readState();
		if (state.autoStart === false || !existsSync(binaryPath(state))) return;
		// Not awaited: starting the server and checking for updates must not delay the session.
		void ensureRunning(state, ctx).then(() => maybeUpdate(state, ctx, false));
	});

	pi.registerCommand("llamaserver", {
		description:
			"Local llama.cpp server: status, add [path], remove, context [size], start, stop, install, update, autostart on|off",
		handler: async (args, ctx) => {
			const state = readState();
			const [word = "status", value] = args.trim().split(/\s+/);
			switch (word) {
				case "add": {
					// The rest of the line, not a word of it: Windows paths often have spaces.
					const rest = args.trim().slice(word.length).trim();
					await addFromPath(state, ctx, rest);
					return;
				}
				case "context": {
					if (ctx.model?.provider !== "llama.cpp") {
						ctx.ui.notify("Pick a llama.cpp model with /model first.", "info");
						return;
					}
					await chooseContext(pi, ctx, ctx.model, value);
					return;
				}
				case "remove": {
					const names = listModels().map((m) => m.name);
					const name = value ?? (names.length ? await ctx.ui.select("Remove which model?", names) : undefined);
					if (!name) {
						if (!names.length) ctx.ui.notify("No models added yet. Use /llamaserver add.", "info");
						return;
					}
					if (!removeModel(name)) {
						ctx.ui.notify(`No model called ${name}.`, "error");
						return;
					}
					if (await isUp()) await reloadModels(ctx);
					ctx.ui.notify(`Removed ${name} from the list. Its files are still on disk.`, "info");
					return;
				}
				case "start":
					ctx.ui.notify(
						(await ensureRunning(state, ctx)) ? `llama.cpp running at ${SERVER_URL}` : "Not started.",
						"info",
					);
					return;
				case "stop":
					stopServer();
					ctx.ui.notify("Stopped the llama.cpp server.", "info");
					return;
				case "install":
				case "update":
					await maybeUpdate(state, ctx, true);
					return;
				case "autostart":
					writeState({ ...state, autoStart: value !== "off" });
					ctx.ui.notify(`llama.cpp autostart ${value === "off" ? "off" : "on"}.`, "info");
					return;
				default:
					ctx.ui.notify(await status(state), "info");
			}
		},
	});
}

/** `/llamaserver add`: lists the model(s) at a path in models.ini and has the running server pick them up. */
async function addFromPath(state: LlamaState, ctx: ExtensionContext, given: string): Promise<void> {
	const typed = given || (await ctx.ui.input("Path to a .gguf file, or a folder of models", "D:\\models"));
	// Explorer's "Copy as path" wraps the path in quotes.
	const target = typed?.trim().replace(/^["']|["']$/g, "");
	if (!target) return;
	if (!existsSync(target)) {
		ctx.ui.notify(`Nothing at ${target}`, "error");
		return;
	}
	const added = addModels(findModels(target));
	if (!added.length) {
		ctx.ui.notify(`No new .gguf models at ${target}`, "info");
		return;
	}
	const names = added.map((m) => m.name).join(", ");
	if (!existsSync(binaryPath(state))) {
		ctx.ui.notify(`Added ${names}. Run /llamaserver install, then /llamaserver start.`, "info");
		return;
	}
	if (await isUp()) {
		await reloadModels(ctx);
		// A server started before there was a list does not read it: restart that one.
		if (!(await serves(added[0].name))) {
			stopServer();
			for (let i = 0; i < 20 && (await isUp()); i++) await new Promise((resolve) => setTimeout(resolve, 500));
		}
	}
	await ensureRunning(state, ctx);
	ctx.ui.notify(
		(await serves(added[0].name))
			? `Added ${names}. Pick it with /model.`
			: `Added ${names}, but the running server does not list it. Close other pipi windows, then /llamaserver stop and start.`,
		"info",
	);
}

const CONTEXT_SIZES = [...[16, 32, 64, 128, 256, 400, 700].map((k) => `${k}k`), "1m"];

/** Asks for (or takes) a context size, writes it to models.ini and makes the server and pipi use it. */
async function chooseContext(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	model: NonNullable<ExtensionContext["model"]>,
	given?: string,
): Promise<void> {
	// Only models in models.ini can be given their own size.
	if (!listModels().some((m) => m.name === model.id)) {
		if (given !== undefined) ctx.ui.notify(`${model.id} was not added with /llamaserver add.`, "info");
		return;
	}
	const current = `${Math.round(model.contextWindow / 1024)}k`;
	const keep = `Keep ${current}`;
	const other = "Other...";
	let typed =
		given ??
		(await ctx.ui.select(`Context for ${model.id}`, [keep, ...CONTEXT_SIZES.filter((s) => s !== current), other]));
	if (typed === other) typed = await ctx.ui.input("Context size in tokens", "96k");
	if (typed === undefined || typed === keep) return;
	const size = parseContext(typed);
	if (!size) {
		ctx.ui.notify(`${typed} is not a context size. Try 64k or 65536.`, "error");
		return;
	}
	if (size === model.contextWindow) return;
	setContext(model.id, size);
	if (await isUp()) {
		// A loaded model keeps its old size until it is loaded again.
		await fetch(`${SERVER_URL}/models/unload`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ model: model.id }),
			signal: AbortSignal.timeout(30_000),
		}).catch(() => undefined);
		await reloadModels(ctx);
	}
	const updated = ctx.modelRegistry.find(model.provider, model.id);
	await pi.setModel({ ...(updated ?? model), contextWindow: size, maxTokens: size });
	ctx.ui.notify(`${model.id}: context ${Math.round(size / 1024)}k, used from the next message.`, "info");
}

async function reloadModels(ctx: ExtensionContext): Promise<void> {
	await fetch(`${SERVER_URL}/models?reload=1`, { signal: AbortSignal.timeout(10_000) }).catch(() => undefined);
	await refreshLlamaModels(ctx);
}

async function serves(name: string): Promise<boolean> {
	try {
		const res = await fetch(`${SERVER_URL}/models`, { signal: AbortSignal.timeout(5_000) });
		const body = (await res.json()) as { data?: { id: string }[] };
		return body.data?.some((m) => m.id === name) ?? false;
	} catch {
		return false;
	}
}

async function isUp(): Promise<boolean> {
	try {
		const res = await fetch(`${SERVER_URL}/health`, { signal: AbortSignal.timeout(800) });
		return res.ok;
	} catch {
		return false;
	}
}

async function status(state: LlamaState): Promise<string> {
	const bin = binaryPath(state);
	return [
		`server: ${(await isUp()) ? `running at ${SERVER_URL}` : "not running"}`,
		`llama.cpp: ${existsSync(bin) ? `build ${installedBuild(bin) ?? "?"} in ${path.dirname(bin)}` : "not installed (/llamaserver install)"}`,
		`models: ${listModels().length} added by path (/llamaserver add), plus ${modelsDir(state)}`,
		`autostart: ${state.autoStart === false ? "off" : "on"}, daily update check: ${state.autoUpdate === false ? "off" : "on"}`,
	].join("\n");
}

function modelsDir(state: LlamaState): string {
	return state.modelsDir ?? path.join(installDir(state), "models");
}

/** The llama.cpp build number (bNNNN) of an installed llama-server, from `--version`. */
function installedBuild(bin: string): number | undefined {
	const out = spawnSync(bin, ["--version"], { encoding: "utf8", timeout: 15_000 });
	const match = /version:\s*(\d+)/.exec(`${out.stdout ?? ""}${out.stderr ?? ""}`);
	return match ? Number(match[1]) : undefined;
}

/** Starts the router when it is not up; swaps in a downloaded update first. Returns whether it is up. */
async function ensureRunning(state: LlamaState, ctx: ExtensionContext): Promise<boolean> {
	if (await isUp()) {
		await refreshLlamaModels(ctx);
		return true;
	}
	const dir = installDir(state);
	const next = path.join(dir, "bin.next");
	if (existsSync(next)) {
		// Nothing holds bin/ open while the server is down, so the swap is safe now.
		const old = path.join(dir, "bin.old");
		rmSync(old, { recursive: true, force: true });
		if (existsSync(path.join(dir, "bin"))) renameSync(path.join(dir, "bin"), old);
		renameSync(next, path.join(dir, "bin"));
		rmSync(old, { recursive: true, force: true });
	}
	const bin = binaryPath(state);
	if (!existsSync(bin)) return false;
	mkdirSync(modelsDir(state), { recursive: true });
	const args = [
		"--host",
		"127.0.0.1",
		"--port",
		String(PORT),
		"--models-dir",
		modelsDir(state),
		// The list /llamaserver add writes, unless extraArgs names its own.
		...(existsSync(PRESET_FILE) && !state.extraArgs?.includes("--models-preset")
			? ["--models-preset", PRESET_FILE]
			: []),
		...(state.extraArgs?.split(/\s+/).filter(Boolean) ?? []),
	];
	const child = spawn(bin, args, { detached: true, stdio: "ignore", windowsHide: true });
	child.unref();
	writeFileSync(path.join(dir, "server-pid-9931.txt"), String(child.pid ?? ""), "utf8");
	for (let i = 0; i < 60; i++) {
		await new Promise((resolve) => setTimeout(resolve, 500));
		if (await isUp()) {
			await refreshLlamaModels(ctx);
			return true;
		}
	}
	return false;
}

/** Has pi's llama.cpp provider list the server's models now; startup does not contact local servers. */
async function refreshLlamaModels(ctx: ExtensionContext): Promise<void> {
	await ctx.modelRegistry.refresh({ providers: ["llama.cpp"], allowNetwork: true }).catch(() => undefined);
}

function stopServer(): void {
	const pidFile = path.join(installDir(readState()), "server-pid-9931.txt");
	const pid = Number(existsSync(pidFile) ? readFileSync(pidFile, "utf8") : "");
	if (!pid) return;
	try {
		// The router runs each loaded model as a child, which Windows leaves running (and holding its memory)
		// when only the parent is killed: /T takes the whole tree.
		if (process.platform === "win32") spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true });
		else process.kill(pid);
	} catch {
		// Already gone.
	}
	rmSync(pidFile, { force: true });
}

function assetSuffix(): string {
	if (process.platform === "win32") return process.arch === "arm64" ? "bin-win-cpu-arm64.zip" : "bin-win-cpu-x64.zip";
	if (process.platform === "darwin") return process.arch === "arm64" ? "bin-macos-arm64.zip" : "bin-macos-x64.zip";
	return "bin-ubuntu-x64.zip";
}

/**
 * Installs llama.cpp when missing, or downloads a newer build into bin.next. `force` skips the once-a-day limit
 * (an explicit /llamaserver install or update).
 */
async function maybeUpdate(state: LlamaState, ctx: ExtensionContext, force: boolean): Promise<void> {
	if (!force && (state.autoUpdate === false || Date.now() - (state.lastUpdateCheck ?? 0) < UPDATE_CHECK_MS)) return;
	writeState({ ...readState(), lastUpdateCheck: Date.now() });
	try {
		// Not `releases/latest`: llama.cpp publishes its bNNNN builds as prereleases.
		const res = await fetch(RELEASES_API, { headers: { "User-Agent": "pipi" }, signal: AbortSignal.timeout(20_000) });
		if (!res.ok) throw new Error(`GitHub API error ${res.status}`);
		const releases = (await res.json()) as {
			tag_name: string;
			draft: boolean;
			assets: { name: string; browser_download_url: string }[];
		}[];
		const suffix = assetSuffix();
		const release = releases.find((r) => !r.draft && r.assets.some((a) => a.name.endsWith(suffix)));
		const asset = release?.assets.find((a) => a.name.endsWith(suffix));
		if (!release || !asset) throw new Error(`no llama.cpp build found for ${suffix}`);
		const latest = Number(release.tag_name.replace(/^b/, ""));
		const bin = binaryPath(state);
		const installed = existsSync(bin) ? installedBuild(bin) : undefined;
		if (installed !== undefined && installed >= latest) {
			if (force) ctx.ui.notify(`llama.cpp build ${installed} is the newest.`, "info");
			return;
		}
		const dir = installDir(state);
		const target = installed === undefined ? path.join(dir, "bin") : path.join(dir, "bin.next");
		ctx.ui.notify(`Downloading llama.cpp ${release.tag_name}...`, "info");
		mkdirSync(dir, { recursive: true });
		const zip = path.join(dir, asset.name);
		const download = await fetch(asset.browser_download_url, { redirect: "follow" });
		if (!download.ok || !download.body) throw new Error(`download failed (${download.status})`);
		await pipeline(download.body as unknown as NodeJS.ReadableStream, createWriteStream(zip));
		rmSync(target, { recursive: true, force: true });
		mkdirSync(target, { recursive: true });
		// tar ships with Windows 10+ and reads zip files, so no unzip dependency is needed.
		const untar = spawnSync("tar", ["-xf", zip, "-C", target], { encoding: "utf8" });
		rmSync(zip, { force: true });
		if (untar.status !== 0) throw new Error(`could not extract ${asset.name}: ${untar.stderr}`);
		ctx.ui.notify(
			installed === undefined
				? `Installed llama.cpp ${release.tag_name}. /llamaserver start runs it.`
				: `llama.cpp ${release.tag_name} downloaded; it is used the next time the server starts (/llamaserver stop, then start).`,
			"info",
		);
	} catch (error) {
		if (force)
			ctx.ui.notify(`llama.cpp update failed: ${error instanceof Error ? error.message : String(error)}`, "error");
	}
}
