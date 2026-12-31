// Whether this session is in manager mode; read by the web adapter, set by /manager.

let managerMode = false;

/** Turns manager mode on or off for this process. */
export function setManagerMode(on: boolean): void {
	managerMode = on;
}

/** True while /manager is on: web chats then get the manager prompt, not the web prompt. */
export function isManagerMode(): boolean {
	return managerMode;
}
