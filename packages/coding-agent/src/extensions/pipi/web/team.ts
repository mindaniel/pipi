// Manager/worker teams: /manager switches a session to clinemin's manager prompt, and team_run_task hands a
// job to a worker. Each worker is its own pipi process in RPC mode on the provider and model its roster entry
// names, kept alive for the session so a worker keeps its conversation across jobs.
//
// A web-chat manager writes <manager> blocks (TO: <worker>, then the message); the web providers' parser turns
// each block into a team_run_task call. An API-model manager calls team_run_task directly.

import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Type } from "typebox";
import type { ExtensionAPI } from "../../../core/extensions/types.ts";
import { buildManagerSystemPrompt, type ManagerWorkerSummary } from "./manager-prompt.ts";
import { setManagerMode } from "./manager-state.ts";
import { askWorker, type RpcWorker, startRpcWorker } from "./rpc-worker.ts";

/** One worker in the roster (clinemin's team.json format). */
interface RosterWorker {
	agentId: string;
	rolePrompt?: string;
	providerId?: string;
	modelId?: string;
	notes?: string;
	tools?: string[];
}

/** The roster: ~/.pipi/team.json, else clinemin's ~/.cline/team.json. */
function readRoster(): RosterWorker[] {
	for (const file of [path.join(os.homedir(), ".pipi", "team.json"), path.join(os.homedir(), ".cline", "team.json")]) {
		if (!existsSync(file)) continue;
		try {
			const parsed = JSON.parse(readFileSync(file, "utf8")) as { workers?: RosterWorker[] };
			return parsed.workers ?? [];
		} catch {
			// A broken file falls through to the next one.
		}
	}
	return [];
}

const runTaskSchema = Type.Object({
	agentId: Type.String({ description: "Worker name from the roster" }),
	task: Type.String({ description: "The full message for the worker" }),
	continueConversation: Type.Optional(Type.Boolean()),
	runMode: Type.Optional(Type.String()),
	tools: Type.Optional(Type.Array(Type.String())),
});

/** Registers /manager and the team_run_task tool. */
export function registerTeam(pi: ExtensionAPI): void {
	const workers = new Map<string, RpcWorker>();
	let managerOn = false;
	let toolsBefore: string[] | undefined;

	pi.registerTool({
		name: "team_run_task",
		label: "team_run_task",
		description:
			"Send a job to a worker assistant from the roster and wait for its reply. The worker cannot see this conversation: spell out the goal, inputs and the answer you want.",
		parameters: runTaskSchema,
		defaultActive: false,
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const entry = readRoster().find((w) => w.agentId === params.agentId);
			if (!entry) {
				const names = readRoster().map((w) => w.agentId);
				throw new Error(`No worker "${params.agentId}" in the roster. Workers: ${names.join(", ") || "(none)"}.`);
			}
			const worker =
				workers.get(entry.agentId) ??
				startRpcWorker({
					provider: entry.providerId,
					model: entry.modelId,
					sessionDir: path.join(os.homedir(), ".pipi", "workers", entry.agentId),
					cwd: ctx.cwd,
				});
			workers.set(entry.agentId, worker);
			const message =
				!worker.started && entry.rolePrompt ? `Your role: ${entry.rolePrompt}\n\n${params.task}` : params.task;
			const reply = (await askWorker(worker, message, signal)).last;
			return {
				content: [{ type: "text", text: `${entry.agentId} replied:\n\n${reply || "(no reply)"}` }],
				details: {},
			};
		},
	});

	pi.registerCommand("manager", {
		description: "Manager mode on|off: this session delegates to the workers in team.json",
		handler: async (args, ctx) => {
			const value = args.trim().toLowerCase();
			managerOn = value === "on" ? true : value === "off" ? false : !managerOn;
			setManagerMode(managerOn);
			if (managerOn) {
				toolsBefore = pi.getActiveTools();
				pi.setActiveTools(["team_run_task", "powershell", "apply_patch"]);
				const names = readRoster().map((w) => `${w.agentId} (${w.providerId ?? "default"})`);
				ctx.ui.notify(
					`Manager mode on. Workers: ${names.join(", ") || "none: add them to ~/.pipi/team.json"}`,
					"info",
				);
			} else {
				if (toolsBefore) pi.setActiveTools(toolsBefore);
				ctx.ui.notify("Manager mode off.", "info");
			}
		},
	});

	pi.on("before_agent_start", async (event) => {
		if (!managerOn) return undefined;
		const roster: ManagerWorkerSummary[] = readRoster().map((w) => ({
			agentId: w.agentId,
			providerId: w.providerId,
			modelId: w.modelId,
			description: w.rolePrompt?.split("\n")[0],
			notes: w.notes,
			tools: w.tools,
		}));
		return {
			systemPrompt: buildManagerSystemPrompt({
				workers: roster,
				workspaceRoot: event.systemPromptOptions.cwd,
				platform: process.platform,
			}),
		};
	});

	pi.on("session_shutdown", async () => {
		for (const worker of workers.values()) worker.child.kill();
		workers.clear();
	});
}
