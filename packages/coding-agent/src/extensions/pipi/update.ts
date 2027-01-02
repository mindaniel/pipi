// /update: pull the pipi checkout, rebuild what changed, and restart into the new build (same chat).
// /update pi: merge pi's newest release tag (remote `upstream`) into pipi, rebuild, and offer to push.

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext } from "../../core/extensions/types.ts";
import { forwardToRemote } from "./remote/control-state.ts";
import { restartPipi } from "./restart.ts";

/** Where progress goes: the window's notifications, or a remote request's answer. */
export type Report = (text: string, level: "info" | "warning" | "error") => void;

/** pi files pipi changes; a conflict anywhere else is unexpected. Each pipi line there is marked `// pipi:`. */
const PATCHED_FILES = [
	"packages/coding-agent/src/extensions/index.ts",
	"packages/coding-agent/src/modes/interactive/interactive-mode.ts",
	"packages/coding-agent/src/modes/interactive/components/settings-selector.ts",
	".husky/pre-commit",
	"packages/coding-agent/tsconfig.build.json",
	// pipi added jsonrepair and @ai-sdk/provider; pi changes these lockfiles in most releases.
	"package-lock.json",
	"packages/coding-agent/package.json",
	"packages/coding-agent/install-lock/package-lock.json",
	"bun.lock",
	"README.md",
];

/** Registers /update. */
export function registerUpdateCommand(pi: ExtensionAPI): void {
	pi.registerCommand("update", {
		description: "Update pipi from GitHub and rebuild; `/update pi` merges pi's newest release into pipi",
		handler: async (args, ctx) => {
			// Controlling another PC's chat: it updates that PC's pipi instead.
			if (await forwardToRemote(ctx, "update", args.trim())) return;
			const root = findCheckout();
			if (!root) {
				ctx.ui.notify("Could not find the pipi checkout this pipi runs from.", "error");
				return;
			}
			const updated =
				args.trim().toLowerCase() === "pi"
					? await updateFromPi(root, ctx)
					: (await updatePipi(root, (text, level) => ctx.ui.notify(text, level))) === "updated";
			if (updated) await restartWhenIdle(ctx);
		},
	});
}

/** Restarts into the new build once the running turn (if any) ended. */
async function restartWhenIdle(ctx: ExtensionCommandContext): Promise<void> {
	if (!ctx.isIdle()) {
		ctx.ui.notify("pipi restarts into the new version when this turn ends.", "info");
		await ctx.waitForIdle();
	}
	ctx.ui.notify("Restarting pipi…", "info");
	restartPipi(ctx);
}

/** The pipi checkout this process runs from: the first parent of the entry script holding the build script. */
export function findCheckout(): string | undefined {
	let dir = dirname(process.argv[1] ?? "");
	for (let i = 0; i < 8; i++) {
		if (existsSync(join(dir, "scripts", "pipi-build.mjs"))) return dir;
		const parent = dirname(dir);
		if (parent === dir) return undefined;
		dir = parent;
	}
	return undefined;
}

/** Runs a command without blocking the UI; resolves with its exit status and combined output. */
function run(command: string, args: string[], cwd: string, shell = false): Promise<{ ok: boolean; out: string }> {
	return new Promise((resolve) => {
		const child = spawn(command, args, { cwd, shell, windowsHide: true });
		let out = "";
		child.stdout?.on("data", (chunk: Buffer) => {
			out += chunk.toString("utf8");
		});
		child.stderr?.on("data", (chunk: Buffer) => {
			out += chunk.toString("utf8");
		});
		child.on("error", (error) => resolve({ ok: false, out: error.message }));
		child.on("close", (code) => resolve({ ok: code === 0, out: out.trim() }));
	});
}

function git(root: string, args: string[]): Promise<{ ok: boolean; out: string }> {
	return run("git", ["-C", root, ...args], root);
}

/** Pulls and rebuilds; "updated" when a new build is ready for a restart. */
export async function updatePipi(root: string, report: Report): Promise<"updated" | "current" | "failed"> {
	const before = (await git(root, ["rev-parse", "HEAD"])).out;
	const pull = await git(root, ["pull", "--ff-only"]);
	if (!pull.ok) {
		report(`git pull failed:\n${pull.out}`, "error");
		return "failed";
	}
	const after = (await git(root, ["rev-parse", "HEAD"])).out;
	if (before === after) {
		report("pipi is already up to date.", "info");
		return "current";
	}
	const changed = (await git(root, ["diff", "--name-only", before, after])).out.split("\n");
	if (!(await installIfNeeded(root, changed, report))) return "failed";
	// Only coding-agent changed (pipi's own code lives there): rebuilding that package alone takes ~10 s
	// instead of ~30 s for every package.
	const onlyCodingAgent = changed.every(
		(file) => file.startsWith("packages/coding-agent/") || !file.startsWith("packages/"),
	);
	report(`Updated ${before.slice(0, 7)} -> ${after.slice(0, 7)}. Rebuilding...`, "info");
	if (!(await build(root, onlyCodingAgent ? ["build", "packages/coding-agent"] : ["build:offline"], report)))
		return "failed";
	report("pipi updated.", "info");
	return "updated";
}

/** Merges pi's newest release; true when a new build is ready for a restart. */
async function updateFromPi(root: string, ctx: ExtensionCommandContext): Promise<boolean> {
	if ((await git(root, ["status", "--porcelain", "--untracked-files=no"])).out) {
		ctx.ui.notify(
			"pipi has uncommitted changes. Commit or put them aside first, then run /update pi again.",
			"warning",
		);
		return false;
	}
	ctx.ui.notify("Checking pi's releases...", "info");
	const fetched = await git(root, ["fetch", "upstream", "--tags", "--quiet"]);
	if (!fetched.ok) {
		ctx.ui.notify(`Could not fetch pi's releases:\n${fetched.out}`, "error");
		return false;
	}
	const newest = (await git(root, ["tag", "--list", "v*", "--sort=-v:refname"])).out
		.split("\n")
		.find((tag) => /^v\d+\.\d+\.\d+$/.test(tag));
	const current = (await git(root, ["describe", "--tags", "--abbrev=0", "--match", "v*", "HEAD"])).out;
	if (!newest || (await git(root, ["merge-base", "--is-ancestor", newest, "HEAD"])).ok) {
		ctx.ui.notify(`pipi already has pi's newest release (${current || newest || "?"}).`, "info");
		return false;
	}
	const log = (await git(root, ["log", "--oneline", "--no-merges", `HEAD..${newest}`])).out.split("\n");
	const ok = await ctx.ui.confirm(
		`Merge pi ${newest} into pipi?`,
		`pipi is on pi ${current || "?"}. ${newest} brings ${log.length} commit(s). pipi's own code is kept; it is rebuilt afterwards.`,
	);
	if (!ok) return false;

	const merge = await git(root, ["merge", "--no-edit", "-m", `Merge pi ${newest} into pipi`, newest]);
	if (!merge.ok) {
		const conflicts = (await git(root, ["diff", "--name-only", "--diff-filter=U"])).out.split("\n").filter(Boolean);
		if (conflicts.length === 0) {
			ctx.ui.notify(`The merge failed:\n${merge.out.slice(-1500)}`, "error");
			return false;
		}
		const unexpected = conflicts.filter((file) => !PATCHED_FILES.includes(file));
		ctx.ui.notify(
			[
				`Merging ${newest} stopped on a conflict in:`,
				...conflicts.map((file) => `  ${file}`),
				unexpected.length
					? "Some of these are not files pipi changes; look at them carefully."
					: "Keep pi's new code and put back the lines marked `// pipi:`.",
				`The merge is left in progress in ${root}. Fix the files, then: git add <files>; git commit.`,
				"Or cancel it with: git merge --abort",
			].join("\n"),
			"warning",
		);
		return false;
	}

	const changed = (await git(root, ["diff", "--name-only", "ORIG_HEAD", "HEAD"])).out.split("\n");
	if (!(await installIfNeeded(root, changed, (text, level) => ctx.ui.notify(text, level)))) return false;
	ctx.ui.notify("Refreshing the model list...", "info");
	const models = await run(
		process.execPath,
		[join("catalog", "generate.ts"), "--strict", "--data-only"],
		join(root, "packages", "ai"),
	);
	if (!models.ok) {
		ctx.ui.notify(`Refreshing the model list failed:\n${models.out.slice(-1500)}`, "error");
		return false;
	}
	ctx.ui.notify(`Merged ${newest}. Rebuilding every package (about 30 s)...`, "info");
	if (!(await build(root, ["build:offline"], (text, level) => ctx.ui.notify(text, level)))) {
		ctx.ui.notify("To undo the merge: git reset --hard ORIG_HEAD (in the pipi folder).", "warning");
		return false;
	}
	const push = await ctx.ui.confirm(
		`pipi now has pi ${newest}`,
		"Push it to your GitHub repo? pipi restarts into it either way.",
	);
	if (push) {
		const pushed = await git(root, ["push", "--quiet"]);
		ctx.ui.notify(pushed.ok ? "Pushed." : `git push failed:\n${pushed.out}`, pushed.ok ? "info" : "error");
	}
	return true;
}

/** Runs bun install when a package manifest or the lockfile changed; false when it failed. */
async function installIfNeeded(root: string, changed: string[], report: Report): Promise<boolean> {
	if (!changed.some((file) => file === "bun.lock" || file === "package.json" || file.endsWith("/package.json"))) {
		return true;
	}
	report("Dependencies changed: running bun install...", "info");
	const install = await run("bun", ["install"], root, true);
	if (!install.ok) report(`bun install failed:\n${install.out.slice(-1500)}`, "error");
	return install.ok;
}

async function build(root: string, args: string[], report: Report): Promise<boolean> {
	const result = await run(process.execPath, [join(root, "scripts", "pipi-build.mjs"), ...args], root);
	if (!result.ok) report(`Build failed:\n${result.out.slice(-1500)}`, "error");
	return result.ok;
}
