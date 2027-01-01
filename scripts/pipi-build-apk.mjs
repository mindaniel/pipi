#!/usr/bin/env node
// Builds the pipi Android app (packages/coding-agent/src/extensions/pipi/remote/android) into
// remote/web/pipi.apk, with the Android SDK's own tools (no Gradle): aapt2, javac, d8, zipalign, apksigner.
//
// The signing key is made once in ~/.pipi/apk-signing/ and kept out of the repo: an update installs over the
// app only when signed with the same key.
//
// Usage: node scripts/pipi-build-apk.mjs      (needs ANDROID_HOME with build-tools and platforms/android-35)

import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const app = join(root, "packages/coding-agent/src/extensions/pipi/remote/android");
const output = join(root, "packages/coding-agent/src/extensions/pipi/remote/web/pipi.apk");
const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT;
if (!sdk) throw new Error("Set ANDROID_HOME to the Android SDK.");
const newest = (dir) => readdirSync(dir).sort((a, b) => a.localeCompare(b, undefined, { numeric: true })).at(-1);
const tools = join(sdk, "build-tools", newest(join(sdk, "build-tools")));
const androidJar = join(sdk, "platforms", "android-35", "android.jar");
const win = process.platform === "win32";
const tool = (name) => join(tools, win ? (name === "aapt2" || name === "zipalign" ? `${name}.exe` : `${name}.bat`) : name);

function run(command, args) {
	const result = spawnSync(command, args, { stdio: "inherit", shell: win && command.endsWith(".bat") });
	if (result.status !== 0) throw new Error(`${command} failed`);
}

const work = mkdtempSync(join(tmpdir(), "pipi-apk-"));
try {
	// Resources and manifest.
	run(tool("aapt2"), ["compile", join(app, "res/mipmap/ic_launcher.png"), "-o", work]);
	const compiled = readdirSync(work).filter((f) => f.endsWith(".flat")).map((f) => join(work, f));
	const base = join(work, "base.apk");
	run(tool("aapt2"), ["link", "-I", androidJar, "--manifest", join(app, "AndroidManifest.xml"), "-o", base, ...compiled]);

	// Code.
	const classes = join(work, "classes");
	const sources = [];
	const walk = (dir) => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const file = join(dir, entry.name);
			if (entry.isDirectory()) walk(file);
			else if (file.endsWith(".java")) sources.push(file);
		}
	};
	walk(join(app, "src"));
	run("javac", ["--release", "17", "-classpath", androidJar, "-d", classes, ...sources]);
	const classFiles = [];
	const walkClasses = (dir) => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const file = join(dir, entry.name);
			if (entry.isDirectory()) walkClasses(file);
			else if (file.endsWith(".class")) classFiles.push(file);
		}
	};
	walkClasses(classes);
	const dex = join(work, "dex");
	mkdirSync(dex);
	run(tool("d8"), ["--release", "--min-api", "29", "--lib", androidJar, "--output", dex, ...classFiles]);
	run("jar", ["uf", base, "-C", dex, "classes.dex"]);

	// Align and sign.
	const aligned = join(work, "aligned.apk");
	run(tool("zipalign"), ["-f", "-p", "4", base, aligned]);
	const keys = join(homedir(), ".pipi", "apk-signing");
	const keystore = join(keys, "pipi.keystore");
	const passFile = join(keys, "password.txt");
	if (!existsSync(keystore)) {
		mkdirSync(keys, { recursive: true });
		writeFileSync(passFile, randomBytes(18).toString("base64url"), { mode: 0o600 });
		run("keytool", [
			"-genkeypair", "-keystore", keystore, "-alias", "pipi", "-keyalg", "RSA", "-keysize", "2048",
			"-validity", "10000", "-dname", "CN=pipi", "-storepass:file", passFile, "-keypass:file", passFile,
		]);
	}
	run(tool("apksigner"), ["sign", "--ks", keystore, "--ks-pass", `file:${passFile}`, "--v4-signing-enabled", "false", "--out", output, aligned]);
	console.log(`Built ${output}`);
} finally {
	rmSync(work, { recursive: true, force: true });
}
