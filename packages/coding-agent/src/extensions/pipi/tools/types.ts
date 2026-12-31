// Types the copied apply_patch executor needs.

/** Execution context passed to the executor; pipi only sets the abort signal. */
export interface AgentToolContext {
	signal?: AbortSignal;
	[key: string]: unknown;
}

/** apply_patch tool input: the freeform patch body. */
export interface ApplyPatchInput {
	input: string;
}

/** Runs a patch against files under `cwd` and returns a report. */
export type ApplyPatchExecutor = (input: ApplyPatchInput, cwd: string, context: AgentToolContext) => Promise<string>;
