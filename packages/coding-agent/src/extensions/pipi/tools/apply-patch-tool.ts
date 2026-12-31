// The apply_patch tool: applies a "*** Begin Patch" block (the format web chats are taught) to files.

import { Type } from "typebox";
import type { ToolDefinition } from "../../../core/extensions/types.ts";
import { createApplyPatchExecutor } from "./apply-patch.ts";

const applyPatchSchema = Type.Object({
	input: Type.String({
		description:
			"The patch: *** Begin Patch, then *** Update File: / *** Add File: / *** Delete File: sections, then *** End Patch.",
	}),
});

/** pi tool definition for apply_patch, backed by clinemin's patch executor. */
export function createApplyPatchTool(): ToolDefinition<typeof applyPatchSchema> {
	const execute = createApplyPatchExecutor({ restrictToCwd: false });
	return {
		name: "apply_patch",
		label: "apply_patch",
		description:
			"Edit files with a patch block. Use absolute paths after '*** Update File:', '*** Add File:' or '*** Delete File:'. Context lines start with a space, removed lines with '-', added lines with '+'.",
		parameters: applyPatchSchema,
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const text = await execute({ input: params.input }, ctx.cwd, { signal });
			return { content: [{ type: "text", text }], details: {} };
		},
	};
}
