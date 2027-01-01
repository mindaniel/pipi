// A session file as chat messages, for the chat history a controlling PC sees first.

import { readFileSync } from "node:fs";

export interface ChatEntry {
	role: "user" | "assistant";
	text: string;
	/** When it was written (the reply: its last message), ms. */
	at?: number;
}

interface FileEntry {
	type?: string;
	timestamp?: string;
	message?: { role?: string; content?: unknown; errorMessage?: string; timestamp?: number };
}

type Block = { type?: string; text?: string; name?: string; arguments?: unknown };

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
 * Each user message, then one reply holding everything the agent did until the next one. Thinking and tool
 * results are left out; tool calls are listed in a folded block.
 */
export function readTranscript(file: string): ChatEntry[] {
	let raw: string;
	try {
		raw = readFileSync(file, "utf8");
	} catch {
		return [];
	}
	const result: ChatEntry[] = [];
	let texts: string[] = [];
	let tools: string[] = [];
	let at: number | undefined;
	const flush = () => {
		if (texts.length || tools.length) {
			const steps = tools.length
				? `<details><summary>${tools.length} step${tools.length === 1 ? "" : "s"}</summary>\n\n${tools.map((tool) => `- ${tool}`).join("\n")}\n\n</details>\n\n`
				: "";
			result.push({ role: "assistant", text: `${steps}${texts.join("\n\n")}`.trim(), ...(at ? { at } : {}) });
		}
		texts = [];
		tools = [];
		at = undefined;
	};
	for (const line of raw.split("\n")) {
		if (!line.trim()) continue;
		let entry: FileEntry;
		try {
			entry = JSON.parse(line) as FileEntry;
		} catch {
			// A line still being written.
			continue;
		}
		if (entry.type !== "message" || !entry.message) continue;
		const { role, content, errorMessage } = entry.message;
		const when = entry.message.timestamp ?? (entry.timestamp ? Date.parse(entry.timestamp) : undefined);
		if (role === "user") {
			const text = blocks(content)
				.map((block) => (block.type === "text" ? (block.text ?? "") : ""))
				.join("\n")
				.trim();
			if (!text) continue;
			flush();
			result.push({ role: "user", text, ...(when ? { at: when } : {}) });
		} else if (role === "assistant") {
			for (const block of blocks(content)) {
				if (block.type === "text" && block.text?.trim()) texts.push(block.text.trim());
				else if (block.type === "toolCall") tools.push(toolLine(block));
			}
			if (errorMessage) texts.push(`**Error:** ${errorMessage}`);
			if (when) at = when;
		}
	}
	flush();
	return result;
}
