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
	/** Sender's time in ms when it began uploading the files. */
	u?: number;
}

export interface Result {
	/** Device the result is for. */
	d: string;
	k: string;
	s: number;
	b?: string;
}

/**
 * When a turn's message travelled, ms: `up` and `sent` by the sender's clock, the rest by the shared window's.
 * Typed in that window: only start and end.
 */
export interface Times {
	/** Sender began uploading the files. */
	up?: number;
	/** Sender sent the message. */
	sent?: number;
	/** The shared window read it. */
	got?: number;
	/** The agent got it (files fetched). */
	start: number;
	/** The agent finished. */
	end?: number;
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
	/** Missing from older windows. */
	at?: Times;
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

/** 10:02:01 on this machine's clock. */
export function clock(ms: number): string {
	return new Date(ms).toTimeString().slice(0, 8);
}

/** 850 ms, 12s, 3m05s. */
export function duration(ms: number): string {
	if (ms < 1000) return `${Math.max(0, Math.round(ms))} ms`;
	const s = Math.round(ms / 1000);
	return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s`;
}

/** The user message's times: "sent 10:02:01 (upload 35s) · received 10:02:40 (+2s) · files fetched in 12s". */
export function sentLine(at: Times | undefined): string {
	if (!at) return "";
	if (at.sent === undefined) return `sent ${clock(at.start)}`;
	const parts = [`sent ${clock(at.sent)}${at.up !== undefined ? ` (upload ${duration(at.sent - at.up)})` : ""}`];
	if (at.got !== undefined) {
		// The two clocks differ by a little: a gap below zero says nothing.
		const lag = at.got - at.sent;
		parts.push(`received ${clock(at.got)}${lag >= 0 ? ` (+${duration(lag)})` : ""}`);
		if (at.start - at.got >= 1000) parts.push(`files fetched in ${duration(at.start - at.got)}`);
	}
	return parts.join(" · ");
}

/** The reply's times: "done 10:03:10 (took 30s)", and when it showed up here. */
export function doneLine(at: Times | undefined, seenHere?: number): string {
	if (!at?.end) return "";
	const here = seenHere !== undefined ? ` · here ${clock(seenHere)}` : "";
	return `done ${clock(at.end)} (took ${duration(at.end - at.start)})${here}`;
}
