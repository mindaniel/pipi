// Which chat on another PC this window controls, if any. Its own file so /update can ask without importing
// the rest of remote control.

import type { ExtensionCommandContext, ExtensionContext } from "../../../core/extensions/types.ts";
import type { RemoteController } from "./controller.ts";

export interface Controlling {
	control: RemoteController;
	/** The local view showing that chat. */
	sessionId: string;
	/** The other PC's name. */
	name: string;
}

let current: Controlling | undefined;

export function getControlling(): Controlling | undefined {
	return current;
}

export function setControlling(value: Controlling | undefined): void {
	current = value;
}

/** True when this window shows the chat controlled on another PC. */
export function controlling(ctx: ExtensionContext): boolean {
	return !!current && ctx.sessionManager.getSessionId() === current.sessionId;
}

/**
 * Runs a command on the controlled PC instead of here; false when this window controls nothing (run it here).
 * Only `/update` is forwarded.
 */
export async function forwardToRemote(ctx: ExtensionCommandContext, command: "update", args: string): Promise<boolean> {
	if (!current || !controlling(ctx)) return false;
	const { control, name } = current;
	if (args) {
		ctx.ui.notify(`Only a plain /update is sent to ${name}; run /update ${args} on that PC.`, "warning");
		return true;
	}
	ctx.ui.notify(`Updating pipi on ${name}… (it restarts itself when there is a new version)`, "info");
	const result = await control.ask(command);
	ctx.ui.notify(`${name}: ${result.b ?? `status ${result.s}`}`, result.s === 200 ? "info" : "error");
	return true;
}
