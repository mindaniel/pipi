import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	addModels,
	findModels,
	listModels,
	parseContext,
	removeModel,
	setContext,
} from "../src/extensions/pipi/llama-models.ts";

describe("pipi llama.cpp model list", () => {
	let root: string;
	let ini: string;
	const touch = (...parts: string[]) => {
		const file = path.join(root, ...parts);
		mkdirSync(path.dirname(file), { recursive: true });
		writeFileSync(file, "");
		return file;
	};

	beforeEach(() => {
		root = mkdtempSync(path.join(os.tmpdir(), "pipi models "));
		ini = path.join(root, "models.ini");
	});
	afterEach(() => rmSync(root, { recursive: true, force: true }));

	it("finds one entry per model in nested folders, with its projector", () => {
		const first = touch("pub", "Big-GGUF", "Big-Q4-00001-of-00002.gguf");
		touch("pub", "Big-GGUF", "Big-Q4-00002-of-00002.gguf");
		const mmproj = touch("pub", "Big-GGUF", "mmproj-Big.gguf");
		touch("pub", "x", "nomic-embed-text.gguf");
		expect(findModels(root)).toEqual([{ name: "Big", model: first, mmproj }]);
	});

	it("takes any part of a split model as its first part", () => {
		const first = touch("m", "a-00001-of-00002.gguf");
		const second = touch("m", "a-00002-of-00002.gguf");
		expect(findModels(second)[0].model).toBe(first);
	});

	it("adds once, keeps names apart, and removes only the named section", () => {
		writeFileSync(ini, "[*]\nthreads = 64\n");
		const a = touch("one", "m.gguf");
		const b = touch("two", "m.gguf");
		expect(addModels(findModels(a), ini)).toHaveLength(1);
		expect(addModels(findModels(a), ini)).toHaveLength(0);
		expect(addModels(findModels(b), ini)[0].name).toBe("m-2");
		expect(removeModel("m", ini)).toBe(true);
		expect(listModels(ini)).toEqual([{ name: "m-2", model: b }]);
		expect(readFileSync(ini, "utf8")).toContain("[*]\nthreads = 64");
	});

	it("reads sizes and sets one model's context without touching the others", () => {
		expect([parseContext("64k"), parseContext("65536"), parseContext("lots"), parseContext("5")]).toEqual([
			65536,
			65536,
			undefined,
			undefined,
		]);
		expect(parseContext("1m")).toBe(1048576);
		writeFileSync(ini, "[*]\nctx-size = 131072\n\n[a]\nmodel = /a.gguf\n\n[b]\nmodel = /b.gguf\n");
		expect(setContext("a", 32768, ini)).toBe(true);
		expect(setContext("a", 65536, ini)).toBe(true);
		expect(setContext("zzz", 65536, ini)).toBe(false);
		expect(readFileSync(ini, "utf8")).toBe(
			"[*]\nctx-size = 131072\n\n[a]\nctx-size = 65536\nmodel = /a.gguf\n\n[b]\nmodel = /b.gguf\n",
		);
	});
});
