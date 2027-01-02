// pipi's bash: a command still running after 30 minutes moves to the background, so the turn goes on (and a
// queued message gets its turn); when the command ends, pipi gets a message with its exit code and last output.
// A command given its own timeout runs as in pi. Background commands end with pipi, like any command it started.

import { closeSync, createWriteStream, mkdirSync, openSync, readSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExtensionAPI } from "../../core/extensions/types.ts";
import { SettingsManager } from "../../core/settings-manager.ts";
import { type BashOperations, createBashToolDefinition, createLocalBashOperations } from "../../core/tools/bash.ts";

const BACKGROUND_AFTER_MS = 30 * 60_000;
/** How much of the log's end goes into the message when a background command ends. */
const TAIL_BYTES = 4000;
export const BACKGROUND_MESSAGE = "pipi-background";

/** Replaces the built-in bash with one that moves long commands to the background. */
export function registerBackgroundBash(pi: ExtensionAPI, afterMs = BACKGROUND_AFTER_MS): void {
	pi.registerTool({
		...createBashToolDefinition(process.cwd()),
		async execute(id, params, signal, onUpdate, ctx) {
			// The built-in bash takes these from the settings; an override has to read them itself.
			const settings = SettingsManager.create(ctx.cwd);
			const local = createLocalBashOperations({ shellPath: settings.getShellPath() });
			const operations = params.timeout === undefined ? background(pi, local, params.command, afterMs) : local;
			const bash = createBashToolDefinition(ctx.cwd, {
				operations,
				commandPrefix: settings.getShellCommandPrefix(),
			});
			return bash.execute(id, params, signal, onUpdate, ctx);
		},
	});
}

function background(pi: ExtensionAPI, local: BashOperations, command: string, afterMs: number): BashOperations {
	return {
		exec: (line, cwd, options) =>
			new Promise((resolve, reject) => {
				// The turn's signal stops the command only while the turn waits for it.
				const stop = new AbortController();
				const forward = () => stop.abort();
				if (options.signal?.aborted) stop.abort();
				else options.signal?.addEventListener("abort", forward, { once: true });
				let sink = options.onData;
				let moved: { file: string; end: () => void; closed: Promise<void> } | undefined;
				const timer = setTimeout(() => {
					options.signal?.removeEventListener("abort", forward);
					const file = path.join(os.tmpdir(), `pipi-background-${Date.now()}.log`);
					mkdirSync(path.dirname(file), { recursive: true });
					const log = createWriteStream(file);
					sink = (data) => log.write(data);
					log.on("error", () => undefined);
					const closed = new Promise<void>((closeDone) => log.on("close", () => closeDone()));
					moved = { file, end: () => log.end(), closed };
					options.onData(
						Buffer.from(
							`\n[Still running after ${minutes(afterMs)}: moved to the background. Its output goes to ${file}. You get a message when it ends.]`,
						),
					);
					resolve({ exitCode: 0 });
				}, afterMs);
				const started = Date.now();
				const ended = (exitCode: number | null, error: unknown) => {
					if (!moved) {
						clearTimeout(timer);
						options.signal?.removeEventListener("abort", forward);
						if (error !== undefined) reject(error);
						else resolve({ exitCode });
						return;
					}
					const { file, end, closed } = moved;
					end();
					void closed.then(() => {
						const how =
							error !== undefined
								? `failed: ${error instanceof Error ? error.message : String(error)}`
								: `ended with exit code ${exitCode ?? "none"}`;
						const short = command.length > 200 ? `${command.slice(0, 200)}…` : command;
						const tail = readTail(file);
						pi.sendMessage(
							{
								customType: BACKGROUND_MESSAGE,
								content: `The background command ${how} after ${minutes(Date.now() - started)}:\n$ ${short}\n\n${tail ? `Last output:\n${tail}\n\n` : "No output after it moved to the background.\n\n"}Full output: ${file}`,
								display: true,
							},
							{ triggerTurn: true, deliverAs: "followUp" },
						);
					});
				};
				local.exec(line, cwd, { ...options, signal: stop.signal, onData: (data) => sink(data) }).then(
					(result) => ended(result.exitCode, undefined),
					(error: unknown) => ended(null, error),
				);
			}),
	};
}

function minutes(ms: number): string {
	const m = Math.round(ms / 60_000);
	return m >= 1 ? `${m} min` : `${Math.round(ms / 1000)} s`;
}

function readTail(file: string): string {
	const size = statSync(file).size;
	const length = Math.min(size, TAIL_BYTES);
	if (!length) return "";
	const buffer = Buffer.alloc(length);
	const fd = openSync(file, "r");
	try {
		readSync(fd, buffer, 0, length, size - length);
	} finally {
		closeSync(fd);
	}
	return buffer.toString("utf8").trim();
}
