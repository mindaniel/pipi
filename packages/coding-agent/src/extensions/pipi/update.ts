// /update: pull the pipi checkout, rebuild what changed, and ask for a restart.

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext } from "../../core/extensions/types.ts";

/** Registers /update. */
export function registerUpdateCommand(pi: ExtensionAPI): void {
	pi.registerCommand("update", {
		description: "Pull the latest pipi, rebuild it, and restart",
		handler: async (_args, ctx) => update(ctx),
	});
}

/** The pipi checkout this process runs from: the first parent of the entry script holding the build script. */
function findCheckout(): string | undefined {
	let dir = dirname(process.argv[1] ?? "");
	for (let i = 0; i < 8; i++) {
		if (existsSync(join(dir, "scripts", "pipi-build.mjs"))) return dir;
		const parent = dirname(dir);
		if (parent === dir) return undefined;
		dir = parent;
	}
	return undefined;
}

function git(root: string, args: string[]): { ok: boolean; out: string } {
	const result = spawnSync("git", ["-C", root, ...args], { encoding: "utf8" });
	return { ok: result.status === 0, out: `${result.stdout ?? ""}${result.stderr ?? ""}`.trim() };
}

async function update(ctx: ExtensionCommandContext): Promise<void> {
	const root = findCheckout();
	if (!root) {
		ctx.ui.notify("Could not find the pipi checkout this pipi runs from.", "error");
		return;
	}
	const before = git(root, ["rev-parse", "HEAD"]).out;
	const pull = git(root, ["pull", "--ff-only"]);
	if (!pull.ok) {
		ctx.ui.notify(`git pull failed:\n${pull.out}`, "error");
		return;
	}
	const after = git(root, ["rev-parse", "HEAD"]).out;
	if (before === after) {
		ctx.ui.notify("pipi is already up to date.", "info");
		return;
	}
	const changed = git(root, ["diff", "--name-only", before, after]).out.split("\n");
	if (changed.some((file) => file === "package.json" || file === "bun.lock" || file.endsWith("/package.json"))) {
		ctx.ui.notify("Dependencies changed: running bun install...", "info");
		const install = spawnSync("bun", ["install"], { cwd: root, encoding: "utf8", shell: true });
		if (install.status !== 0) {
			ctx.ui.notify(`bun install failed:\n${install.stderr ?? ""}`, "error");
			return;
		}
	}
	// Only coding-agent changed (pipi's own code lives there): rebuilding that package alone takes ~10 s
	// instead of ~30 s for every package.
	const onlyCodingAgent = changed.every(
		(file) => file.startsWith("packages/coding-agent/") || !file.startsWith("packages/"),
	);
	const buildArgs = onlyCodingAgent ? ["build", "packages/coding-agent"] : ["build:offline"];
	ctx.ui.notify(`Updated ${before.slice(0, 7)} -> ${after.slice(0, 7)}. Rebuilding...`, "info");
	const build = spawnSync(process.execPath, [join(root, "scripts", "pipi-build.mjs"), ...buildArgs], {
		cwd: root,
		encoding: "utf8",
	});
	if (build.status !== 0) {
		ctx.ui.notify(`Build failed:\n${(build.stdout ?? "").slice(-1500)}${build.stderr ?? ""}`, "error");
		return;
	}
	ctx.ui.notify(
		"pipi updated. Quit and start pipi again to use the new version (pipi -c continues this chat).",
		"info",
	);
}
