/** Loads `pipi attach` only when the command runs (see client.ts). */
export const loadAttachCommand = () => import("./client.ts");
