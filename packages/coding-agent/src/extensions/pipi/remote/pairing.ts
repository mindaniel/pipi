// Pairing through the owner's private GitHub repo: GitHub is the one account on every PC.
//
// The host seals the bot token, chat id and AES key with a key made from an 8-digit code (scrypt) and puts the
// box in the repo as .pipi/pair.json. The other PC, signed in to the same GitHub account, reads it, opens it
// with the code and deletes it. The box lasts 24 hours; 5 wrong codes delete it too.

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { unseal } from "../web/secrets.ts";
import { openPairing, type PairingBox, type Secrets, sealPairing } from "./frame.ts";

const API = "https://api.github.com";
const PAIR_PATH = ".pipi/pair.json";
export const MAX_TRIES = 5;

/** A GitHub token: GH_TOKEN or GITHUB_TOKEN, else the GitHub CLI's, else the phone bridge's sealed one. */
export function githubToken(): string | undefined {
	const env = process.env.GH_TOKEN?.trim() || process.env.GITHUB_TOKEN?.trim();
	if (env) return env;
	const gh = spawnSync("gh", ["auth", "token"], { encoding: "utf8", windowsHide: true });
	if (gh.status === 0 && gh.stdout.trim()) return gh.stdout.trim();
	try {
		const config = JSON.parse(readFileSync(path.join(os.homedir(), ".minh-mobile", "config.json"), "utf8")) as {
			token?: string;
		};
		if (config.token) return unseal(config.token);
	} catch {
		// No phone setup on this PC.
	}
	return undefined;
}

/** The phone bridge's private repo, as a default for pairing. */
export function defaultPairRepo(): string | undefined {
	try {
		return (
			JSON.parse(readFileSync(path.join(os.homedir(), ".minh-mobile", "config.json"), "utf8")) as { repo?: string }
		).repo;
	} catch {
		return undefined;
	}
}

async function gh<T>(
	token: string,
	method: string,
	route: string,
	body?: unknown,
): Promise<{ status: number; data: T }> {
	const res = await fetch(`${API}${route}`, {
		method,
		headers: {
			authorization: `Bearer ${token}`,
			accept: "application/vnd.github+json",
			"user-agent": "pipi",
			...(body ? { "content-type": "application/json" } : {}),
		},
		body: body ? JSON.stringify(body) : undefined,
		signal: AbortSignal.timeout(30_000),
	});
	const data = (await res.json().catch(() => ({}))) as T;
	return { status: res.status, data };
}

async function existing(token: string, repo: string): Promise<{ sha: string; box: PairingBox } | undefined> {
	const got = await gh<{ sha?: string; content?: string }>(token, "GET", `/repos/${repo}/contents/${PAIR_PATH}`);
	if (got.status === 404) return undefined;
	if (got.status !== 200 || !got.data.sha || !got.data.content)
		throw new Error(`GitHub could not read ${repo} (HTTP ${got.status}).`);
	const box = JSON.parse(Buffer.from(got.data.content, "base64").toString("utf8")) as PairingBox;
	return { sha: got.data.sha, box };
}

/** Refuses a repo anyone can read: the box must stay between the owner's own PCs. */
async function checkPrivate(token: string, repo: string): Promise<void> {
	const got = await gh<{ private?: boolean }>(token, "GET", `/repos/${repo}`);
	if (got.status !== 200) throw new Error(`GitHub could not open ${repo} (HTTP ${got.status}).`);
	if (!got.data.private) throw new Error(`${repo} is public. Pair through a private repo.`);
}

/** Host side: puts a new box in the repo, replacing an old one. */
export async function publishPairing(token: string, repo: string, code: string, secrets: Secrets): Promise<void> {
	await checkPrivate(token, repo);
	const box = sealPairing(code, secrets);
	const old = await existing(token, repo);
	const put = await gh(token, "PUT", `/repos/${repo}/contents/${PAIR_PATH}`, {
		message: "pipi: pairing box (deleted when used)",
		content: Buffer.from(JSON.stringify(box)).toString("base64"),
		...(old ? { sha: old.sha } : {}),
	});
	if (put.status !== 200 && put.status !== 201)
		throw new Error(`GitHub could not save the pairing box (HTTP ${put.status}).`);
}

async function remove(token: string, repo: string, sha: string): Promise<void> {
	await gh(token, "DELETE", `/repos/${repo}/contents/${PAIR_PATH}`, { message: "pipi: pairing done", sha });
}

/**
 * Device side: opens the box with a code. `askCode` is called for each try; after 5 wrong ones the box is
 * deleted and the host must make a new code.
 */
export async function takePairing(
	token: string,
	repo: string,
	askCode: (triesLeft: number) => Promise<string | undefined>,
): Promise<Secrets> {
	await checkPrivate(token, repo);
	const found = await existing(token, repo);
	if (!found) throw new Error(`No pairing box in ${repo}. On the host, open /phone → Remote control → Add a device.`);
	if (Date.now() > found.box.expires) {
		await remove(token, repo, found.sha);
		throw new Error("The pairing code has expired. Make a new one on the host.");
	}
	for (let tries = MAX_TRIES; tries > 0; tries--) {
		const code = (await askCode(tries))?.replace(/\D/g, "");
		if (code === undefined) throw new Error("Pairing cancelled.");
		const secrets = openPairing(code, found.box);
		if (secrets) {
			await remove(token, repo, found.sha);
			return secrets;
		}
	}
	await remove(token, repo, found.sha);
	throw new Error("Too many wrong codes; the pairing box was deleted. Make a new one on the host.");
}
