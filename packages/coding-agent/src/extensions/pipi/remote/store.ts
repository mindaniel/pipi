// Remote-control settings in ~/.pipi/remote.json: the bot token (sealed with DPAPI on Windows, opened in memory
// only; elsewhere the file is readable by its owner only) and the chat the mailbox is in.

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { seal, unseal } from "../web/secrets.ts";

export function pipiDir(): string {
	return process.env.PIPI_DIR?.trim() || path.join(os.homedir(), ".pipi");
}

export interface RemoteFile {
	/** Sealed bot token. */
	token?: string;
	chatId?: number;
	botName?: string;
	/** This PC's id when attached to a shared window. */
	deviceId?: string;
	/** What each chat (by its session file) had on when last used; opening the chat turns it on again. */
	chats?: Record<string, ChatRemote>;
}

/** A chat's remote setting: shared under its board id, or controlling another PC's chat. */
export type ChatRemote = { kind: "share"; id: string } | { kind: "control"; host: string; name: string };

export interface Bot {
	token: string;
	chatId: number;
	botName: string;
}

function remoteFile(): string {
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

/** Saves the bot, sealed. */
export function saveBot(bot: Bot): void {
	writeRemote({ ...readRemote(), token: seal(bot.token), chatId: bot.chatId, botName: bot.botName });
}

/** The bot with its token unsealed, or undefined before setup. */
export function loadBot(data = readRemote()): Bot | undefined {
	if (!data.token || data.chatId === undefined) return undefined;
	return { token: unseal(data.token), chatId: data.chatId, botName: data.botName ?? "" };
}

/** The remote setting kept for a chat's session file. */
export function chatRemote(sessionFile: string | undefined): ChatRemote | undefined {
	return sessionFile ? readRemote().chats?.[sessionFile] : undefined;
}

/** Keeps (or with undefined, forgets) a chat's remote setting; chats whose file is gone are dropped. */
export function setChatRemote(sessionFile: string | undefined, value: ChatRemote | undefined): void {
	if (!sessionFile) return;
	const data = readRemote();
	const chats: Record<string, ChatRemote> = {};
	for (const [file, kept] of Object.entries(data.chats ?? {}))
		if (file !== sessionFile && existsSync(file)) chats[file] = kept;
	if (value) chats[sessionFile] = value;
	writeRemote({ ...data, chats });
}

/** Action ids already run, with when; kept a day so a repeat is not run again, even after a restart. */
export class SeenStore {
	private readonly file = path.join(pipiDir(), "remote-seen.json");
	private seen: Record<string, number> = {};

	constructor() {
		if (!existsSync(this.file)) return;
		try {
			this.seen = JSON.parse(readFileSync(this.file, "utf8")) as Record<string, number>;
		} catch {
			this.seen = {};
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
