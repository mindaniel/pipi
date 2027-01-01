// Remote control of this window from other PCs (`pipi attach` there), through a Telegram bot's pinned message.
// Its menu lives in the /phone box; `pipi --remote` turns it on at start.

import { randomBytes } from "node:crypto";
import { Text } from "@earendil-works/pi-tui";
import type { ExtensionAPI, ExtensionContext } from "../../../core/extensions/types.ts";
import { randomDigits } from "./frame.ts";
import { RemoteHost } from "./host.ts";
import { Telegram } from "./mailbox.ts";
import { defaultPairRepo, githubToken, publishPairing } from "./pairing.ts";
import { loadSecrets, readRemote, saveSecrets, writeRemote } from "./store.ts";

const PAIR_WIDGET = "remote-pair";

// Kept across /new and /resume, like the phone bridge.
let host: RemoteHost | undefined;

export function registerRemote(pi: ExtensionAPI): void {
	pi.registerFlag("remote", { description: "Let other PCs control this window (pipi attach)", type: "boolean" });
	pi.on("session_start", async (_event, ctx) => {
		if (host) {
			host.pi = pi;
			host.ctx = ctx;
		} else if (pi.getFlag("remote") === true) start(pi, ctx);
	});
	pi.on("session_shutdown", async (event) => {
		if (event.reason === "quit" || event.reason === "reload") {
			host?.stop();
			host = undefined;
		} else if (host) host.ctx = undefined;
	});
	pi.on("input", async (event) => {
		host?.onInput(event.text);
	});
	pi.on("message_update", async (event) => host?.onMessageUpdate(event.message));
	pi.on("message_end", async (event) => host?.onMessageEnd(event.message));
	pi.on("tool_execution_start", async (event) => {
		if (!event.parentToolCallId) host?.onToolStart(event.toolName, event.args);
	});
	pi.on("agent_end", async () => host?.onAgentEnd());
}

function start(pi: ExtensionAPI, ctx: ExtensionContext): boolean {
	try {
		host = new RemoteHost({ pi, ctx });
	} catch (error) {
		ctx.ui.notify(`Remote control: ${error instanceof Error ? error.message : String(error)}`, "error");
		return false;
	}
	void host.run();
	ctx.ui.notify("Remote control on. On another PC run: pipi attach", "info");
	return true;
}

/** The line shown in the /phone box. */
export function remoteLabel(): string {
	const data = readRemote();
	if (!data.token) return "Remote control from other PCs: not set up";
	const count = data.devices?.length ?? 0;
	return `Remote control from other PCs: ${host ? "on" : "off"} (${count} device${count === 1 ? "" : "s"})`;
}

/** The remote-control part of the /phone box. */
export async function remoteMenu(pi: ExtensionAPI, ctx: ExtensionContext): Promise<void> {
	ctx.ui.setWidget(PAIR_WIDGET, undefined);
	for (;;) {
		const data = readRemote();
		const ready = !!data.token;
		const TOGGLE = host ? "Turn remote control off" : "Turn remote control on";
		const SETUP = ready ? `Change the Telegram bot (now @${data.botName ?? "?"})` : "Set up the Telegram bot";
		const ADD = "Add a device (pairing code)";
		const removes = (data.devices ?? []).map((device) => `Remove device: ${device.name} (${device.id})`);
		const picked = await ctx.ui.select(remoteLabel(), ready ? [TOGGLE, ADD, ...removes, SETUP] : [SETUP]);
		if (picked === undefined) return;
		if (picked === TOGGLE) {
			if (host) {
				host.stop();
				host = undefined;
				ctx.ui.notify("Remote control off.", "info");
			} else start(pi, ctx);
			return;
		}
		if (picked === SETUP) {
			await setupBot(ctx);
			continue;
		}
		if (picked === ADD) {
			await addDevice(pi, ctx);
			return;
		}
		const index = removes.indexOf(picked);
		if (index >= 0) {
			const device = data.devices?.[index];
			if (
				device &&
				(await ctx.ui.confirm("Remove device", `${device.name} will no longer be able to control this PC.`))
			) {
				writeRemote({ ...data, devices: data.devices?.filter((d) => d.id !== device.id) });
			}
		}
	}
}

async function setupBot(ctx: ExtensionContext): Promise<void> {
	const token = (
		await ctx.ui.input(
			"Bot token from @BotFather: make a NEW bot (/newbot), not one another app already uses. It is sealed on this PC.",
			"",
		)
	)?.trim();
	if (!token) return;
	const tg = new Telegram(token);
	let botName: string;
	try {
		botName = (await tg.getMe()).username ?? "your bot";
	} catch (error) {
		ctx.ui.notify(`That token did not work: ${error instanceof Error ? error.message : String(error)}`, "error");
		return;
	}
	const DONE = "Done: I pressed Start in the bot";
	const answer = await ctx.ui.select(`In Telegram open @${botName}, press Start (or send it any message).`, [
		DONE,
		"Cancel",
	]);
	if (answer !== DONE) return;
	const owner = await tg.findOwnerChat().catch(() => undefined);
	if (!owner) {
		ctx.ui.notify(`No message to @${botName} yet. Press Start there, then set up again.`, "error");
		return;
	}
	if (
		!(await ctx.ui.confirm(
			"Use this chat?",
			`The mailbox goes in your private chat with @${botName}${owner.name ? ` (as ${owner.name})` : ""}.`,
		))
	)
		return;
	const data = readRemote();
	// A new bot or key: devices paired before cannot read the new mailbox, so they pair again.
	saveSecrets(
		{ ...data, botName, devices: [] },
		{ token, chatId: owner.chatId, key: randomBytes(32).toString("base64") },
	);
	ctx.ui.notify(`Telegram bot @${botName} set up. Next: Add a device.`, "info");
}

async function addDevice(pi: ExtensionAPI, ctx: ExtensionContext): Promise<void> {
	const data = readRemote();
	const secrets = loadSecrets(data);
	if (!secrets) return;
	const token = githubToken();
	if (!token) {
		ctx.ui.notify("Sign in to GitHub first (gh auth login).", "error");
		return;
	}
	const repo = (
		await ctx.ui.input("Private GitHub repo for the pairing box", data.pairRepo ?? defaultPairRepo() ?? "")
	)?.trim();
	if (!repo) return;
	const code = randomDigits(8);
	try {
		await publishPairing(token, repo, code, secrets);
	} catch (error) {
		ctx.ui.notify(`Pairing: ${error instanceof Error ? error.message : String(error)}`, "error");
		return;
	}
	writeRemote({ ...readRemote(), pairRepo: repo });
	const shown = `${code.slice(0, 4)} ${code.slice(4)}`;
	ctx.ui.setWidget(
		PAIR_WIDGET,
		() =>
			new Text(
				`On the other PC run:  pipi attach\nRepo: ${repo}   Code: ${shown}   (good for 24 hours, once)\nThen allow it here when its code shows up. (/phone hides this)`,
				1,
				0,
			),
	);
	// On, so the new device can connect.
	if (!host) start(pi, ctx);
}
