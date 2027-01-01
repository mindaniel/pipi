// The mailbox: one pinned document message in the owner's private chat with the bot. Devices and the host
// take turns editing it; nobody connects to anybody, and both only call api.telegram.org.
//
// Caption "q <device> <base64>" is a question from a device, "a <base64>" the host's answer. A frame longer
// than fits in a caption goes into the attached file as raw bytes, and the caption says "q <device> file <hex>"
// or "a file <hex>". Telegram does not deliver a bot's own messages through getUpdates, so both sides read the
// pinned message with getChat.
//
// Never log a Telegram URL or error with one: it holds the token.

import { type Answer, openFrame, type Question, randomId, type Side, sealFrame } from "./frame.ts";

const CAPTION_MAX = 1000;
const API = "https://api.telegram.org";

export class TelegramError extends Error {
	readonly code: number;
	constructor(message: string, code: number) {
		super(message);
		this.code = code;
	}
}

interface TgMessage {
	message_id: number;
	caption?: string;
	document?: { file_id: string; file_unique_id: string };
	chat?: { id: number; type?: string };
	from?: { id: number; first_name?: string; username?: string };
	text?: string;
}

/** The few Bot API calls the mailbox needs. `fetchImpl` is replaced in tests. */
export class Telegram {
	private readonly token: string;
	private readonly fetchImpl: typeof fetch;
	constructor(token: string, fetchImpl: typeof fetch = fetch) {
		this.token = token;
		this.fetchImpl = fetchImpl;
	}

	async call<T>(method: string, params: Record<string, unknown> | FormData = {}, signal?: AbortSignal): Promise<T> {
		for (let attempt = 0; ; attempt++) {
			const body = params instanceof FormData ? params : JSON.stringify(params);
			let res: Response;
			try {
				res = await this.fetchImpl(`${API}/bot${this.token}/${method}`, {
					method: "POST",
					body,
					headers: params instanceof FormData ? undefined : { "content-type": "application/json" },
					signal: signal ?? AbortSignal.timeout(30_000),
				});
			} catch (error) {
				// The fetch error can carry the address; say only what failed.
				if (signal?.aborted) throw error;
				throw new TelegramError(`Telegram ${method}: network error`, 0);
			}
			const data = (await res.json().catch(() => ({}))) as {
				ok?: boolean;
				result?: T;
				description?: string;
				error_code?: number;
				parameters?: { retry_after?: number };
			};
			if (data.ok) return data.result as T;
			const code = data.error_code ?? res.status;
			if (code === 429 && attempt < 3) {
				await new Promise((resolve) => setTimeout(resolve, ((data.parameters?.retry_after ?? 3) + 0.5) * 1000));
				continue;
			}
			throw new TelegramError(`Telegram ${method}: ${data.description ?? `HTTP ${res.status}`}`, code);
		}
	}

	async download(fileId: string): Promise<Buffer> {
		const file = await this.call<{ file_path?: string }>("getFile", { file_id: fileId });
		if (!file.file_path) throw new TelegramError("Telegram getFile: no file path", 0);
		let res: Response;
		try {
			res = await this.fetchImpl(`${API}/file/bot${this.token}/${file.file_path}`, {
				signal: AbortSignal.timeout(60_000),
			});
		} catch {
			throw new TelegramError("Telegram file download: network error", 0);
		}
		if (!res.ok) throw new TelegramError(`Telegram file download: HTTP ${res.status}`, res.status);
		return Buffer.from(await res.arrayBuffer());
	}

	getMe(): Promise<{ id: number; username?: string }> {
		return this.call("getMe");
	}

	/** The newest private chat that wrote to the bot, for setup (pressing Start). */
	async findOwnerChat(): Promise<{ chatId: number; name: string } | undefined> {
		const updates = await this.call<{ update_id: number; message?: TgMessage }[]>("getUpdates", { timeout: 0 });
		for (const update of [...updates].reverse()) {
			const chat = update.message?.chat;
			if (chat && chat.type === "private")
				return { chatId: chat.id, name: update.message?.from?.username ?? update.message?.from?.first_name ?? "" };
		}
		return undefined;
	}
}

export type Incoming = { side: "q"; device: string; frame: Question } | { side: "a"; frame: Answer } | { side: "none" };

/** One side's view of the mailbox. */
export class Mailbox {
	private messageId: number | undefined;
	private lastSignature = "";

	readonly tg: Telegram;
	readonly chatId: number;
	private readonly key: Buffer;
	constructor(tg: Telegram, chatId: number, key: Buffer) {
		this.tg = tg;
		this.chatId = chatId;
		this.key = key;
	}

	/**
	 * The mailbox frame if it changed since the last read; undefined when unchanged. A frame sealed with
	 * another key (or broken) reads as none, so a stranger's edit is ignored.
	 */
	async read(): Promise<Incoming | undefined> {
		const chat = await this.tg.call<{ pinned_message?: TgMessage }>("getChat", { chat_id: this.chatId });
		const pinned = chat.pinned_message;
		if (!pinned?.document) {
			this.messageId = undefined;
			if (this.lastSignature === "none") return undefined;
			this.lastSignature = "none";
			return { side: "none" };
		}
		this.messageId = pinned.message_id;
		const caption = pinned.caption ?? "";
		const signature = `${pinned.message_id}|${pinned.document.file_unique_id}|${caption}`;
		if (signature === this.lastSignature) return undefined;
		this.lastSignature = signature;
		const parts = caption.split(" ");
		const side = parts[0];
		try {
			if (side === "q" && parts.length >= 3) {
				const bytes = await this.payload(parts.slice(2), pinned.document.file_id);
				const frame = openFrame<Question>(this.key, "q", bytes);
				if (frame.d !== parts[1]) return { side: "none" };
				return { side: "q", device: parts[1], frame };
			}
			if (side === "a" && parts.length >= 2) {
				const bytes = await this.payload(parts.slice(1), pinned.document.file_id);
				return { side: "a", frame: openFrame<Answer>(this.key, "a", bytes) };
			}
		} catch (error) {
			if (error instanceof TelegramError) {
				this.lastSignature = "";
				throw error;
			}
		}
		return { side: "none" };
	}

	private payload(rest: string[], fileId: string): Promise<Buffer> | Buffer {
		if (rest[0] === "file") return this.tg.download(fileId);
		return Buffer.from(rest[0], "base64");
	}

	/** Puts a frame in the mailbox, making (and pinning) the message when there is none. */
	async write(side: Side, frame: Question | Answer, device?: string): Promise<void> {
		const sealed = sealFrame(this.key, side, frame);
		const head = side === "q" ? `q ${device}` : "a";
		const inline = `${head} ${sealed.toString("base64")}`;
		const caption = inline.length <= CAPTION_MAX ? inline : `${head} file ${randomId(8)}`;
		const file = inline.length <= CAPTION_MAX ? undefined : sealed;
		if (this.messageId === undefined) await this.read().catch(() => undefined);
		if (this.messageId !== undefined) {
			try {
				await this.edit(this.messageId, caption, file);
				// Our own write is not news when read back.
				this.lastSignature = "";
				return;
			} catch (error) {
				if (
					!(error instanceof TelegramError) ||
					!/not found|can't be edited|MESSAGE_ID_INVALID/i.test(error.message)
				)
					throw error;
			}
		}
		const form = new FormData();
		form.set("chat_id", String(this.chatId));
		form.set("caption", caption);
		form.set("disable_notification", "true");
		form.set("document", new Blob([new Uint8Array(file ?? Buffer.from("pipi"))]), "mailbox.bin");
		const sent = await this.tg.call<TgMessage>("sendDocument", form);
		await this.tg.call("pinChatMessage", {
			chat_id: this.chatId,
			message_id: sent.message_id,
			disable_notification: true,
		});
		this.messageId = sent.message_id;
		this.lastSignature = "";
	}

	private async edit(messageId: number, caption: string, file: Buffer | undefined): Promise<void> {
		try {
			if (!file) {
				await this.tg.call("editMessageCaption", { chat_id: this.chatId, message_id: messageId, caption });
				return;
			}
			const form = new FormData();
			form.set("chat_id", String(this.chatId));
			form.set("message_id", String(messageId));
			form.set("media", JSON.stringify({ type: "document", media: "attach://frame", caption }));
			form.set("frame", new Blob([new Uint8Array(file)]), "frame.bin");
			await this.tg.call("editMessageMedia", form);
		} catch (error) {
			if (error instanceof TelegramError && /not modified/i.test(error.message)) return;
			throw error;
		}
	}
}
