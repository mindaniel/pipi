#!/usr/bin/env node
// Copies the phone page (packages/coding-agent/src/extensions/pipi/remote/web) into the `pipi/` folder of a
// GitHub Pages checkout; commit and push that checkout to publish it.
//
// Usage: node scripts/pipi-publish-phone.mjs <pages-checkout>   e.g. a worktree of minh-mobile's gh-pages

import { cpSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const source = resolve(dirname(fileURLToPath(import.meta.url)), "../packages/coding-agent/src/extensions/pipi/remote/web");
const pages = process.argv[2];
if (!pages || !existsSync(pages)) {
	console.error("Usage: node scripts/pipi-publish-phone.mjs <pages-checkout>");
	process.exit(1);
}
const target = join(pages, "pipi");
mkdirSync(target, { recursive: true });
for (const name of readdirSync(source)) cpSync(join(source, name), join(target, name));
console.log(`Copied ${readdirSync(source).length} files to ${target}`);
