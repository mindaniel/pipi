// The remote-control board: one sealed frame in the Telegram mailbox that every shared window and every
// attached PC reads, each writing only its own slot.
//
// Sealing: JSON, gzipped, AES-256-GCM with a 12-byte random nonce; bytes are nonce + ciphertext + 16-byte tag.
// The key is derived from the bot token, so pasting the token is the whole setup: whoever has the token can
// read and control the shared chats.

import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";

/** What an attached PC may ask. Nothing else is accepted: no shell, no paths. */
export type Action = "prompt" | "stop" | "history" | "update";

/** A file sent through the chat (files.ts): its name and the messages holding its sealed pieces. */
export interface FileRef {
	name: string;
	size: number;
	mime: string;
	/** Telegram file id and message id of each piece, in order. */
	parts: { id: string; m: number }[];
}

export interface Request {
	/** Random id; the host runs each id once. */
	k: string;
	/** Sender's time in ms. */
	t: number;
	m: Action;
	b?: string;
	/** Files sent with a prompt. */
	f?: FileRef[];
}

export interface Result {
	/** Device the result is for. */
	d: string;
	k: string;
	s: number;
	b?: string;
}

/** One exchange in a shared window: a user message and what the agent did about it. */
export interface Turn {
	id: string;
	/** Who sent it: "here" (typed in that window) or a PC's name. */
	from: string;
	user: string;
	text: string;
	tools: string[];
	done: boolean;
	/** Files the agent sent (send_file). */
	files?: FileRef[];
	/** What the agent is doing now, while not done. */
	stage?: "thinking" | "writing" | "tool";
}

/** A shared window. */
export interface HostSlot {
	/** Bumped on every write by its owner; a slot older than its owner's copy was overwritten. */
	v: number;
	/** Last write by the owner, ms. */
	seen: number;
	/** PC name. */
	name: string;
	/** Folder, model, chat name. */
	info: string;
	busy: boolean;
	turns: Turn[];
	res: Result[];
}

/** An attached PC. */
export interface DeviceSlot {
	v: number;
	seen: number;
	name: string;
	/** The shared window it controls. */
	to: string;
	reqs: Request[];
}

/** Which shared window the Telegram chat (the phone) controls; that window reads the bot's messages. */
export interface PhoneSlot {
	to: string;
	/** Last write by that window, ms; a silent window loses the phone to another. */
	seen: number;
	/** getUpdates offset: the next update to read. */
	offset: number;
}

export interface Board {
	hosts: Record<string, HostSlot>;
	devices: Record<string, DeviceSlot>;
	phone?: PhoneSlot;
}

export function emptyBoard(): Board {
	return { hosts: {}, devices: {} };
}

/** The board's AES key, from the bot token. */
export function boardKey(token: string): Buffer {
	return Buffer.from(hkdfSync("sha256", token, "pipi-remote-v1", "board", 32));
}

/** Board to sealed bytes. */
export function sealBoard(key: Buffer, board: Board): Buffer {
	const nonce = randomBytes(12);
	const cipher = createCipheriv("aes-256-gcm", key, nonce);
	cipher.setAAD(Buffer.from("b"));
	const body = Buffer.concat([cipher.update(gzipSync(JSON.stringify(board))), cipher.final()]);
	return Buffer.concat([nonce, body, cipher.getAuthTag()]);
}

/** Sealed bytes to board; throws when the key is wrong or the bytes were changed. */
export function openBoard(key: Buffer, sealed: Buffer): Board {
	if (sealed.length < 28) throw new Error("frame too short");
	const decipher = createDecipheriv("aes-256-gcm", key, sealed.subarray(0, 12));
	decipher.setAAD(Buffer.from("b"));
	decipher.setAuthTag(sealed.subarray(sealed.length - 16));
	const plain = Buffer.concat([decipher.update(sealed.subarray(12, sealed.length - 16)), decipher.final()]);
	// Wire input from the mailbox: fill what an older writer may have left out.
	const board = JSON.parse(gunzipSync(plain).toString("utf8")) as Partial<Board>;
	return { hosts: board.hosts ?? {}, devices: board.devices ?? {}, ...(board.phone ? { phone: board.phone } : {}) };
}

const HOST_GONE_MS = 30 * 60_000;
const DEVICE_GONE_MS = 10 * 60_000;

/** Drops slots whose owners stopped writing (closed windows, PCs that left without saying so). */
export function prune(board: Board, now: number): void {
	for (const [id, slot] of Object.entries(board.hosts)) if (now - slot.seen > HOST_GONE_MS) delete board.hosts[id];
	for (const [id, slot] of Object.entries(board.devices))
		if (now - slot.seen > DEVICE_GONE_MS) delete board.devices[id];
}

/** Random id, hex. */
export function randomId(bytes = 6): string {
	return randomBytes(bytes).toString("hex");
}
