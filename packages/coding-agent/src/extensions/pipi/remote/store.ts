// Remote-control settings in ~/.pipi/remote.json. The bot token and AES key are sealed (DPAPI on Windows) and
// opened in memory only; elsewhere the file is readable by its owner only.

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { seal, unseal } from "../web/secrets.ts";
import type { Secrets } from "./frame.ts";

function pipiDir(): string {
	return process.env.PIPI_DIR?.trim() || path.join(os.homedir(), ".pipi");
}

export interface Device {
	id: string;
	name: string;
	added: string;
}

export interface RemoteFile {
	/** Sealed bot token. */
	token?: string;
	chatId?: number;
	/** Sealed AES key, base64. */
	key?: string;
	botName?: string;
	/** This PC as a device: its id and name. */
	deviceId?: string;
	deviceName?: string;
	/** Devices this PC, as host, accepts. */
	devices?: Device[];
	/** Private GitHub repo the pairing box goes through. */
	pairRepo?: string;
}

export function remoteFile(): string {
	return path.join(pipiDir(), "remote.json");
}

export function readRemote(): RemoteFile {
	try {
		return JSON.parse(readFileSync(remoteFile(), "utf8")) as RemoteFile;
	} catch {
		return {};
	}
}

export function writeRemote(data: RemoteFile): void {
	const file = remoteFile();
	mkdirSync(path.dirname(file), { recursive: true });
	writeFileSync(file, `${JSON.stringify(data, null, "\t")}\n`, { encoding: "utf8", mode: 0o600 });
	if (process.platform !== "win32") chmodSync(file, 0o600);
}

export function saveSecrets(data: RemoteFile, secrets: Secrets): RemoteFile {
	const next = { ...data, token: seal(secrets.token), chatId: secrets.chatId, key: seal(secrets.key) };
	writeRemote(next);
	return next;
}

/** The unsealed secrets, or undefined before setup. */
export function loadSecrets(data = readRemote()): Secrets | undefined {
	if (!data.token || !data.key || data.chatId === undefined) return undefined;
	return { token: unseal(data.token), chatId: data.chatId, key: unseal(data.key) };
}

/** Action ids already run, with when; kept a day so a repeat gets 409 even after a restart. */
export class SeenStore {
	private readonly file = path.join(pipiDir(), "remote-seen.json");
	private seen: Record<string, number>;

	constructor() {
		this.seen = {};
		if (existsSync(this.file)) {
			try {
				this.seen = JSON.parse(readFileSync(this.file, "utf8")) as Record<string, number>;
			} catch {
				this.seen = {};
			}
		}
	}

	has(id: string): boolean {
		return id in this.seen;
	}

	/** Saved to disk before the action runs. */
	add(id: string, now = Date.now()): void {
		this.seen[id] = now;
		for (const [key, time] of Object.entries(this.seen)) if (now - time > 86_400_000) delete this.seen[key];
		mkdirSync(path.dirname(this.file), { recursive: true });
		writeFileSync(this.file, JSON.stringify(this.seen), "utf8");
	}
}
