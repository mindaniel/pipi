// Counts how often each / command is used, so unused ones can be spotted and dropped later.
// interactive-mode calls recordCommandUse for every submitted line that starts with "/" (built-in, extension,
// template and skill commands alike); /commandstats shows the counts, never-used commands included.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExtensionAPI } from "../../core/extensions/types.ts";
import { BUILTIN_SLASH_COMMANDS } from "../../core/slash-commands.ts";

const USAGE_FILE = path.join(os.homedir(), ".pipi", "command-usage.json");

/** Uses of one command: how many, and the first and last time (ISO). */
interface CommandUsage {
	count: number;
	first: string;
	last: string;
}

type UsageLog = Record<string, CommandUsage>;

function readUsage(): UsageLog {
	try {
		return JSON.parse(readFileSync(USAGE_FILE, "utf8")) as UsageLog;
	} catch {
		return {};
	}
}

/** Records one use of the command a submitted line starts with. Never throws. */
export function recordCommandUse(line: string): void {
	const name = /^\/([^\s]+)/.exec(line)?.[1]?.toLowerCase();
	if (!name) return;
	// After the command has run, so recording it never delays the command itself.
	setImmediate(() => {
		try {
			const usage = readUsage();
			const now = new Date().toISOString();
			const entry = usage[name] ?? { count: 0, first: now, last: now };
			usage[name] = { count: entry.count + 1, first: entry.first, last: now };
			mkdirSync(path.dirname(USAGE_FILE), { recursive: true });
			writeFileSync(USAGE_FILE, `${JSON.stringify(usage, null, "\t")}\n`, "utf8");
		} catch {
			// A usage count is not worth an error.
		}
	});
}

/** Registers /commandstats. */
export function registerCommandStats(pi: ExtensionAPI): void {
	pi.registerCommand("commandstats", {
		description: "How often you used each / command (and which you never used)",
		handler: async (_args, ctx) => {
			const usage = readUsage();
			const known = new Set([
				...BUILTIN_SLASH_COMMANDS.map((command) => command.name),
				...pi.getCommands().map((command) => command.name),
			]);
			const used = Object.entries(usage).sort((a, b) => b[1].count - a[1].count || a[0].localeCompare(b[0]));
			const never = [...known].filter((name) => !usage[name]).sort((a, b) => a.localeCompare(b));
			const lines = [
				`Used (since ${
					used.length
						? used
								.map(([, u]) => u.first)
								.sort()[0]
								?.slice(0, 10)
						: "-"
				}):`,
				...used.map(
					([name, u]) =>
						`  /${name.padEnd(16)} ${String(u.count).padStart(4)}x   last ${u.last.slice(0, 16).replace("T", " ")}`,
				),
				"",
				`Never used (${never.length}): ${never.map((name) => `/${name}`).join(" ")}`,
				"",
				`Log: ${USAGE_FILE}`,
			];
			ctx.ui.notify(lines.join("\n"), "info");
		},
	});
}
