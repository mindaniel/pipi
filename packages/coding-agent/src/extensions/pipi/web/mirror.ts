// Terminal chats shown on the phone: which session files changed, and what in them to copy to their issue.
// The copying itself is done by the bridge in phone.ts.

import { readdirSync, readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/** A user message or a whole agent reply, ready to post. */
export interface MirrorEntry {
	role: "user" | "assistant";
	text: string;
	/** Id of the last session entry this covers. */
	lastId: string;
}

export interface LocalChat {
	id: string;
	file: string;
	cwd: string;
	name?: string;
	provider?: string;
	model?: string;
	/** When the session file last changed, in ms. */
	updatedMs: number;
}

interface FileEntry {
	type?: string;
	id?: string;
	cwd?: string;
	name?: string;
	message?: { role?: string; content?: unknown; provider?: string; model?: string; errorMessage?: string };
	model?: { provider?: string; modelId?: string } | null;
}

type Block = { type?: string; text?: string; name?: string; arguments?: unknown };

function readEntries(file: string): FileEntry[] {
	let raw: string;
	try {
		raw = readFileSync(file, "utf8");
	} catch {
		return [];
	}
	const entries: FileEntry[] = [];
	for (const line of raw.split("\n")) {
		if (!line.trim()) continue;
		try {
			entries.push(JSON.parse(line) as FileEntry);
		} catch {
			// A line still being written; it is read on the next round.
		}
	}
	return entries;
}

/** Session files under `sessionsDir` (one folder per working directory), plus `extra`, changed since `sinceMs`. */
export function listSessionFiles(sessionsDir: string, sinceMs: number, extra: string[] = []): Map<string, number> {
	const found = new Map<string, number>();
	const add = (file: string) => {
		try {
			const updated = statSync(file).mtimeMs;
			if (updated >= sinceMs) found.set(path.resolve(file), updated);
		} catch {
			// Gone, or not written yet.
		}
	};
	try {
		for (const folder of readdirSync(sessionsDir, { withFileTypes: true })) {
			if (!folder.isDirectory()) continue;
			const dir = path.join(sessionsDir, folder.name);
			for (const name of readdirSync(dir)) if (name.endsWith(".jsonl")) add(path.join(dir, name));
		}
	} catch {
		// No sessions yet.
	}
	for (const file of extra) add(file);
	return found;
}

/** The session's header and latest name and model; undefined for runs in the temp folder and unreadable files. */
export function describeChat(file: string, updatedMs: number): LocalChat | undefined {
	const entries = readEntries(file);
	const header = entries[0];
	if (header?.type !== "session" || !header.id) return undefined;
	const cwd = header.cwd ?? "";
	const temp = path.resolve(os.tmpdir()).toLowerCase();
	if (cwd && path.resolve(cwd).toLowerCase().startsWith(temp)) return undefined;
	const chat: LocalChat = { id: header.id, file, cwd, updatedMs };
	for (const entry of entries) {
		if (entry.type === "session_info") chat.name = entry.name?.trim() || undefined;
		else if (entry.type === "model_change" && entry.model?.provider) {
			chat.provider = entry.model.provider;
			chat.model = entry.model.modelId;
		} else if (entry.message?.role === "assistant" && entry.message.provider) {
			chat.provider = entry.message.provider;
			chat.model = entry.message.model;
		}
	}
	return chat;
}

function blocks(content: unknown): Block[] {
	if (typeof content === "string") return [{ type: "text", text: content }];
	return Array.isArray(content) ? (content as Block[]) : [];
}

function toolLine(block: Block): string {
	const args = (block.arguments ?? {}) as Record<string, unknown>;
	const main = args.command ?? args.path ?? args.file_path ?? args.pattern ?? args.query ?? args.url;
	const text = typeof main === "string" ? main.replace(/\s+/g, " ").trim() : "";
	return `\`${block.name ?? "tool"}\`${text ? ` ${text.length > 120 ? `${text.slice(0, 120)}…` : text}` : ""}`;
}

/**
 * The session as chat entries: each user message, then one reply holding everything the agent did until the
 * next one. Thinking and tool results are left out.
 *
 * With `afterId`, only what came after that entry. Undefined when `afterId` is not in the file.
 */
export function readTranscript(file: string, afterId?: string): MirrorEntry[] | undefined {
	let list = readEntries(file);
	let started = false;
	if (afterId) {
		const index = list.findIndex((entry) => entry.id === afterId);
		if (index < 0) return undefined;
		list = list.slice(index + 1);
		started = true;
	}
	const result: MirrorEntry[] = [];
	let texts: string[] = [];
	let tools: string[] = [];
	let lastId = "";
	const flush = () => {
		if (texts.length || tools.length) {
			const steps = tools.length
				? `<details><summary>${tools.length} step${tools.length === 1 ? "" : "s"}</summary>\n\n${tools.map((tool) => `- ${tool}`).join("\n")}\n\n</details>\n\n`
				: "";
			result.push({ role: "assistant", text: `${steps}${texts.join("\n\n")}`.trim(), lastId });
		}
		texts = [];
		tools = [];
	};
	for (const entry of list) {
		if (entry.type !== "message" || !entry.message) continue;
		const { role, content, errorMessage } = entry.message;
		if (role === "user") {
			const text = blocks(content)
				.map((block) => (block.type === "text" ? (block.text ?? "") : ""))
				.join("\n")
				.trim();
			if (!text) continue;
			flush();
			started = true;
			result.push({ role: "user", text, lastId: entry.id ?? "" });
		} else if (started && (role === "assistant" || role === "toolResult")) {
			lastId = entry.id ?? lastId;
			if (role !== "assistant") continue;
			for (const block of blocks(content)) {
				if (block.type === "text" && block.text?.trim()) texts.push(block.text.trim());
				else if (block.type === "toolCall") tools.push(toolLine(block));
			}
			if (errorMessage) texts.push(`**Error:** ${errorMessage}`);
		}
	}
	flush();
	return result;
}

/** All but a reply at the very end, which may still be growing. */
export function settled(entries: MirrorEntry[]): MirrorEntry[] {
	return entries.at(-1)?.role === "assistant" ? entries.slice(0, -1) : entries;
}

/** Id of the newest chat entry in the file. */
export function lastEntryId(file: string): string | undefined {
	return readTranscript(file)?.at(-1)?.lastId;
}
