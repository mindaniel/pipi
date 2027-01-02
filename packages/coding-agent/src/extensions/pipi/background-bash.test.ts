import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { ExtensionAPI, ExtensionToolContext, ToolDefinition } from "../../core/extensions/types.ts";
import { BACKGROUND_MESSAGE, registerBackgroundBash } from "./background-bash.ts";

function setup(afterMs: number) {
	let tool: ToolDefinition | undefined;
	const sent: { customType: string; content: string }[] = [];
	const pi = {
		registerTool: (definition: ToolDefinition) => {
			tool = definition;
		},
		sendMessage: (message: { customType: string; content: string }) => {
			sent.push(message);
		},
	} as unknown as ExtensionAPI;
	registerBackgroundBash(pi, afterMs);
	const ctx = {
		cwd: mkdtempSync(path.join(os.tmpdir(), "pipi-bg-")),
		sessionManager: { getSessionId: () => "s1", getSessionFile: () => undefined },
	} as unknown as ExtensionToolContext;
	const run = async (command: string) => {
		const result = await tool!.execute("t1", { command }, undefined, undefined, ctx);
		return result.content.map((block) => (block.type === "text" ? block.text : "")).join("");
	};
	return { run, sent, name: tool?.name };
}

async function until(check: () => boolean, ms = 10_000): Promise<void> {
	const end = Date.now() + ms;
	while (!check()) {
		if (Date.now() > end) throw new Error("timed out");
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
}

describe("background bash", () => {
	it("replaces bash and runs a quick command as usual", async () => {
		const { run, sent, name } = setup(5000);
		expect(name).toBe("bash");
		expect(await run("echo hi")).toBe("hi\n");
		expect(sent).toEqual([]);
	});

	it("moves a long command to the background and tells pipi when it ends", async () => {
		const { run, sent } = setup(300);
		const started = Date.now();
		const text = await run("echo early; sleep 2; echo late");
		expect(Date.now() - started).toBeLessThan(1800);
		expect(text).toContain("early");
		expect(text).toContain("moved to the background");
		await until(() => sent.length > 0);
		expect(sent[0].customType).toBe(BACKGROUND_MESSAGE);
		expect(sent[0].content).toContain("ended with exit code 0");
		expect(sent[0].content).toContain("late");
	});
});
