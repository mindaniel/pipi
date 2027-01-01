// Seals and opens secrets with Windows DPAPI ("dpapi:<base64>"), in memory only; clinemin seals the same way.

import { spawnSync } from "node:child_process";

/** The secret behind a sealed value; a value that is not sealed comes back as it is. */
export function unseal(value: string): string {
	if (!value.startsWith("dpapi:")) return value;
	// The sealed value goes over stdin, never the command line (other programs can read command lines).
	const result = spawnSync(
		"powershell.exe",
		[
			"-NoProfile",
			"-NonInteractive",
			"-Command",
			"Add-Type -AssemblyName System.Security; $in = [Console]::In.ReadToEnd(); [Text.Encoding]::UTF8.GetString([Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String($in.Trim()), $null, 'CurrentUser'))",
		],
		{ input: value.slice("dpapi:".length), encoding: "utf8", windowsHide: true },
	);
	if (result.status !== 0) throw new Error("Windows could not unseal a saved secret.");
	return result.stdout.trim();
}

/**
 * Seals a secret for this Windows user ("dpapi:<base64>"). Other systems have no DPAPI: the value is kept as it
 * is, and the caller writes the file readable by the owner only.
 */
export function seal(value: string): string {
	if (process.platform !== "win32") return value;
	const result = spawnSync(
		"powershell.exe",
		[
			"-NoProfile",
			"-NonInteractive",
			"-Command",
			"Add-Type -AssemblyName System.Security; $in = [Console]::In.ReadToEnd(); [Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Protect([Text.Encoding]::UTF8.GetBytes($in), $null, 'CurrentUser'))",
		],
		{ input: value, encoding: "utf8", windowsHide: true },
	);
	if (result.status !== 0) throw new Error("Windows could not seal a secret.");
	return `dpapi:${result.stdout.trim()}`;
}
