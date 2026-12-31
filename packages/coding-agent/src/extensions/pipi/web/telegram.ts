// Telegram remote control: messages from your chat with the bot go to this pipi session as prompts, and
// each finished reply is sent back. `/stop` from Telegram stops the running turn.
//
// The bot token and chat id come from ~/.pipi/telegram.json ({ "botToken", "chatId", "autostart" }), or from
// clinemin's saved Telegram setup when that file does not exist. Only messages from that one chat are used.
// Started with /telegram on, `pipi --telegram`, or at session start when autostart is true.

import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "../../../core/extensions/types.ts";
import { unseal } from "./secrets.ts";

const PIPI_CONFIG = path.join(os.homedir(), ".pipi", "telegram.json");
const CLINEMIN_DB = path.join(os.homedir(), ".cline", "data", "db", "connectors.db");
const MAX_MESSAGE_CHARS = 4000;

interface TelegramConfig {
	botToken: string;
	chatId: string;
	autostart: boolean;
}

/** The saved setup, or undefined when there is none. Never logged: it holds the bot token. */
function loadConfig(onlyIfAutostart = false): TelegramConfig | undefined {
	let values: Record<string, unknown> | undefined;
	if (existsSync(PIPI_CONFIG)) {
		values = JSON.parse(readFileSync(PIPI_CONFIG, "utf8")) as Record<string, unknown>;
	} else if (existsSync(CLINEMIN_DB)) {
		// Loaded here, not imported: node:sqlite costs startup time and may print an experimental warning.
		const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
		const db = new DatabaseSync(CLINEMIN_DB, { readOnly: true });
		try {
			const row = db.prepare("select values_json from connector_configs where channel = 'telegram'").get() as
				| { values_json?: string }
				| undefined;
			values = row?.values_json ? (JSON.parse(row.values_json) as Record<string, unknown>) : undefined;
		} finally {
			db.close();
		}
	}
	const autostart = values?.autostart === true || values?.autostart === "true";
	// Unsealing starts PowerShell (~0.3 s): skip it on a normal start when the bot would not run anyway.
	if (onlyIfAutostart && !autostart) return undefined;
	const botToken = typeof values?.botToken === "string" ? unseal(values.botToken.trim()) : "";
	const chatId = values?.chatId === undefined ? "" : String(values.chatId).trim();
	if (!botToken || !chatId) return undefined;
	return { botToken, chatId, autostart };
}

/** Registers /telegram and --telegram. */
export function registerTelegram(pi: ExtensionAPI): void {
	let bot: TelegramBot | undefined;
	pi.registerFlag("telegram", {
		description: "Answer messages from your Telegram bot in this session",
		type: "boolean",
	});

	pi.on("session_start", async (_event, ctx) => {
		if (bot) return;
		const wanted = pi.getFlag("telegram") === true;
		// Reading the setup touches a database file: only do it when Telegram may be wanted at all.
		if (!wanted && !existsSync(PIPI_CONFIG) && !existsSync(CLINEMIN_DB)) return;
		const config = loadConfig(!wanted);
		if (config && (wanted || config.autostart)) bot = startBot(pi, config, ctx);
	});
	pi.on("session_shutdown", async () => {
		bot?.stop();
		bot = undefined;
	});
	pi.on("agent_end", async (event) => {
		if (!bot?.awaitingReply) return;
		bot.awaitingReply = false;
		const texts: string[] = [];
		for (const message of event.messages) {
			if (message.role !== "assistant") continue;
			for (const part of message.content) if (part.type === "text" && part.text.trim()) texts.push(part.text.trim());
		}
		await bot.send(texts.at(-1) ?? "(no reply)");
	});

	pi.registerCommand("telegram", {
		description: "Telegram remote control: on, off or status",
		handler: async (args, ctx) => {
			const word = args.trim().toLowerCase();
			if (word === "off") {
				bot?.stop();
				bot = undefined;
				ctx.ui.notify("Telegram off.", "info");
				return;
			}
			if (word === "on" && !bot) {
				const config = loadConfig();
				if (!config) {
					ctx.ui.notify(
						`No Telegram setup. Put { "botToken": "...", "chatId": "..." } in ${PIPI_CONFIG}.`,
						"warning",
					);
					return;
				}
				bot = startBot(pi, config, ctx);
				return;
			}
			ctx.ui.notify(
				bot ? "Telegram on: messages to your bot come here." : "Telegram off. /telegram on starts it.",
				"info",
			);
		},
	});
}

function startBot(pi: ExtensionAPI, config: TelegramConfig, ctx: ExtensionContext): TelegramBot {
	const bot = new TelegramBot(config, (text) => {
		if (/^\/stop$/i.test(text.trim())) {
			ctx.abort();
			void bot.send("Stopped.");
			return;
		}
		bot.awaitingReply = true;
		if (ctx.isIdle()) pi.sendUserMessage(text);
		else pi.sendUserMessage(text, { deliverAs: "followUp" });
	});
	void bot.run();
	ctx.ui.notify("Telegram on: messages to your bot come here.", "info");
	return bot;
}

class TelegramBot {
	awaitingReply = false;
	private readonly config: TelegramConfig;
	private readonly onMessage: (text: string) => void;
	private stopped = false;
	private offset = 0;
	private readonly controller = new AbortController();

	constructor(config: TelegramConfig, onMessage: (text: string) => void) {
		this.config = config;
		this.onMessage = onMessage;
	}

	stop(): void {
		this.stopped = true;
		this.controller.abort();
	}

	private api(method: string): string {
		// Telegram's Bot API takes the bot's own token in the path; it never leaves this request.
		return `https://api.telegram.org/bot${this.config.botToken}/${method}`;
	}

	/** Long-polls for messages from the configured chat. */
	async run(): Promise<void> {
		while (!this.stopped) {
			try {
				const res = await fetch(this.api("getUpdates"), {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ offset: this.offset, timeout: 30, allowed_updates: ["message"] }),
					signal: this.controller.signal,
				});
				const data = (await res.json()) as {
					ok: boolean;
					result?: { update_id: number; message?: { chat: { id: number }; text?: string } }[];
				};
				for (const update of data.result ?? []) {
					this.offset = update.update_id + 1;
					const message = update.message;
					if (message?.text && String(message.chat.id) === this.config.chatId) this.onMessage(message.text);
				}
			} catch {
				if (this.stopped) return;
				await new Promise((resolve) => setTimeout(resolve, 10_000));
			}
		}
	}

	/** Sends text to the configured chat, split at Telegram's message size limit. */
	async send(text: string): Promise<void> {
		for (let rest = text; rest.length > 0; rest = rest.slice(MAX_MESSAGE_CHARS)) {
			await fetch(this.api("sendMessage"), {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ chat_id: this.config.chatId, text: rest.slice(0, MAX_MESSAGE_CHARS) }),
			}).catch(() => undefined);
		}
	}
}
