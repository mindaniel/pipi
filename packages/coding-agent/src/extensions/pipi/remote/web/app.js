// pipi on the phone: a browser-only copy of /remote → Control another chat. It reads and writes the same
// board as the PCs (the pinned message in the chat with the Telegram bot), so nothing runs on a server: the page
// talks to api.telegram.org directly. The bot token stays in this browser (localStorage).
//
// Board format and crypto match remote/frame.ts: AES-256-GCM, key = HKDF-SHA256(token, "pipi-remote-v1",
// "board"), bytes = 12-byte nonce + ciphertext + tag, authenticated data "b", content gzipped JSON.
// Requests are sent as form data: Telegram refuses the browser's pre-check that JSON bodies would need.

const API = "https://api.telegram.org";
const CAPTION_MAX = 1000;
const ACTIVE_POLL_MS = 700;
const IDLE_POLL_MS = 2000;
const WRITE_EVERY_MS = 800;
const PING_MS = 4 * 60_000;
const HOST_GONE_MS = 30 * 60_000;
const DEVICE_GONE_MS = 10 * 60_000;
/** The name this phone has in a chat; "phone" is the Telegram chat's, so replies are not also sent there. */
const NAME = "web";

const $ = (id) => document.getElementById(id);
const enc = new TextEncoder();
const dec = new TextDecoder();

const store = {
	get token() {
		return localStorage.getItem("pipi.token") ?? "";
	},
	set token(v) {
		if (v) localStorage.setItem("pipi.token", v);
		else localStorage.removeItem("pipi.token");
	},
	get chatId() {
		return Number(localStorage.getItem("pipi.chatId")) || undefined;
	},
	set chatId(v) {
		if (v) localStorage.setItem("pipi.chatId", String(v));
		else localStorage.removeItem("pipi.chatId");
	},
	get device() {
		let id = localStorage.getItem("pipi.device");
		if (!id) {
			id = hex(crypto.getRandomValues(new Uint8Array(4)));
			localStorage.setItem("pipi.device", id);
		}
		return id;
	},
	get lastChat() {
		return localStorage.getItem("pipi.chat") ?? "";
	},
	set lastChat(v) {
		localStorage.setItem("pipi.chat", v);
	},
};

function hex(bytes) {
	return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function randomId(n = 6) {
	return hex(crypto.getRandomValues(new Uint8Array(n)));
}

function b64(bytes) {
	let s = "";
	for (const b of bytes) s += String.fromCharCode(b);
	return btoa(s);
}

function unb64(text) {
	const s = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
	return Uint8Array.from(s, (c) => c.charCodeAt(0));
}

// ---- Telegram -------------------------------------------------------------

class TelegramError extends Error {
	constructor(message, code) {
		super(message);
		this.code = code;
	}
}

async function tg(method, params = {}, form) {
	for (let attempt = 0; ; attempt++) {
		let body = form;
		if (!body) {
			body = new URLSearchParams();
			for (const [k, v] of Object.entries(params)) body.set(k, typeof v === "string" ? v : JSON.stringify(v));
		}
		let res;
		try {
			res = await fetch(`${API}/bot${store.token}/${method}`, { method: "POST", body });
		} catch {
			throw new TelegramError("No connection", 0);
		}
		const data = await res.json().catch(() => ({}));
		if (data.ok) return data.result;
		const code = data.error_code ?? res.status;
		if (code === 429 && attempt < 3) {
			await sleep(((data.parameters?.retry_after ?? 3) + 0.5) * 1000);
			continue;
		}
		throw new TelegramError(data.description ?? `HTTP ${res.status}`, code);
	}
}

/** The Android app (remote/android) downloads Telegram files for the page and saves files to Downloads. */
const IN_APP = navigator.userAgent.includes("pipi-app/");

class BlockedDownload extends Error {}

async function download(fileId) {
	const file = await tg("getFile", { file_id: fileId });
	let res;
	try {
		res = await fetch(`${API}/file/bot${store.token}/${file.file_path}`);
	} catch {
		// Telegram's file address sends no CORS header: browsers refuse it, the app does not.
		throw new BlockedDownload("This browser cannot download from Telegram.");
	}
	if (!res.ok) throw new TelegramError(`download HTTP ${res.status}`, res.status);
	return new Uint8Array(await res.arrayBuffer());
}

// ---- crypto ---------------------------------------------------------------

let keyPromise;
function boardKey() {
	keyPromise ??= crypto.subtle
		.importKey("raw", enc.encode(store.token), "HKDF", false, ["deriveKey"])
		.then((base) =>
			crypto.subtle.deriveKey(
				{ name: "HKDF", hash: "SHA-256", salt: enc.encode("pipi-remote-v1"), info: enc.encode("board") },
				base,
				{ name: "AES-GCM", length: 256 },
				false,
				["encrypt", "decrypt"],
			),
		);
	return keyPromise;
}

async function open(bytes, aad) {
	const plain = await crypto.subtle.decrypt(
		{ name: "AES-GCM", iv: bytes.slice(0, 12), additionalData: enc.encode(aad) },
		await boardKey(),
		bytes.slice(12),
	);
	return new Uint8Array(plain);
}

async function seal(plain, aad) {
	const iv = crypto.getRandomValues(new Uint8Array(12));
	const body = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: enc.encode(aad) }, await boardKey(), plain);
	const out = new Uint8Array(12 + body.byteLength);
	out.set(iv);
	out.set(new Uint8Array(body), 12);
	return out;
}

async function gzip(bytes, how) {
	const stream = new Blob([bytes]).stream().pipeThrough(how === "in" ? new CompressionStream("gzip") : new DecompressionStream("gzip"));
	return new Uint8Array(await new Response(stream).arrayBuffer());
}

// ---- files (remote/files.ts): sealed pieces of at most 19 MB, each its own document message ----

const PIECE_MAX = 19 * 1024 * 1024;

function sizeText(bytes) {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
	return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** Uploads a picked file, sealed, in pieces; the returned reference goes with the prompt. */
async function sendFile(file, progress) {
	const data = new Uint8Array(await file.arrayBuffer());
	const parts = [];
	for (let start = 0; start < data.length || start === 0; start += PIECE_MAX) {
		progress(`Uploading ${file.name} (${sizeText(Math.min(start + PIECE_MAX, data.length))} of ${sizeText(data.length)})…`);
		const form = new FormData();
		form.set("chat_id", String(store.chatId));
		form.set("disable_notification", "true");
		form.set("document", new Blob([await seal(data.subarray(start, start + PIECE_MAX), "f")]), `${randomId(4)}.bin`);
		const sent = await tg("sendDocument", {}, form);
		parts.push({ id: sent.document.file_id, m: sent.message_id });
		if (data.length === 0) break;
	}
	return { name: file.name, size: data.length, mime: file.type || "application/octet-stream", parts };
}

function base64(bytes) {
	let s = "";
	for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	return btoa(s);
}

/** Downloads and opens a file the agent sent; `each` gets every opened piece, with its number. */
async function fetchPieces(ref, each) {
	for (const [i, part] of ref.parts.entries()) await each(await open(await download(part.id), "f"), i + 1);
}

/** Downloads and opens a file the agent sent, whole. */
async function fetchFile(ref, progress) {
	const pieces = [];
	await fetchPieces(ref, (piece, n) => {
		pieces.push(piece);
		progress(n);
	});
	return new Blob(pieces, { type: ref.mime });
}

/** The app saves to Downloads one piece at a time, so a file of any size fits in the phone's memory. */
async function saveInApp(ref, progress) {
	const app = window.PipiApp;
	if (!app.begin) {
		app.save(ref.name, base64(new Uint8Array(await (await fetchFile(ref, progress)).arrayBuffer())), ref.mime);
		return;
	}
	const id = app.begin(ref.name, ref.mime);
	if (!id) throw new Error("the app could not start saving");
	try {
		await fetchPieces(ref, (piece, n) => {
			if (!app.append(id, base64(piece))) throw new Error("the app could not write it");
			progress(n);
		});
	} catch (error) {
		app.finish(id, error.message || "failed");
		throw error;
	}
	app.finish(id, "");
}

/** The chat id a PC left in the bot's short description (remote/phone.ts). */
async function findChat() {
	const { short_description: text = "" } = await tg("getMyShortDescription");
	if (!text.startsWith("pipi ")) return undefined;
	try {
		return Number(dec.decode(await open(unb64(text.slice(5)), "c"))) || undefined;
	} catch {
		return undefined;
	}
}

// ---- the board --------------------------------------------------------------

const mailbox = {
	messageId: undefined,
	signature: "",
	board: { hosts: {}, devices: {} },

	/** True when the board changed since the last read. */
	async read() {
		const chat = await tg("getChat", { chat_id: store.chatId });
		const pinned = chat.pinned_message;
		const caption = pinned?.caption ?? "";
		const signature = pinned?.document ? `${pinned.message_id}|${pinned.document.file_unique_id}|${caption}` : "none";
		this.messageId = pinned?.document ? pinned.message_id : undefined;
		if (signature === this.signature) return false;
		let board = { hosts: {}, devices: {} };
		const parts = caption.split(" ");
		if (pinned?.document && parts[0] === "b" && parts[1]) {
			const bytes = parts[1] === "file" ? await download(pinned.document.file_id) : unb64(parts[1]);
			try {
				const parsed = JSON.parse(dec.decode(await gzip(await open(bytes, "b"), "out")));
				board = { hosts: parsed.hosts ?? {}, devices: parsed.devices ?? {}, ...(parsed.phone ? { phone: parsed.phone } : {}) };
			} catch {
				// Another key's board: left alone, it is not ours to read.
			}
		}
		this.signature = signature;
		this.board = board;
		return true;
	},

	async write(board) {
		if (this.messageId === undefined) throw new TelegramError("No shared chat yet", 0);
		const sealed = await seal(await gzip(enc.encode(JSON.stringify(board)), "in"), "b");
		const inline = `b ${b64(sealed)}`;
		this.board = board;
		try {
			if (inline.length <= CAPTION_MAX) {
				await tg("editMessageCaption", { chat_id: store.chatId, message_id: this.messageId, caption: inline });
			} else {
				const form = new FormData();
				form.set("chat_id", String(store.chatId));
				form.set("message_id", String(this.messageId));
				form.set("media", JSON.stringify({ type: "document", media: "attach://frame", caption: `b file ${randomId(8)}` }));
				form.set("frame", new Blob([sealed]), "frame.bin");
				await tg("editMessageMedia", {}, form);
			}
		} catch (error) {
			if (!(error instanceof TelegramError && /not modified/i.test(error.message))) throw error;
		}
	},
};

function prune(board, now) {
	for (const [id, h] of Object.entries(board.hosts)) if (now - h.seen > HOST_GONE_MS) delete board.hosts[id];
	for (const [id, d] of Object.entries(board.devices)) if (now - d.seen > DEVICE_GONE_MS) delete board.devices[id];
}

// ---- controlling one chat (remote/controller.ts) ----------------------------

const control = {
	to: "",
	v: 0,
	lastWrite: 0,
	changed: true,
	busy: false,
	open: new Map(),
	known: new Map(),
	showing: false,

	reset(to) {
		this.to = to;
		this.changed = true;
		this.showing = false;
		this.known.clear();
		for (const o of this.open.values()) o.resolve({ s: 499 });
		this.open.clear();
	},

	ask(m, b, f, u) {
		const request = { k: randomId(), t: Date.now(), m, ...(b === undefined ? {} : { b }), ...(f ? { f } : {}), ...(u === undefined ? {} : { u }) };
		this.changed = true;
		wake();
		return new Promise((resolve) => this.open.set(request.k, { request, resolve }));
	},

	host() {
		return mailbox.board.hosts[this.to];
	},

	async tick(now = Date.now()) {
		const changed = await mailbox.read();
		if (changed) renderChats();
		const host = this.to ? this.host() : undefined;
		if (changed && host) this.onHost(host);
		if (!this.to) return;
		const board = mailbox.board;
		const mine = board.devices[store.device];
		const lost = !mine || mine.v !== this.v;
		if ((lost || this.changed || now - this.lastWrite > PING_MS) && now - this.lastWrite >= WRITE_EVERY_MS) {
			this.changed = false;
			this.lastWrite = now;
			this.v++;
			const slot = { v: this.v, seen: now, name: NAME, to: this.to, reqs: [...this.open.values()].map((o) => o.request) };
			const next = { ...board, devices: { ...board.devices, [store.device]: slot } };
			prune(next, now);
			await mailbox.write(next);
		}
	},

	onHost(host) {
		this.busy = host.busy;
		for (const result of host.res) {
			if (result.d !== store.device) continue;
			const waiting = this.open.get(result.k);
			if (!waiting) continue;
			this.open.delete(result.k);
			this.changed = true;
			waiting.resolve(result);
		}
		for (const turn of host.turns) {
			const seen = this.known.get(turn.id);
			if (!this.showing) {
				if (turn.done && !seen) this.known.set(turn.id, "done");
				continue;
			}
			if (seen === "done") continue;
			showTurn(turn);
			this.known.set(turn.id, turn.done ? "done" : "live");
		}
		showBusy(host);
	},

	/** Takes this phone off the board (leaving a chat). */
	async leave() {
		const board = mailbox.board;
		if (!board.devices[store.device]) return;
		const next = { ...board, devices: { ...board.devices } };
		delete next.devices[store.device];
		await mailbox.write(next).catch(() => undefined);
	},
};

// ---- loop -------------------------------------------------------------------

let wakeUp = () => {};
function wake() {
	wakeUp();
}

function sleep(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

async function loop() {
	for (;;) {
		if (!document.hidden && store.token && store.chatId) {
			try {
				await control.tick();
				setStatus("");
			} catch (error) {
				if (error instanceof BlockedDownload) showAppHint();
				setStatus(error instanceof TelegramError && error.code === 401 ? "The token no longer works." : `Reconnecting… (${error.message})`);
				await sleep(4000);
			}
		}
		const wait = control.busy || control.open.size ? ACTIVE_POLL_MS : IDLE_POLL_MS;
		await new Promise((resolve) => {
			wakeUp = resolve;
			setTimeout(resolve, wait);
		});
	}
}

document.addEventListener("visibilitychange", wake);

// ---- rendering ------------------------------------------------------------

function esc(text) {
	return text.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

function inline(text) {
	return esc(text)
		.replace(/`([^`]+)`/g, "<code>$1</code>")
		.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
		.replace(/(^|[^*])\*([^*\s][^*]*)\*/g, "$1<em>$2</em>")
		.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');
}

/** A small Markdown subset: code blocks, headings, lists, paragraphs, inline code, bold, italic, links. */
function markdown(text) {
	const out = [];
	const lines = text.split("\n");
	let para = [];
	let list;
	const flushPara = () => {
		if (para.length) out.push(`<p>${para.map(inline).join("<br>")}</p>`);
		para = [];
	};
	const flushList = () => {
		if (list) out.push(`<${list.tag}>${list.items.map((i) => `<li>${inline(i)}</li>`).join("")}</${list.tag}>`);
		list = undefined;
	};
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		const fence = /^\s*```/.test(line);
		if (fence) {
			flushPara();
			flushList();
			const code = [];
			for (i++; i < lines.length && !/^\s*```/.test(lines[i]); i++) code.push(lines[i]);
			out.push(`<pre><code>${esc(code.join("\n"))}</code></pre>`);
			continue;
		}
		const heading = /^(#{1,6})\s+(.*)$/.exec(line);
		const bullet = /^\s*[-*+]\s+(.*)$/.exec(line);
		const numbered = /^\s*\d+[.)]\s+(.*)$/.exec(line);
		if (heading) {
			flushPara();
			flushList();
			out.push(`<h3>${inline(heading[2])}</h3>`);
		} else if (bullet || numbered) {
			flushPara();
			const tag = bullet ? "ul" : "ol";
			if (list?.tag !== tag) flushList();
			list ??= { tag, items: [] };
			list.items.push((bullet ?? numbered)[1]);
		} else if (!line.trim()) {
			flushPara();
			flushList();
		} else {
			flushList();
			para.push(line);
		}
	}
	flushPara();
	flushList();
	return out.join("");
}

/** The agent's files as buttons; a tap downloads, opens and saves the file. */
function filesHtml(files) {
	if (!files?.length) return "";
	return `<div class="files">${files
		.map((f, i) => `<button class="chip" data-file="${i}">⬇ ${esc(f.name)} <span class="size">${sizeText(f.size)}</span></button>`)
		.join("")}</div>`;
}

const fileRefs = new WeakMap();

function stepsHtml(tools) {
	if (!tools.length) return "";
	const items = tools.map((t) => `<li>${esc(t)}</li>`).join("");
	return `<details class="steps"><summary>${tools.length} step${tools.length === 1 ? "" : "s"}</summary><ul>${items}</ul></details>`;
}

/** History text folds its steps as <details> with a Markdown list (remote/transcript.ts). */
function historyReply(text) {
	const m = /^<details><summary>.*?<\/summary>\n\n([\s\S]*?)\n\n<\/details>\n*/.exec(text);
	if (!m) return markdown(text);
	const tools = m[1].split("\n").map((l) => l.replace(/^- /, "").replace(/`/g, ""));
	return stepsHtml(tools) + markdown(text.slice(m[0].length));
}

function scrollDown() {
	const main = $("chat");
	if (main.scrollHeight - main.scrollTop - main.clientHeight < 200) main.scrollTop = main.scrollHeight;
}

function clock(ms) {
	return new Date(ms).toTimeString().slice(0, 8);
}

function duration(ms) {
	if (ms < 1000) return `${Math.max(0, Math.round(ms))} ms`;
	const s = Math.round(ms / 1000);
	return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s`;
}

/** Same as sentLine in frame.ts. */
function sentLine(at) {
	if (!at) return "";
	if (at.sent === undefined) return `sent ${clock(at.start)}`;
	const parts = [`sent ${clock(at.sent)}${at.up !== undefined ? ` (upload ${duration(at.sent - at.up)})` : ""}`];
	if (at.got !== undefined) {
		const lag = at.got - at.sent;
		parts.push(`received ${clock(at.got)}${lag >= 0 ? ` (+${duration(lag)})` : ""}`);
		if (at.start - at.got >= 1000) parts.push(`files fetched in ${duration(at.start - at.got)}`);
	}
	return parts.join(" · ");
}

/** Same as doneLine in frame.ts. */
function doneLine(at, seenHere) {
	if (!at?.end) return "";
	return `done ${clock(at.end)} (took ${duration(at.end - at.start)})${seenHere ? ` · here ${clock(seenHere)}` : ""}`;
}

function addUser(text, from, times) {
	const box = $("messages");
	const who = from && from !== NAME ? (from === "here" ? `typed on ${control.host()?.name ?? "the PC"}` : `from ${from}`) : "";
	const head = [who, times].filter(Boolean).join(" · ");
	if (head) {
		const label = document.createElement("div");
		label.className = "from";
		label.textContent = head;
		box.append(label);
	}
	const el = document.createElement("div");
	el.className = "msg user";
	el.textContent = text;
	box.append(el);
	return el;
}

function addReply(html) {
	const el = document.createElement("div");
	el.className = "msg reply";
	el.innerHTML = html;
	$("messages").append(el);
	return el;
}

const turnEls = new Map();
/** When each finished turn first showed up here. */
const seenAt = new Map();

function stageText(turn) {
	if (turn.stage === "thinking") return "Thinking…";
	if (turn.stage === "tool") return `Running ${turn.tools.at(-1) ?? "a tool"}…`;
	return turn.text ? "" : "Working…";
}

function showTurn(turn) {
	let el = turnEls.get(turn.id);
	if (!el) {
		addUser(turn.user, turn.from, sentLine(turn.at));
		el = addReply("");
		turnEls.set(turn.id, el);
	}
	const status = turn.done ? "" : stageText(turn);
	if (turn.done && !seenAt.has(turn.id)) seenAt.set(turn.id, Date.now());
	const times = turn.done ? doneLine(turn.at, seenAt.get(turn.id)) : "";
	el.innerHTML =
		filesHtml(turn.files) +
		stepsHtml(turn.tools) + markdown(turn.text || (turn.done ? "(no text)" : "")) + (status ? `<div class="status">${esc(status)}</div>` : "") +
		(times ? `<div class="times">${esc(times)}</div>` : "");
	fileRefs.set(el, turn.files ?? []);
	scrollDown();
}

$("messages").addEventListener("click", async (event) => {
	const button = event.target.closest("[data-file]");
	if (!button) return;
	const ref = fileRefs.get(button.closest(".msg"))?.[Number(button.dataset.file)];
	if (!ref) return;
	const label = button.innerHTML;
	const progress = (n) => {
		button.textContent = `Downloading ${ref.name} (${n}/${ref.parts.length})…`;
	};
	button.textContent = `Downloading ${ref.name}…`;
	const began = Date.now();
	try {
		if (ref.mime.startsWith("image/")) {
			const blob = await fetchFile(ref, progress);
			if (IN_APP) window.PipiApp.save(ref.name, base64(new Uint8Array(await blob.arrayBuffer())), ref.mime);
			const img = document.createElement("img");
			img.src = URL.createObjectURL(blob);
			button.replaceWith(img);
			return;
		}
		if (window.PipiApp?.fetch) {
			// The app downloads it in the background, with a notification; it goes on with the screen off.
			window.PipiApp.fetch(store.token, JSON.stringify(ref));
			button.innerHTML = `${label} <small>(downloading, see the notification)</small>`;
			return;
		}
		if (IN_APP) await saveInApp(ref, progress);
		else {
			const a = document.createElement("a");
			a.href = URL.createObjectURL(await fetchFile(ref, progress));
			a.download = ref.name;
			a.click();
		}
		button.innerHTML = `${label} <small>(${duration(Date.now() - began)})</small>`;
	} catch (error) {
		button.innerHTML = label;
		setStatus(`Could not download ${ref.name}: ${error.message}`);
	}
});

function showBusy(host) {
	$("stop").hidden = !host.busy;
	$("subtitle").textContent = `${host.busy ? "working · " : ""}${host.info}`;
}

/** In a browser that refuses Telegram downloads: offer the Android app, handing it the token. */
function showAppHint() {
	if (IN_APP || !$("app-hint").hidden) return;
	$("open-app").href = `pipi://open#t=${encodeURIComponent(store.token)}`;
	$("app-hint").hidden = false;
}

function setStatus(text) {
	$("live").hidden = !text;
	$("live").textContent = text;
}

// ---- screens ----------------------------------------------------------------

function screen(name) {
	for (const id of ["setup", "chats", "chat"]) $(id).hidden = id !== name;
	$("composer").hidden = name !== "chat";
	$("back").hidden = name !== "chat";
	$("menu").hidden = name === "setup";
	if (name !== "chat") {
		$("title").textContent = "pipi";
		$("subtitle").textContent = name === "chats" ? "Shared chats" : "";
	}
}

function renderChats() {
	if (!$("chats").hidden) {
		const now = Date.now();
		const hosts = Object.entries(mailbox.board.hosts).filter(([, h]) => now - h.seen < HOST_GONE_MS);
		$("chats-empty").hidden = hosts.length > 0;
		const list = $("chat-list");
		list.replaceChildren(
			...hosts.map(([id, h]) => {
				const li = document.createElement("li");
				li.innerHTML = `<div class="name">${esc(h.name)}${h.busy ? '<span class="badge">working</span>' : ""}</div><div class="info">${esc(h.info)}</div>`;
				li.onclick = () => openChat(id);
				return li;
			}),
		);
	}
}

async function openChat(id) {
	const host = mailbox.board.hosts[id];
	if (!host) return;
	store.lastChat = id;
	control.reset(id);
	turnEls.clear();
	$("messages").replaceChildren();
	$("title").textContent = host.name;
	showBusy(host);
	screen("chat");
	setStatus("Connecting…");
	const history = await control.ask("history");
	if (control.to !== id) return;
	setStatus("");
	if (history.s === 200 && history.b) {
		for (const entry of JSON.parse(history.b)) {
			const times = entry.at ? clock(entry.at) : "";
			if (entry.role === "user") addUser(entry.text, undefined, times);
			else addReply(historyReply(entry.text) + (times ? `<div class="times">${times}</div>` : ""));
		}
	}
	const live = control.host();
	// The chat's text comes from history, which has no files: the files of turns still on the board go below it.
	for (const turn of live?.turns ?? []) {
		if (!turn.done || !turn.files?.length) continue;
		const el = addReply(`<div class="from">Files for “${esc(turn.user.slice(0, 80))}”</div>${filesHtml(turn.files)}`);
		fileRefs.set(el, turn.files);
	}
	control.showing = true;
	if (live) control.onHost(live);
	$("chat").scrollTop = $("chat").scrollHeight;
}

async function showChats() {
	await control.leave();
	control.reset("");
	screen("chats");
	renderChats();
}

async function connect(token) {
	store.token = token;
	keyPromise = undefined;
	const chatId = await findChat();
	if (!chatId) throw new Error("Share a chat from pipi once first (/remote → Share this chat), then try again.");
	store.chatId = chatId;
}

// ---- events ---------------------------------------------------------------

$("setup-form").onsubmit = async (event) => {
	event.preventDefault();
	$("setup-error").textContent = "";
	try {
		await connect($("token").value.trim());
	} catch (error) {
		store.token = "";
		$("setup-error").textContent = error.message;
		return;
	}
	try {
		await start();
	} catch (error) {
		if (error instanceof BlockedDownload) showAppHint();
		setStatus(error.message);
	}
};

let picked = [];

function showPicked() {
	$("attached").hidden = !picked.length;
	$("attached").replaceChildren(
		...picked.map((file, i) => {
			const chip = document.createElement("button");
			chip.type = "button";
			chip.className = "chip";
			chip.innerHTML = `${esc(file.name)} <span class="size">${sizeText(file.size)} ✕</span>`;
			chip.onclick = () => {
				picked.splice(i, 1);
				showPicked();
			};
			return chip;
		}),
	);
}

$("attach").onclick = () => $("file-input").click();
$("file-input").onchange = () => {
	picked = [...picked, ...$("file-input").files];
	$("file-input").value = "";
	showPicked();
};

$("send-form").onsubmit = async (event) => {
	event.preventDefault();
	const text = $("input").value.trim();
	if ((!text && !picked.length) || !control.to) return;
	const files = picked;
	picked = [];
	showPicked();
	$("input").value = "";
	$("input").style.height = "";
	const refs = [];
	const up = files.length ? Date.now() : undefined;
	try {
		for (const file of files) refs.push(await sendFile(file, setStatus));
	} catch (error) {
		setStatus(`Not sent: ${error.message}`);
		$("input").value = text;
		picked = files;
		showPicked();
		return;
	}
	setStatus("Sending…");
	const r = await control.ask("prompt", text, refs.length ? refs : undefined, up);
	setStatus(r.s === 200 ? "" : `Not sent: ${r.b ?? r.s}`);
};

$("input").addEventListener("input", (event) => {
	const el = event.target;
	el.style.height = "auto";
	el.style.height = `${el.scrollHeight}px`;
});

$("input").addEventListener("keydown", (event) => {
	// Enter sends on a keyboard; on a phone the Return key adds a line and the arrow sends.
	if (event.key === "Enter" && !event.shiftKey && matchMedia("(pointer: fine)").matches) {
		event.preventDefault();
		$("send-form").requestSubmit();
	}
});

$("stop").onclick = () => void control.ask("stop");
$("back").onclick = () => void showChats();
$("menu").onclick = () => $("sheet").showModal();
$("sheet").addEventListener("close", async () => {
	const choice = $("sheet").returnValue;
	if (choice === "chats") await showChats();
	else if (choice === "update" && control.to) {
		setStatus("Updating pipi on that PC…");
		const r = await control.ask("update");
		setStatus(r.b ?? `status ${r.s}`);
	} else if (choice === "forget") {
		await control.leave();
		store.token = "";
		store.chatId = undefined;
		location.reload();
	}
});

// ---- start ----------------------------------------------------------------

async function start() {
	screen("chats");
	await mailbox.read();
	renderChats();
	const last = store.lastChat;
	if (last && mailbox.board.hosts[last]) await openChat(last);
}

async function boot() {
	if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => undefined);
	// The QR code from /remote carries the token after "#t=": kept here, then taken out of the address.
	const fromQr = new URLSearchParams(location.hash.slice(1)).get("t");
	if (fromQr) {
		history.replaceState(null, "", location.pathname + location.search);
		try {
			await connect(fromQr);
		} catch (error) {
			$("setup-error").textContent = error.message;
		}
	}
	void loop();
	if (!store.token || !store.chatId) {
		screen("setup");
		return;
	}
	try {
		await start();
	} catch (error) {
		screen("chats");
		if (error instanceof BlockedDownload) showAppHint();
		setStatus(error.message);
	}
}

void boot();
