// Files through the bot chat: each file is sealed with the board key (AES-256-GCM, authenticated data "f") in
// pieces of at most 19 MB, each sent as its own document message, because a bot may download only 20 MB a file.
// The board carries only the list of pieces (FileRef), so a file of any size fits.

import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { FileRef } from "./frame.ts";
import type { Telegram } from "./mailbox.ts";
import { pipiDir } from "./store.ts";

export const PIECE_MAX = 19 * 1024 * 1024;

function sealPiece(key: Buffer, plain: Buffer): Buffer {
	const nonce = randomBytes(12);
	const cipher = createCipheriv("aes-256-gcm", key, nonce);
	cipher.setAAD(Buffer.from("f"));
	return Buffer.concat([nonce, cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
}

function openPiece(key: Buffer, sealed: Buffer): Buffer {
	const decipher = createDecipheriv("aes-256-gcm", key, sealed.subarray(0, 12));
	decipher.setAAD(Buffer.from("f"));
	decipher.setAuthTag(sealed.subarray(sealed.length - 16));
	return Buffer.concat([decipher.update(sealed.subarray(12, sealed.length - 16)), decipher.final()]);
}

/** Uploads a file to the chat, sealed, in pieces; the returned reference goes on the board. */
export async function sendFile(
	tg: Telegram,
	chatId: number,
	key: Buffer,
	file: { name: string; mime: string; data: Buffer },
): Promise<FileRef> {
	const parts: FileRef["parts"] = [];
	for (let start = 0; start < file.data.length || start === 0; start += PIECE_MAX) {
		const form = new FormData();
		form.set("chat_id", String(chatId));
		form.set("disable_notification", "true");
		const piece = sealPiece(key, file.data.subarray(start, start + PIECE_MAX));
		// The name stays on the board, sealed; the chat shows only a random one.
		form.set("document", new Blob([new Uint8Array(piece)]), `${randomBytes(4).toString("hex")}.bin`);
		const sent = await tg.call<{ message_id: number; document?: { file_id: string } }>("sendDocument", form);
		if (!sent.document) throw new Error("Telegram kept no file");
		parts.push({ id: sent.document.file_id, m: sent.message_id });
		if (file.data.length === 0) break;
	}
	return { name: file.name, size: file.data.length, mime: file.mime, parts };
}

/** Downloads and opens a file's pieces. */
export async function fetchFile(tg: Telegram, key: Buffer, ref: FileRef): Promise<Buffer> {
	const pieces: Buffer[] = [];
	for (const part of ref.parts) pieces.push(openPiece(key, await tg.download(part.id)));
	const data = Buffer.concat(pieces);
	if (data.length !== ref.size) throw new Error(`${ref.name}: got ${data.length} bytes of ${ref.size}`);
	return data;
}

/** Deletes a file's messages from the chat once it arrived (Telegram may refuse old ones; that is fine). */
export async function dropFile(tg: Telegram, chatId: number, ref: FileRef): Promise<void> {
	for (const part of ref.parts)
		await tg.call("deleteMessage", { chat_id: chatId, message_id: part.m }).catch(() => undefined);
}

/**
 * Sent files are deleted from the chat after a day, so it does not fill up. Telegram lets a bot delete its
 * messages only for 48 hours, so a PC that stays off longer leaves its files there.
 */
export const FILE_KEEP_MS = 24 * 3600_000;
const DELETE_LIMIT_MS = 48 * 3600_000;

type Sent = { c: number; m: number; at: number };

function sentFile(): string {
	return path.join(pipiDir(), "remote-sent.json");
}

function readSent(): Sent[] {
	try {
		return JSON.parse(readFileSync(sentFile(), "utf8")) as Sent[];
	} catch {
		return [];
	}
}

function writeSent(sent: Sent[]): void {
	mkdirSync(path.dirname(sentFile()), { recursive: true });
	writeFileSync(sentFile(), JSON.stringify(sent), "utf8");
}

/** Notes messages to delete later (sweepSent). */
export function keepSent(chatId: number, messageIds: number[], now = Date.now()): void {
	writeSent([...readSent(), ...messageIds.map((m) => ({ c: chatId, m, at: now }))]);
}

/** Deletes the noted messages older than FILE_KEEP_MS. Returns how many were deleted. */
export async function sweepSent(tg: Telegram, now = Date.now()): Promise<number> {
	const sent = readSent();
	const due = sent.filter((s) => now - s.at >= FILE_KEEP_MS);
	if (due.length === 0) return 0;
	let deleted = 0;
	const kept: Sent[] = [];
	for (const s of due) {
		const ok = await tg.call("deleteMessage", { chat_id: s.c, message_id: s.m }).then(
			() => true,
			() => false,
		);
		if (ok) deleted++;
		// Failed but still in time: tried again next sweep.
		else if (now - s.at < DELETE_LIMIT_MS) kept.push(s);
	}
	// Read again: another window may have noted messages meanwhile.
	const dueIds = new Set(due.map((s) => `${s.c}:${s.m}`));
	writeSent([...readSent().filter((s) => !dueIds.has(`${s.c}:${s.m}`)), ...kept]);
	return deleted;
}

/** A name safe to save under: no folders, no characters Windows refuses. */
export function safeName(name: string): string {
	const base = path
		.basename(name.replace(/\\/g, "/"))
		.replace(/[<>:"|?*\u0000-\u001f]/g, "_")
		.trim();
	return base && base !== "." && base !== ".." ? base.slice(0, 120) : "file";
}

/** Saves into `dir` without overwriting: "a.txt", then "a (2).txt", ... Returns the path. */
export function saveUnique(dir: string, name: string, data: Buffer): string {
	mkdirSync(dir, { recursive: true });
	const clean = safeName(name);
	const ext = path.extname(clean);
	const stem = clean.slice(0, clean.length - ext.length);
	for (let n = 1; ; n++) {
		const file = path.join(dir, n === 1 ? clean : `${stem} (${n})${ext}`);
		try {
			writeFileSync(file, data, { flag: "wx" });
			return file;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		}
	}
}

const MIME: Record<string, string> = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".webp": "image/webp",
	".pdf": "application/pdf",
	".txt": "text/plain",
	".md": "text/markdown",
	".json": "application/json",
	".csv": "text/csv",
	".zip": "application/zip",
	".html": "text/html",
};

export function mimeOf(name: string): string {
	return MIME[path.extname(name).toLowerCase()] ?? "application/octet-stream";
}
