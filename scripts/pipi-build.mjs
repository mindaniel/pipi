#!/usr/bin/env node
// Runs a package.json script without npm: `npm run x` and `npm --prefix dir run x` inside scripts are
// expanded here, `cd dir` changes the working directory for the rest of the chain, and every other
// command runs in a shell with the workspace's node_modules/.bin on PATH.
//
// Usage: node scripts/pipi-build.mjs [script] [package-dir]   (default: build:offline at the repo root)

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// The root build chain starts by installing git hooks that run `npm run check`; pipi does not use npm.
const SKIPPED = new Set(["node scripts/git-hooks.mjs"]);

/** Runs `script` from the package.json in `dir`, expanding nested npm calls. */
function runScript(dir, script) {
	const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
	const body = pkg.scripts?.[script];
	if (body === undefined) throw new Error(`No script "${script}" in ${join(dir, "package.json")}`);
	console.log(`\n> ${relativeName(dir)}: ${script}`);
	let cwd = dir;
	for (const raw of body.split("&&")) {
		const command = raw.trim();
		if (!command || SKIPPED.has(command)) continue;
		const cd = /^cd\s+(\S+)$/.exec(command);
		if (cd) {
			cwd = resolve(cwd, cd[1]);
			continue;
		}
		const prefixed = /^npm\s+--prefix\s+(\S+)\s+run\s+(\S+)$/.exec(command);
		if (prefixed) {
			runScript(resolve(cwd, prefixed[1]), prefixed[2]);
			continue;
		}
		const nested = /^npm\s+run\s+(\S+)$/.exec(command);
		if (nested) {
			runScript(cwd, nested[1]);
			continue;
		}
		if (/\bnpm\b/.test(command)) throw new Error(`Unsupported npm usage in ${relativeName(dir)}:${script}: ${command}`);
		runCommand(command, cwd);
	}
}

function runCommand(command, cwd) {
	console.log(`  $ ${command}`);
	const bins = [join(cwd, "node_modules", ".bin"), join(repoRoot, "node_modules", ".bin")];
	const result = spawnSync(command, {
		cwd,
		shell: true,
		stdio: "inherit",
		env: { ...process.env, PATH: [...bins, process.env.PATH ?? ""].join(delimiter) },
	});
	if (result.status !== 0) {
		throw new Error(`Command failed (${result.status ?? result.signal}) in ${relativeName(cwd)}: ${command}`);
	}
}

function relativeName(dir) {
	return dir === repoRoot ? "." : dir.slice(repoRoot.length + 1).replaceAll("\\", "/");
}

const [script = "build:offline", dir = "."] = process.argv.slice(2);
const started = Date.now();
runScript(resolve(repoRoot, dir), script);
console.log(`\nDone in ${((Date.now() - started) / 1000).toFixed(1)}s`);
