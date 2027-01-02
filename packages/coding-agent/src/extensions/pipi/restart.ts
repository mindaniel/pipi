// Restarts pipi in the same terminal, into the same chat: /update uses it so a new build runs without quitting
// and starting pipi by hand. Remote settings come back by themselves: they are kept per chat (remote/store.ts).

import { spawnSync } from "node:child_process";
import type { ExtensionContext } from "../../core/extensions/types.ts";

let restarting = false;

/** True once a restart began: shutdown handlers leave what the new process takes over (a board slot). */
export function isRestarting(): boolean {
	return restarting;
}

/** Quits this pipi and starts it again with the same arguments, reopening this chat. */
export function restartPipi(ctx: ExtensionContext): void {
	const sessionFile = ctx.sessionManager.getSessionFile();
	const args: string[] = [];
	const given = process.argv.slice(2);
	for (let i = 0; i < given.length; i++) {
		const arg = given[i];
		if (arg === "--session" || arg === "--fork") i++;
		else if (!["-c", "--continue", "-r", "--resume"].includes(arg)) args.push(arg);
	}
	args.push(...(sessionFile ? ["--session", sessionFile] : ["-c"]));
	restarting = true;
	process.once("exit", () => {
		// Synchronous on purpose: the old process waits, holding nothing of the terminal, until the new one ends.
		const child = spawnSync(process.execPath, [...process.execArgv, process.argv[1], ...args], { stdio: "inherit" });
		process.exitCode = child.status ?? 0;
	});
	ctx.shutdown();
}
