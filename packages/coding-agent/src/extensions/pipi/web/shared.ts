// Stand-ins for the @cline/shared exports that pipi's copied clinemin code uses.
// The prompt text and the raw-message marker are copied from clinemin's shared package.

/** Minimal logger shape the web providers log through. */
export interface BasicLogger {
	debug: (message: string, metadata?: Record<string, unknown>) => void;
	log: (message: string, metadata?: Record<string, unknown>) => void;
	error?: (message: string, metadata?: Record<string, unknown>) => void;
}

/** Provider settings as clinemin passed them; pipi only uses a few loose fields. */
export type GatewayProviderSettings = {
	apiKey?: string;
	apiKeyResolver?: () => Promise<string | undefined> | string | undefined;
	apiKeyEnv?: string[];
	[key: string]: unknown;
};
export type GatewayResolvedProviderConfig = {
	options?: Record<string, unknown>;
	apiKey?: string;
	fetch?: typeof fetch;
	[key: string]: unknown;
};
export type GatewayProviderContext = {
	logger?: BasicLogger;
	model?: { contextWindow?: number };
	[key: string]: unknown;
};

/** Per-role prompt overrides for web providers. */
export interface WebProviderPrompts {
	default?: string;
	worker?: string;
	manager?: string;
}

export const CHARS_PER_TOKEN = 3;

/** Conservative chars-per-token estimate (3 chars per token). */
export function estimateTokens(chars: number): number {
	return Math.max(1, Math.ceil(chars / CHARS_PER_TOKEN));
}

/**
 * The line `withWebPromptFolder` fills in with a short opener and the working folder.
 *
 * The opener is picked at random from `OPENERS` each time, so chats do not all start
 * with the same sentence: a fixed preamble on every chat is the easiest pattern to
 * spot as automated use.
 */
const OPENER_LINE = "{{OPENER}}";

/** [opener, with-folder tail] -- the tail is added when a working folder is known. */
const OPENERS: ReadonlyArray<readonly [string, string]> = [
	[
		"Send me PowerShell commands to help me with this, a few at a time so I can follow easily.",
		" My working directory is {folder}.",
	],
	[
		"Can you help me with this using PowerShell? A few commands at a time, so it's easy to follow.",
		" I'm working in {folder}.",
	],
	[
		"I need some PowerShell to sort this out, just a few commands per reply so I can keep up.",
		" Working directory: {folder}",
	],
	["Please walk me through this with PowerShell commands, a couple at a time.", " My project is in {folder}."],
	["Help me fix this with PowerShell, sending a few commands at a time so I can follow along.", " Folder: {folder}"],
];

/** Reading the project, and how commands run. */
const READ_RULES = [
	OPENER_LINE,
	"",
	"Read the relevant files first; I'll paste the output back. Give me one solution, not several.",
	"",
	"Put commands in a ```powershell fence, only that fence runs. When you mention a command you already ran, write it as `inline code` instead.",
	"",
];

/** Editing with a patch block (see the note on patch blocks above). */
const PATCH_EDIT_RULES = [
	"To change a file, don't ask me to edit it by hand, and do not send PowerShell code that writes to the file. Send a patch block for my auto-patcher, exactly like this:",
	"",
	"*** Begin Patch",
	"*** Update File: C:\\full\\path\\to\\file.py",
	"@@ def calc",
	"     unchanged_context_line",
	"-    return x",
	"+    return y",
	"*** End Patch",
	"",
	'- Absolute path after "*** Update File:". "*** Add File:" for a new file, "*** Delete File:" to remove one.',
	'- Context lines start with a space, removed lines with "-", added lines with "+"; indentation after that must match the file exactly. 2-3 context lines around each change.',
	'- One "*** Begin Patch" / "*** End Patch" per reply (several files and "@@" sections inside are fine), not in a code fence, no explanation inside.',
	"",
];

/**
 * Marks a prompt that edits with PowerShell, so `/guide-ai` re-sends the same
 * variant. It is the write call the recipe below ends with.
 */
export const POWERSHELL_EDIT_MARKER = "[IO.File]::WriteAllText";

/**
 * Editing with PowerShell, for a provider that gets patch blocks wrong.
 *
 * Gemini on the web often misses the byte-exact context a patch needs, and
 * writes PowerShell edits even when told not to. So it gets one fixed recipe
 * that avoids the problems in the note above: the text is replaced exactly
 * and a miss throws instead of writing nothing, a CRLF file stays CRLF, and
 * the file is written as UTF-8 without a BOM through .NET (commands run in
 * Windows PowerShell 5.1, where `Set-Content` writes ANSI and
 * `-Encoding UTF8` adds a BOM). The fence is read straight off the page, not
 * copied by hand, and single-quoted here-strings expand nothing, so
 * PowerShell's parser is the only escaping layer left. A patch block the
 * model sends anyway is still applied.
 */
const POWERSHELL_EDIT_RULES = [
	"There is no patch tool here: every change to a file (edit, new file, results, data) is a ```powershell block that I run, so never say you cannot write files.",
	"",
	"To edit a file, send one ```powershell block that replaces exact text, in exactly this shape:",
	"",
	"```powershell",
	"$p = 'C:\\full\\path\\to\\file.py'",
	"$old = @'",
	"    return x",
	"'@",
	"$new = @'",
	"    return y",
	"'@",
	"$t = [IO.File]::ReadAllText($p)",
	'if ($t.Contains("`r`n")) { $old = $old -replace "(?<!`r)`n", "`r`n"; $new = $new -replace "(?<!`r)`n", "`r`n" }',
	'if (-not $t.Contains($old)) { throw "old text not found in $p" }',
	`${POWERSHELL_EDIT_MARKER}($p, $t.Replace($old, $new), [Text.UTF8Encoding]::new($false))`,
	"```",
	"",
	"- $old is copied exactly from the file, enough lines to be unique; for more edits repeat the $old, $new and Replace lines. The closing '@ starts its line.",
	"",
	"To write a whole file:",
	"",
	"```powershell",
	"$p = 'C:\\full\\path\\to\\out.jsonl'",
	"$text = @'",
	'{"id": 1, "label": "a"}',
	"'@",
	`${POWERSHELL_EDIT_MARKER}($p, $text + "\`n", [Text.UTF8Encoding]::new($false))`,
	"```",
	"",
	'- Big output: at most 80 lines per reply; later parts append with [IO.File]::AppendAllText($p, $text + "`n", [Text.UTF8Encoding]::new($false)).',
	"- Never Set-Content, Out-File or > (they change the encoding).",
	"",
];

const CLOSING = ["I'll paste back what happened."];

export const SIMPLE_WEB_SYSTEM_PROMPT = [...READ_RULES, ...PATCH_EDIT_RULES, ...CLOSING].join("\n");

/** `SIMPLE_WEB_SYSTEM_PROMPT` with PowerShell edits in place of patch blocks. */
export const SIMPLE_WEB_POWERSHELL_EDIT_PROMPT = [...READ_RULES, ...POWERSHELL_EDIT_RULES, ...CLOSING].join("\n");

/**
 * Fill the opener line: a random opener from `OPENERS`, plus the session's working
 * folder when there is one. Without the folder the model has no idea where "the
 * project" is and opens with `Get-Location` or guesses a path. `pick` chooses the
 * opener (tests pass a fixed one). A prompt without the line is returned unchanged.
 */
export function withWebPromptFolder(
	prompt: string,
	folder?: string,
	pick: number = Math.floor(Math.random() * OPENERS.length),
): string {
	const trimmed = folder?.trim();
	const [opener, tail] = OPENERS[pick % OPENERS.length];
	const line = trimmed ? opener + tail.replace("{folder}", () => trimmed) : opener;
	return prompt.replace(OPENER_LINE, () => line);
}

/** The prompt with its opener line removed: the part that is the same in every chat. */
export function webPromptRules(prompt: string): string {
	return prompt.replace(`${OPENER_LINE}\n\n`, "");
}

export const RAW_WEB_MESSAGE_MARKER = "[[cline:raw-message]]";

/**
 * Optional `#<tag>` right after the marker, dropped before sending. The web
 * providers pick the chat by hashing the first message, so a new tag makes the
 * same prompt open a new web chat instead of the old one.
 */
const TAG = /^#[A-Za-z0-9_-]+/;

type PromptLike = ReadonlyArray<{
	role: string;
	content: unknown;
}>;

function partText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((p) =>
			p && typeof p === "object" && (p as { type?: string }).type === "text"
				? String((p as { text?: unknown }).text ?? "")
				: "",
		)
		.join("\n");
}

/**
 * The text after the marker when the newest user message carries it (any
 * `<user_input>` wrapper around it removed), else undefined.
 */
export function extractRawWebMessage(prompt: PromptLike): string | undefined {
	for (let i = prompt.length - 1; i >= 0; i--) {
		const m = prompt[i];
		if (!m || m.role !== "user") continue;
		const text = partText(m.content);
		const at = text.indexOf(RAW_WEB_MESSAGE_MARKER);
		if (at < 0) return undefined;
		let body = text.slice(at + RAW_WEB_MESSAGE_MARKER.length).replace(TAG, "");
		const close = body.lastIndexOf("</user_input>");
		if (close >= 0) body = body.slice(0, close);
		return body.trim();
	}
	return undefined;
}

/** The text of a marked user message as the user wrote it, else undefined. */
function rawBody(text: string): string | undefined {
	const at = text.indexOf(RAW_WEB_MESSAGE_MARKER);
	if (at < 0) return undefined;
	let body = text.slice(at + RAW_WEB_MESSAGE_MARKER.length).replace(TAG, "");
	const close = body.lastIndexOf("</user_input>");
	if (close >= 0) body = body.slice(0, close);
	return body.trim();
}

/**
 * `/runbatch` on a local or API model: the conversation as a plain chat, so
 * the model sees only the user's prompt, the batches and its own replies.
 * Marked user messages are reduced to what the user wrote, assistant
 * messages to their text, and tool calls, tool results and empty turns are
 * dropped. Adjacent turns of the same role are joined, since chat templates
 * expect user and assistant to alternate. The caller also drops the system
 * prompt and the tools. Undefined when the newest user message is not marked.
 */
export function toRawChatMessages<M extends { role: string; content: unknown }>(
	messages: ReadonlyArray<M>,
): Array<{ role: "user" | "assistant"; text: string }> | undefined {
	if (extractRawWebMessage(messages) === undefined) return undefined;
	const out: Array<{ role: "user" | "assistant"; text: string }> = [];
	for (const m of messages) {
		if (m.role !== "user" && m.role !== "assistant") continue;
		const full = partText(m.content);
		const text = (m.role === "user" ? (rawBody(full) ?? full) : full).trim();
		if (!text) continue;
		const last = out[out.length - 1];
		if (last && last.role === m.role) last.text += `\n\n${text}`;
		else out.push({ role: m.role, text });
	}
	return out;
}

/** Tool a manager's `<handover>` block becomes (copied from clinemin's prompt/manager.ts). */
export const MANAGER_HANDOVER_TOOL = "team_handover";

/** What a manager writes when the whole team's job is done. */
export const MANAGER_DONE_TOKEN = "TEAM DONE";

/** Placeholder bodies of the manager prompt's worked examples; the parser refuses to run them. */
export const MANAGER_EXAMPLE_BODY = "Your message here.";
export const MANAGER_EXAMPLE_COMMAND = "Get-Content src/foo.ts -TotalCount 20";
