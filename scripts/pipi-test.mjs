#!/usr/bin/env node
// Runs pipi's tests (packages/coding-agent/src/extensions/pipi) with a throwaway home folder.
//
// Some tests write state files (chat pins, browser profiles, temporary-chat flags) under the home folder. With
// the real home they would change ~/.pipi and ~/.cline, so the home is pointed at a fresh temp folder first.
//
// Usage: node scripts/pipi-test.mjs [vitest filters...]   e.g. node scripts/pipi-test.mjs tool-parser

import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const home = mkdtempSync(join(tmpdir(), "pipi-test-home-"));
const filters = process.argv.slice(2);
const result = spawnSync(
	process.execPath,
	[join(repoRoot, "node_modules", "vitest", "dist", "cli.js"), "--run", ...(filters.length ? filters : ["src/extensions/pipi"])],
	{
		cwd: join(repoRoot, "packages", "coding-agent"),
		stdio: "inherit",
		env: { ...process.env, USERPROFILE: home, HOME: home, PIPI_DIR: join(home, ".pipi") },
	},
);
rmSync(home, { recursive: true, force: true });
process.exit(result.status ?? 1);
