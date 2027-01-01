// The phone side: you chat with the bot in Telegram (app, web or desktop) and the chat you picked answers.
//
// The shared window the phone controls is the one reading the bot's incoming messages (getUpdates; only one
// reader at a time, so the board says which window it is). Its replies are sent as ordinary bot messages.
// Setup also leaves the chat id in the bot's short description, sealed with the board key, so the next PC
// finds the chat even after the reading window took the messages that would have shown it.

import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import type { Telegram } from "./mailbox.ts";

/** A message or button press from the owner's chat. */
export type PhoneEvent =
	| { kind: "text"; id: number; text: string /** When it was sent, ms. */; date?: number }
	| { kind: "pick"; id: number; to: string; callbackId: string };

interface Update {
	update_id: number;
	message?: { chat: { id: number }; text?: string; date?: number };
	callback_query?: { id: string; data?: string; message?: { chat: { id: number } } };
}

/** Telegram allows 4096 characters a message. */
const MESSAGE_MAX = 4000;

/** New messages and button presses from `chatId` after `offset`; the next offset comes back with them. */
export async function readPhone(
	tg: Telegram,
	chatId: number,
	offset: number,
): Promise<{ events: PhoneEvent[]; offset: number }> {
	const updates = await tg.call<Update[]>("getUpdates", {
		offset,
		timeout: 0,
		allowed_updates: ["message", "callback_query"],
	});
	const events: PhoneEvent[] = [];
	let next = offset;
	for (const update of updates) {
		next = Math.max(next, update.update_id + 1);
		// Anyone can write to a bot: only the owner's chat counts.
		if (update.message?.chat.id === chatId && update.message.text)
			events.push({
				kind: "text",
				id: update.update_id,
				text: update.message.text,
				...(update.message.date ? { date: update.message.date * 1000 } : {}),
			});
		const query = update.callback_query;
		if (query?.message?.chat.id === chatId && query.data?.startsWith("to:"))
			events.push({ kind: "pick", id: update.update_id, to: query.data.slice(3), callbackId: query.id });
	}
	return { events, offset: next };
}

/** Sends text to the chat, split to fit, as plain text (a reply's Markdown is shown as it is). */
export async function sendPhone(tg: Telegram, chatId: number, text: string): Promise<void> {
	const body = text || "(empty)";
	for (let start = 0; start < body.length; start += MESSAGE_MAX)
		await tg.call("sendMessage", { chat_id: chatId, text: body.slice(start, start + MESSAGE_MAX) });
}

/** The list of shared chats as buttons. */
export async function sendPicker(tg: Telegram, chatId: number, chats: { id: string; label: string }[]): Promise<void> {
	if (!chats.length) {
		await sendPhone(tg, chatId, "No shared chats. In a pipi window: /remote → Share this chat.");
		return;
	}
	await tg.call("sendMessage", {
		chat_id: chatId,
		text: "Which chat?",
		reply_markup: {
			inline_keyboard: chats.map((chat) => [{ text: chat.label.slice(0, 60), callback_data: `to:${chat.id}` }]),
		},
	});
}

export async function answerPick(tg: Telegram, callbackId: string, text: string): Promise<void> {
	await tg.call("answerCallbackQuery", { callback_query_id: callbackId, text });
}

export async function showTyping(tg: Telegram, chatId: number): Promise<void> {
	await tg.call("sendChatAction", { chat_id: chatId, action: "typing" });
}

const BEACON = "pipi ";

/** Leaves the chat id in the bot's short description, sealed, and sets the bot's command list. */
export async function saveBeacon(tg: Telegram, key: Buffer, chatId: number): Promise<void> {
	const nonce = randomBytes(12);
	const cipher = createCipheriv("aes-256-gcm", key, nonce);
	cipher.setAAD(Buffer.from("c"));
	const body = Buffer.concat([cipher.update(String(chatId)), cipher.final()]);
	const sealed = Buffer.concat([nonce, body, cipher.getAuthTag()]).toString("base64url");
	await tg.call("setMyShortDescription", { short_description: `${BEACON}${sealed}` });
	await tg.call("setMyCommands", {
		commands: [
			{ command: "chats", description: "Pick a shared pipi chat" },
			{ command: "stop", description: "Stop its turn" },
			{ command: "update", description: "Update pipi on that PC" },
		],
	});
}

/** The chat id a setup left in the bot's short description, if any. */
export async function readBeacon(tg: Telegram, key: Buffer): Promise<number | undefined> {
	const { short_description: text = "" } = await tg.call<{ short_description?: string }>("getMyShortDescription");
	if (!text.startsWith(BEACON)) return undefined;
	try {
		const bytes = Buffer.from(text.slice(BEACON.length), "base64url");
		const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12));
		decipher.setAAD(Buffer.from("c"));
		decipher.setAuthTag(bytes.subarray(bytes.length - 16));
		const plain = Buffer.concat([decipher.update(bytes.subarray(12, bytes.length - 16)), decipher.final()]);
		const chatId = Number(plain.toString("utf8"));
		return Number.isFinite(chatId) ? chatId : undefined;
	} catch {
		return undefined;
	}
}
