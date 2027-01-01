// Frames of the remote-control mailbox: what a device asks and what the host answers, sealed for Telegram.
//
// A frame is JSON, gzipped, then AES-256-GCM with a 12-byte random nonce; the authenticated data is the
// single letter of its side ("q" from a device, "a" from the host), so a question can never pass as an answer.
// Bytes: nonce + ciphertext + 16-byte tag.

import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";

export type Side = "q" | "a";

/** What a device may ask. Nothing else is accepted: no shell, no paths. */
export type Action = "hello" | "prompt" | "stop" | "status" | "history";

export interface Request {
	/** Random id; the host runs each id once. */
	k: string;
	/** Device time in ms. */
	t: number;
	m: Action;
	b?: string;
}

export interface Question {
	f: string;
	/** Device id, also written in clear at the start of the caption. */
	d: string;
	reqs: Request[];
}

export interface Result {
	/** Device the result is for. */
	d: string;
	k: string;
	s: number;
	b?: string;
}

/** One exchange in the host window: a user message and what the agent did about it. */
export interface Turn {
	id: string;
	/** Who sent it: "host", or a device name. */
	from: string;
	user: string;
	text: string;
	tools: string[];
	done: boolean;
}

export interface Answer {
	f: string;
	/** Host time in ms. */
	t: number;
	res: Result[];
	busy: boolean;
	/** The last few turns, newest last; the live one grows between answers. */
	turns: Turn[];
	/** Shown on attach: folder, model, session name. */
	info?: string;
}

function sealBytes(key: Buffer, side: Side, plain: Buffer): Buffer {
	const nonce = randomBytes(12);
	const cipher = createCipheriv("aes-256-gcm", key, nonce);
	cipher.setAAD(Buffer.from(side));
	const body = Buffer.concat([cipher.update(plain), cipher.final()]);
	return Buffer.concat([nonce, body, cipher.getAuthTag()]);
}

function openBytes(key: Buffer, side: Side, sealed: Buffer): Buffer {
	if (sealed.length < 28) throw new Error("frame too short");
	const decipher = createDecipheriv("aes-256-gcm", key, sealed.subarray(0, 12));
	decipher.setAAD(Buffer.from(side));
	decipher.setAuthTag(sealed.subarray(sealed.length - 16));
	return Buffer.concat([decipher.update(sealed.subarray(12, sealed.length - 16)), decipher.final()]);
}

/** Frame to sealed bytes. */
export function sealFrame(key: Buffer, side: Side, frame: Question | Answer): Buffer {
	return sealBytes(key, side, gzipSync(JSON.stringify(frame)));
}

/** Sealed bytes to frame; throws when the key or side is wrong or the bytes were changed. */
export function openFrame<T extends Question | Answer>(key: Buffer, side: Side, sealed: Buffer): T {
	return JSON.parse(gunzipSync(openBytes(key, side, sealed)).toString("utf8")) as T;
}

/** Random id, hex. */
export function randomId(bytes = 6): string {
	return randomBytes(bytes).toString("hex");
}

// Pairing: the secrets travel through the private GitHub repo, sealed with a key made from an 8-digit code.

export interface Secrets {
	token: string;
	chatId: number;
	/** AES key, base64. */
	key: string;
}

export interface PairingBox {
	v: 1;
	salt: string;
	box: string;
	expires: number;
}

const SCRYPT = { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

function codeKey(code: string, salt: Buffer): Buffer {
	return scryptSync(code, salt, 32, SCRYPT);
}

export function sealPairing(code: string, secrets: Secrets, hours = 24): PairingBox {
	const salt = randomBytes(16);
	const box = sealBytes(codeKey(code, salt), "q", Buffer.from(JSON.stringify(secrets)));
	return { v: 1, salt: salt.toString("base64"), box: box.toString("base64"), expires: Date.now() + hours * 3_600_000 };
}

/** The secrets, or undefined for a wrong code. Throws when the box has expired. */
export function openPairing(code: string, pairing: PairingBox): Secrets | undefined {
	if (Date.now() > pairing.expires) throw new Error("This pairing code has expired. Make a new one on the host.");
	try {
		const plain = openBytes(
			codeKey(code, Buffer.from(pairing.salt, "base64")),
			"q",
			Buffer.from(pairing.box, "base64"),
		);
		return JSON.parse(plain.toString("utf8")) as Secrets;
	} catch {
		return undefined;
	}
}

/** Digits from a random source, for pairing and confirm codes. */
export function randomDigits(count: number): string {
	let out = "";
	for (const byte of randomBytes(count * 2)) {
		if (out.length === count) break;
		if (byte < 250) out += String(byte % 10);
	}
	while (out.length < count) out += String(randomBytes(1)[0] % 10);
	return out;
}
