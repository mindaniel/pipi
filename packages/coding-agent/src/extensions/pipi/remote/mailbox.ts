// The mailbox: one pinned document message in the owner's private chat with the bot, holding the board
// (frame.ts). Every side reads it and edits it; nobody connects to anybody, all only call api.telegram.org.
//
// Caption "b <base64>" holds the sealed board; a board longer than fits in a caption goes into the attached
// file as raw bytes, and the caption says "b file <hex>". Telegram does not deliver a bot's own messages through
// getUpdates, so every side reads the pinned message with getChat.
//
// Never log a Telegram URL or error with one: it holds the token.

import { type Board, emptyBoard, openBoard, randomId, sealBoard } from "./frame.ts";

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

	/** The newest private chat that wrote to the bot (pressing Start counts), for setup. */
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

/** One side's view of the mailbox. */
export class Mailbox {
	readonly tg: Telegram;
	readonly chatId: number;
	/** The board key; files are sealed with it too. */
	readonly key: Buffer;
	private messageId: number | undefined;
	private lastSignature = "";
	/** The board as last read or written. */
	board: Board = emptyBoard();

	constructor(tg: Telegram, chatId: number, key: Buffer) {
		this.tg = tg;
		this.chatId = chatId;
		this.key = key;
	}

	/**
	 * Reads the board; true when it changed since the last read. A board sealed with another key (another
	 * bot's, or broken) reads as empty, so the next write replaces it.
	 */
	async read(): Promise<boolean> {
		const chat = await this.tg.call<{ pinned_message?: TgMessage }>("getChat", { chat_id: this.chatId });
		const pinned = chat.pinned_message;
		const caption = pinned?.caption ?? "";
		const signature = pinned?.document ? `${pinned.message_id}|${pinned.document.file_unique_id}|${caption}` : "none";
		this.messageId = pinned?.document ? pinned.message_id : undefined;
		if (signature === this.lastSignature) return false;
		const parts = caption.split(" ");
		let board = emptyBoard();
		if (pinned?.document && parts[0] === "b" && parts[1]) {
			const bytes =
				parts[1] === "file" ? await this.tg.download(pinned.document.file_id) : Buffer.from(parts[1], "base64");
			try {
				board = openBoard(this.key, bytes);
			} catch {
				// Not ours; replaced on the next write.
			}
		}
		this.lastSignature = signature;
		this.board = board;
		return true;
	}

	/** Puts the board in the mailbox, making (and pinning) the message when there is none. */
	async write(board: Board): Promise<void> {
		const sealed = sealBoard(this.key, board);
		const inline = `b ${sealed.toString("base64")}`;
		const caption = inline.length <= CAPTION_MAX ? inline : `b file ${randomId(8)}`;
		const file = inline.length <= CAPTION_MAX ? undefined : sealed;
		this.board = board;
		if (this.messageId !== undefined) {
			try {
				await this.edit(this.messageId, caption, file);
				// Read back, our own write is news to nobody but harmless: it reads the same.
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
