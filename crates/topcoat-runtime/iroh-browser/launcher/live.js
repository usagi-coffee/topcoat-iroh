import { forward } from "./transport.js";

// Each page renews a bounded worker message event while it needs the stream.
// This survives browsers' per-event time limit and releases abandoned tabs.
export function liveSessions(open, leaseMs = 90_000) {
	const sessions = new Map();
	return (event) => {
		const { id, type, url } = event.data;
		if (typeof id !== "string") return;
		let session = sessions.get(id);
		if (type === "open-live") {
			const port = event.ports[0];
			if (!port || session) return;
			session = { owner: event.source.id, abort: new AbortController(), port };
			sessions.set(id, session);
			port.postMessage({ type: "accepted" });
			void serveLive(
				port,
				(signal) => open(url, signal),
				session.abort.signal,
			).finally(() => {
				sessions.delete(id);
				session.release?.();
			});
		} else {
			if (
				!session ||
				session.owner !== event.source.id ||
				session.abort.signal.aborted
			)
				return;
			session.port.postMessage({ type: "pong" });
		}
		session.release?.();
		event.waitUntil(
			new Promise((resolve) => {
				const timeout = setTimeout(() => {
					session.abort.abort();
					resolve();
				}, leaseMs);
				session.release = () => {
					clearTimeout(timeout);
					resolve();
				};
			}),
		);
	};
}

export async function bootstrapLive(path, origin, signal, getConnection) {
	if (typeof path !== "string" || !path.trim())
		throw new Error("Live bootstrap requires a URL");
	const base = new URL(origin);
	const url = new URL(path, base);
	if (
		url.origin !== base.origin ||
		url.protocol !== base.protocol ||
		url.username ||
		url.password
	)
		throw new Error("Live bootstrap requires the launcher origin");
	signal.throwIfAborted();
	const { connection, clientEndpoint, sessions } = await getConnection();
	signal.throwIfAborted();
	const request = new Request(url, {
		method: "POST",
		credentials: "same-origin",
		headers: { "Content-Type": "application/json", "X-Topcoat-Iroh": "true" },
		body: JSON.stringify(clientEndpoint.id()),
		signal,
	});
	const { response } = await forward(request, connection, sessions);
	if (!response.ok) {
		await response.body?.cancel();
		throw new Error(`Iroh bootstrap failed: ${response.status}`);
	}
	const { address, ticket } = await response.json();
	signal.throwIfAborted();
	if (
		address?.id !== connection.remoteId() ||
		typeof ticket !== "string" ||
		!ticket
	)
		throw new Error("Invalid live ticket from the app peer");
	return clientEndpoint.connect(JSON.stringify(address), ticket);
}

// One MessagePort belongs to one tab and one live stream. A pull and a write
// may run concurrently, but each direction accepts only one outstanding frame.
export async function serveLive(port, open, lease) {
	const abort = new AbortController();
	let connection;
	let reading;
	let writing;
	let finish;
	const ended = new Promise((resolve) => {
		finish = resolve;
	});

	function close(error) {
		if (abort.signal.aborted) return;
		abort.abort();
		if (error !== undefined)
			port.postMessage({ type: "error", message: String(error) });
		connection?.close();
		port.close();
		finish();
	}

	port.onmessage = ({ data }) => {
		switch (data?.type) {
			case "close":
				close();
				break;
			case "read":
				if (!connection || reading) return close("Unexpected live read");
				reading = connection.receive().then((message) => {
					reading = undefined;
					if (!abort.signal.aborted)
						port.postMessage({ type: "message", message });
				}, close);
				break;
			case "send":
				if (!connection || writing || typeof data.message !== "string")
					return close("Unexpected live write");
				writing = connection.send(data.message).then(() => {
					writing = undefined;
					if (!abort.signal.aborted) port.postMessage({ type: "sent" });
				}, close);
				break;
			default:
				close("Unknown live message");
		}
	};
	const expired = () => close("Live worker lease expired");
	lease?.addEventListener("abort", expired);
	port.onmessageerror = () => close("Cannot read live message");
	port.addEventListener("close", () => close());
	try {
		connection = await open(abort.signal);
		if (abort.signal.aborted) {
			connection.close();
			return;
		}
		port.postMessage({ type: "open" });
		await ended;
	} catch (error) {
		close(error);
	} finally {
		lease?.removeEventListener("abort", expired);
		// Rust async methods borrow the Wasm handle until their promises settle.
		await Promise.allSettled([reading, writing]);
		connection?.free?.();
	}
}
