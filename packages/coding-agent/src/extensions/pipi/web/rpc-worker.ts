// A pipi child process in RPC mode: started on a provider and model, sent one message at a time.
// Used by team workers (/manager) and by the phone bridge, one process per worker or per phone chat.

import { type ChildProcess, spawn } from "node:child_process";

/** A running pipi RPC process and the listener for the turn it is answering. */
export interface RpcWorker {
	child: ChildProcess;
	buffer: string;
	/** True once the first message was sent (used to add a role prompt to the first one only). */
	started: boolean;
	onRecord?: (record: Record<string, unknown>) => void;
}

/** What a worker turn produced: its last assistant text, and every assistant text of the turn in order. */
export interface WorkerReply {
	last: string;
	all: string;
}

/** Starts this same pipi in RPC mode, keeping its sessions in `sessionDir`. */
export function startRpcWorker(options: {
	provider?: string;
	model?: string;
	sessionDir: string;
	cwd: string;
	/** An existing session to continue. */
	sessionFile?: string;
}): RpcWorker {
	const args = [process.argv[1] ?? "", "--mode", "rpc", "--session-dir", options.sessionDir];
	if (options.sessionFile) args.push("--session", options.sessionFile);
	if (options.provider) args.push("--provider", options.provider);
	if (options.model) args.push("--model", options.model);
	const child = spawn(process.execPath, args, {
		cwd: options.cwd,
		stdio: ["pipe", "pipe", "ignore"],
		windowsHide: true,
	});
	const worker: RpcWorker = { child, buffer: "", started: false };
	// JSONL on LF only: JSON strings may hold U+2028/U+2029, which line readers would split on.
	child.stdout?.on("data", (chunk: Buffer) => {
		worker.buffer += chunk.toString("utf8");
		let newline = worker.buffer.indexOf("\n");
		while (newline >= 0) {
			const line = worker.buffer.slice(0, newline).replace(/\r$/, "");
			worker.buffer = worker.buffer.slice(newline + 1);
			if (line.trim()) {
				try {
					worker.onRecord?.(JSON.parse(line) as Record<string, unknown>);
				} catch {
					// Not a protocol record.
				}
			}
			newline = worker.buffer.indexOf("\n");
		}
	});
	return worker;
}

/** Sends one message and resolves once the worker settles. Aborting `signal` aborts the worker's turn. */
export function askWorker(worker: RpcWorker, message: string, signal?: AbortSignal): Promise<WorkerReply> {
	worker.started = true;
	return new Promise((resolve, reject) => {
		const texts: string[] = [];
		const reply = (): WorkerReply => ({ last: texts.at(-1) ?? "", all: texts.join("\n\n") });
		const finish = (result: () => void) => {
			worker.onRecord = undefined;
			signal?.removeEventListener("abort", onAbort);
			worker.child.off("exit", onExit);
			result();
		};
		const onAbort = () => {
			worker.child.stdin?.write(`${JSON.stringify({ type: "abort" })}\n`);
			finish(() => reject(new Error("Stopped.")));
		};
		const onExit = () => finish(() => resolve(texts.length ? reply() : { last: "(the worker exited)", all: "" }));
		worker.onRecord = (record) => {
			if (record.type === "message_end") {
				const msg = record.message as {
					role?: string;
					content?: Array<{ type: string; text?: string }>;
					errorMessage?: string;
				};
				if (msg?.role !== "assistant") return;
				const text = (msg.content ?? [])
					.filter((part) => part.type === "text")
					.map((part) => part.text ?? "")
					.join("\n")
					.trim();
				if (text) texts.push(text);
				else if (msg.errorMessage) texts.push(`Error: ${msg.errorMessage}`);
			} else if (record.type === "agent_settled") {
				finish(() => resolve(reply()));
			} else if (record.type === "response" && record.success === false) {
				finish(() => reject(new Error(String(record.error ?? "the worker refused the message"))));
			}
		};
		worker.child.once("exit", onExit);
		signal?.addEventListener("abort", onAbort, { once: true });
		worker.child.stdin?.write(`${JSON.stringify({ type: "prompt", message })}\n`);
	});
}
