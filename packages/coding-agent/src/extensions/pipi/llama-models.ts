// The model list of pipi's llama.cpp router, ~/.pipi/models.ini, edited by `/llamaserver add` and `remove` so
// a downloaded model can be given by its path wherever it is, without copying it or editing the file by hand.

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export const PRESET_FILE = path.join(os.homedir(), ".pipi", "models.ini");

export interface FoundModel {
	name: string;
	model: string;
	mmproj?: string;
}

/** The .gguf models at a path: the file itself, or every model in the folder and its subfolders. */
export function findModels(target: string, depth = 4): FoundModel[] {
	const full = path.resolve(target);
	if (!statSync(full).isDirectory()) {
		if (!full.toLowerCase().endsWith(".gguf")) return [];
		const dir = path.dirname(full);
		// Any part of a split model stands for the model: llama.cpp is given the first.
		const first = full.replace(/-\d{5}-of-(\d{5})\.gguf$/i, "-00001-of-$1.gguf");
		return [describe(first, readdirSync(dir), 1)];
	}
	const entries = readdirSync(full, { withFileTypes: true });
	const files = entries.filter((e) => !e.isDirectory()).map((e) => e.name);
	const models = files.filter((name) => {
		const lower = name.toLowerCase();
		const part = /-(\d{5})-of-\d{5}\.gguf$/.exec(lower);
		// Projectors and embedding models are not chat models.
		return (
			lower.endsWith(".gguf") &&
			!lower.includes("mmproj") &&
			!lower.includes("embed") &&
			(!part || part[1] === "00001")
		);
	});
	const found = models.map((name) => describe(path.join(full, name), files, models.length));
	if (depth > 0) {
		for (const entry of entries) {
			if (entry.isDirectory()) found.push(...findModels(path.join(full, entry.name), depth - 1));
		}
	}
	return found;
}

/** Named after its folder when it is the only model there, which is usually the shorter, clearer name. */
function describe(model: string, siblings: string[], modelsInFolder: number): FoundModel {
	const dir = path.dirname(model);
	const stem = path.basename(model).replace(/(-\d{5}-of-\d{5})?\.gguf$/i, "");
	const folder = path.basename(dir);
	const name = modelsInFolder === 1 && /-gguf$/i.test(folder) ? folder.replace(/-gguf$/i, "") : stem;
	const projector = siblings.find((f) => /mmproj.*\.gguf$/i.test(f));
	return { name: name.replace(/[[\]]/g, ""), model, mmproj: projector ? path.join(dir, projector) : undefined };
}

function readPreset(file: string): string {
	return existsSync(file) ? readFileSync(file, "utf8") : "; Models for pipi. Edit with /llamaserver add and remove.\n";
}

/** The [name] sections and their model paths, without the [*] defaults. */
export function listModels(file = PRESET_FILE): { name: string; model: string }[] {
	const models: { name: string; model: string }[] = [];
	let section = "";
	for (const line of readPreset(file).split(/\r?\n/)) {
		const header = /^\[(.+)\]\s*$/.exec(line);
		if (header) section = header[1];
		const model = /^model\s*=\s*(.+?)\s*$/.exec(line);
		if (model && section !== "*") models.push({ name: section, model: model[1] });
	}
	return models;
}

/** Appends the models not listed yet (by path) and returns them under the names they were given. */
export function addModels(found: FoundModel[], file = PRESET_FILE): FoundModel[] {
	const existing = listModels(file);
	const paths = new Set(existing.map((m) => path.resolve(m.model).toLowerCase()));
	const names = new Set(existing.map((m) => m.name));
	const added: FoundModel[] = [];
	let text = readPreset(file).trimEnd();
	for (const entry of found) {
		if (paths.has(path.resolve(entry.model).toLowerCase())) continue;
		let name = entry.name;
		for (let i = 2; names.has(name); i++) name = `${entry.name}-${i}`;
		names.add(name);
		text += `\n\n[${name}]\nmodel = ${entry.model}${entry.mmproj ? `\nmmproj = ${entry.mmproj}` : ""}`;
		added.push({ ...entry, name });
	}
	if (added.length) {
		mkdirSync(path.dirname(file), { recursive: true });
		writeFileSync(file, `${text}\n`, "utf8");
	}
	return added;
}

/** Drops one [name] section from the list. The model's files stay on disk. */
export function removeModel(name: string, file = PRESET_FILE): boolean {
	let skipping = false;
	let removed = false;
	const kept = readPreset(file)
		.split(/\r?\n/)
		.filter((line) => {
			const header = /^\[(.+)\]\s*$/.exec(line);
			if (header) {
				skipping = header[1] === name;
				removed ||= skipping;
			}
			return !skipping;
		});
	if (removed) writeFileSync(file, `${kept.join("\n").trimEnd()}\n`, "utf8");
	return removed;
}

/** "64k", "1m", "65536" or "64 K" as a number of tokens; undefined for anything else or under 1024. */
export function parseContext(text: string): number | undefined {
	const match = /^\s*(\d+)\s*([km]?)\s*$/i.exec(text);
	const unit = { k: 1024, m: 1024 * 1024 }[match?.[2].toLowerCase() ?? ""] ?? 1;
	const size = match ? Number(match[1]) * unit : 0;
	return Number.isSafeInteger(size) && size >= 1024 ? size : undefined;
}

/** Sets one model's own ctx-size, which overrides the [*] default. False when the list has no such model. */
export function setContext(name: string, size: number, file = PRESET_FILE): boolean {
	if (!listModels(file).some((m) => m.name === name)) return false;
	let inside = false;
	const lines: string[] = [];
	for (const line of readPreset(file).split(/\r?\n/)) {
		const header = /^\[(.+)\]\s*$/.exec(line);
		if (header) inside = header[1] === name;
		if (inside && /^ctx-size\s*=/.test(line)) continue;
		lines.push(line);
		if (header && inside) lines.push(`ctx-size = ${size}`);
	}
	writeFileSync(file, `${lines.join("\n").trimEnd()}\n`, "utf8");
	return true;
}
