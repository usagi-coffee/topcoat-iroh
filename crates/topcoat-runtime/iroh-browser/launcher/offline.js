import { AppResponseError } from "./transport.js";

// Bound peer discovery on a navigation. A connected app can take as long as
// needed to render its headers or stream the body.
export async function withRecovery(
	request,
	send,
	launcher,
	timeoutMs = 15_000,
) {
	if (request.method !== "GET" || request.mode !== "navigate")
		return send(request.signal);
	request.signal.throwIfAborted();
	if (self.navigator.onLine === false) return launcher("offline");

	const deadline = new AbortController();
	const signal = AbortSignal.any([request.signal, deadline.signal]);
	let timeout;
	try {
		const expired = new Promise((_, reject) => {
			timeout = setTimeout(() => {
				deadline.abort(new Error("Timed out waiting for the app"));
				reject(deadline.signal.reason);
			}, timeoutMs);
		});
		return await Promise.race([
			send(signal, () => clearTimeout(timeout)),
			expired,
		]);
	} catch (error) {
		if (request.signal.aborted || error instanceof AppResponseError)
			throw error;
		return launcher(
			self.navigator.onLine === false ? "offline" : "peer-unreachable",
		);
	} finally {
		clearTimeout(timeout);
	}
}

export async function launcherDocument(shell, recovery) {
	// Keep the navigation URL and CSP. A synthetic response gets an empty URL,
	// and its body already contains the decoded bytes from the static host.
	const headers = new Headers(shell.headers);
	headers.delete("content-encoding");
	headers.delete("content-length");
	headers.set("Cache-Control", "no-store");
	const body = recovery
		? (await shell.text()) +
			`<meta name="topcoat-recovery" content="${recovery}">`
		: shell.body;
	return new Response(body, { headers });
}
