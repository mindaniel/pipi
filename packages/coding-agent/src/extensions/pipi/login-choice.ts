// /login on a web-chat model: ask whether to sign in to the site in pipi's browser or use pi's own login.
// Called from interactive mode's /login branch; pi's built-in commands run before any extension sees them.

import { WEB_PROVIDERS } from "./web/providers.ts";

const BROWSER = "Sign in to the website in pipi's browser";
const API = "API key or account login (pi's /login)";

/**
 * Returns true when it handled /login (opened the site's sign-in page), false to let pi's /login run.
 * Only asks when no provider was named and the current model is a web chat.
 */
export async function pipiLoginChoice(
	providerRef: string | undefined,
	currentProvider: string | undefined,
	select: (title: string, options: string[]) => Promise<string | undefined>,
	notify: (message: string) => void,
): Promise<boolean> {
	const web = WEB_PROVIDERS.find((provider) => provider.id === (providerRef ?? currentProvider));
	if (!web) return false;
	const picked = await select(`Log in for ${web.name}`, [BROWSER, API]);
	if (picked !== BROWSER) return picked === undefined;
	const { openWebProviderLogin } = await import("./web/web-login.ts");
	const result = await openWebProviderLogin(web.id);
	notify(
		`${result.outcome === "launched" ? "Opened" : "Brought forward"} ${result.name} (${result.url}) in profile "${result.profile}". Sign in there, then send your message.`,
	);
	return true;
}
