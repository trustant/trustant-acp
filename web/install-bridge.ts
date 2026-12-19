/**
 * Install bridge: asks the host Trustant page to install an agent that is
 * listed but not installed (Hermes, trustant#331).
 *
 * TruACP runs in an iframe of the Trustant workbench, on another origin. The
 * install belongs to the Trustant server and its UI to the host page, so the
 * chat only posts `{type: "trustant-agent-install", agent}` to its parent and
 * waits for `{type: "trustant-agent-installed", agent}`. Neither message
 * carries anything sensitive, so the host origin need not be known. Standalone
 * (no parent), there is no one to ask.
 */

export const INSTALL_REQUEST = "trustant-agent-install";
export const INSTALLED_MESSAGE = "trustant-agent-installed";

/** Ask the host to install `agent`; false when there is no host page. */
export function requestAgentInstall(agent: string, win: Window = window): boolean {
	if (win.parent === win) return false;
	win.parent.postMessage({ type: INSTALL_REQUEST, agent }, "*");
	return true;
}

/** Call `onInstalled(agent)` when the host reports an install finished. */
export function onAgentInstalled(
	onInstalled: (agent: string) => void,
	win: Window = window,
): () => void {
	const onMessage = (event: MessageEvent): void => {
		if (event.source !== win.parent || win.parent === win) return;
		const data = event.data as { type?: unknown; agent?: unknown } | null;
		if (!data || data.type !== INSTALLED_MESSAGE) return;
		if (typeof data.agent === "string") onInstalled(data.agent);
	};
	win.addEventListener("message", onMessage);
	return () => win.removeEventListener("message", onMessage);
}
