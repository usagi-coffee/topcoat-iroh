import { bootstrapLive, liveSessions } from "/__topcoat/live.js";
import { launcherDocument, withRecovery } from "/__topcoat/offline.js";
import { peerClient, PeerConnectionError } from "/__topcoat/peer.js";
import { files, version } from "/__topcoat/precache.js";
import { connectionOptions, withRelayDefault } from "/__topcoat/settings.js";
import { get, set } from "/__topcoat/storage.js";
import init, {
	createEndpoint,
	inspectAddressTicket,
} from "/__topcoat/topcoat_runtime_iroh_browser.js";
import { forward } from "/__topcoat/transport.js";

const cachePrefix = "topcoat-iroh-launcher-";
const cacheName = cachePrefix + version;
const configPath = "/__topcoat/config.json";
let cachedConfig;

async function applyBundledRelay(settings) {
	if (settings.relay !== undefined || (!settings.endpoint && !settings.ticket))
		return settings;
	cachedConfig ??= caches
		.open(cacheName)
		.then((cache) => cache.match(configPath))
		.then((response) => response?.json())
		.catch((error) => {
			cachedConfig = undefined;
			throw error;
		});
	return withRelayDefault(settings, await cachedConfig);
}

async function launcherFile(path) {
	const cache = await caches.open(cacheName);
	return (await cache.match(path)) ?? fetch(path, { integrity: files[path] });
}

// Standalone hosts can edit the destination without rebuilding the launcher.
async function launcherConfig(request) {
	const cache = await caches.open(cacheName);
	let response;
	try {
		response = await fetch(request, {
			cache: "no-store",
			signal: AbortSignal.any([request.signal, AbortSignal.timeout(4_000)]),
		});
	} catch (error) {
		if (request.signal.aborted) throw error;
		const saved = await cache.match(configPath);
		if (!saved) throw error;
		return saved;
	}
	if (response.ok) {
		await cache.put(configPath, response.clone());
		cachedConfig = undefined;
	}
	return response;
}

let bindings;
function loadBindings() {
	bindings ??= init({
		module_or_path: launcherFile(
			"/__topcoat/topcoat_runtime_iroh_browser_bg.wasm",
		),
	}).catch((error) => {
		bindings = undefined;
		throw error;
	});
	return bindings;
}

async function readTicket(ticket) {
	if (typeof ticket !== "string" || ticket.length > 8192)
		throw new Error(
			"Invalid server ticket. Paste the complete endpoint ticket.",
		);
	await loadBindings();
	const info = inspectAddressTicket(ticket);
	try {
		return { endpoint: info.endpoint, relay: info.relay };
	} finally {
		info.free();
	}
}

const connect = peerClient(async (secret, relay) => {
	await loadBindings();
	return createEndpoint(secret, relay);
});

self.addEventListener("install", (event) => {
	event.waitUntil(
		(async () => {
			const cache = await caches.open(cacheName);
			await cache.addAll(
				Object.entries(files).map(
					([file, integrity]) =>
						new Request(file, { cache: "reload", integrity }),
				),
			);
			await self.skipWaiting();
		})(),
	);
});
self.addEventListener("activate", (event) => {
	event.waitUntil(
		(async () => {
			const previous = (await caches.keys()).filter(
				(name) => name.startsWith(cachePrefix) && name !== cacheName,
			);
			await Promise.all(previous.map((name) => caches.delete(name)));
			await self.clients.claim();
		})(),
	);
});
let configuring = Promise.resolve();
const liveMessage = liveSessions(openLive);
self.addEventListener("message", (event) => {
	if (
		event.source?.type !== "window" ||
		new URL(event.source.url).origin !== self.location.origin
	)
		return;
	if (event.data?.type === "open-live" || event.data?.type === "keep-live") {
		liveMessage(event);
		return;
	}
	if (event.data?.type === "inspect-ticket" && event.ports[0]) {
		const port = event.ports[0];
		event.waitUntil(
			readTicket(event.data.ticket).then(
				(info) => port.postMessage(info),
				(error) => port.postMessage({ error: String(error), state: "error" }),
			),
		);
		return;
	}
	if (event.data?.type !== "configure" || !event.ports[0]) return;
	configuring = configuring.then(async () => {
		try {
			const saved = await get("connection");
			const options = withRelayDefault(event.data, saved);
			const settings = connectionOptions(await applyBundledRelay(options));
			const { clientEndpoint, connection } = await connect(settings);
			if (
				["endpoint", "ticket", "secret", "relay"].some(
					(key) => settings[key] !== saved?.[key],
				)
			) {
				// The peer applies its allowlist after QUIC connects. Confirm it
				// accepts a bodyless request before saving a changed pairing.
				try {
					await forward(
						new Request(new URL("/__topcoat/pair", self.location.origin), {
							method: "HEAD",
							credentials: "omit",
							signal: AbortSignal.timeout(10_000),
						}),
						connection,
					);
				} catch (error) {
					throw new PeerConnectionError(
						"Peer did not accept the pairing request",
						{ cause: error },
					);
				}
				await set("connection", settings);
			}
			event.ports[0].postMessage({ ok: true, endpointId: clientEndpoint.id() });
		} catch (error) {
			event.ports[0].postMessage({
				error: String(error),
				state:
					error instanceof PeerConnectionError ? "peer-unreachable" : "error",
			});
		}
	});
	event.waitUntil(configuring);
});

async function launcher(recovery) {
	const shell = await launcherFile("/__topcoat/index.html");
	return {
		response: await launcherDocument(shell, recovery),
		finished: Promise.resolve(),
	};
}

async function savedSettings() {
	await configuring;
	return (
		(await get("connection")) ?? {
			endpoint: (await get("endpoint")) ?? "",
			ticket: "",
			secret: "",
		}
	);
}

async function appConnection(settings) {
	const selected = connectionOptions(await applyBundledRelay(settings));
	const { endpoint, ticket, secret } = selected;
	const { connection, clientEndpoint } = await connect(selected);
	let sessionKey = ticket ? `session:ticket:${ticket}` : `session:${endpoint}`;
	if (secret) sessionKey += `:${clientEndpoint.id()}`;
	return {
		connection,
		clientEndpoint,
		sessions: {
			get: () => get(sessionKey),
			set: (value) => set(sessionKey, value),
		},
	};
}

function openLive(path, signal) {
	return bootstrapLive(path, self.location.origin, signal, async () =>
		appConnection(await savedSettings()),
	);
}

async function appRequest(request, signal, connected) {
	const settings = await savedSettings();
	if (!settings.endpoint && !settings.ticket) {
		if (request.method === "GET" && request.mode === "navigate")
			return launcher();
		throw new Error("Open the launcher to connect to an app");
	}
	const { connection, sessions } = await appConnection(settings);
	signal.throwIfAborted();
	connected?.();
	return forward(
		signal === request.signal ? request : new Request(request, { signal }),
		connection,
		sessions,
	);
}

self.addEventListener("fetch", (event) => {
	const request = event.request;
	const url = new URL(request.url);
	if (url.origin !== self.location.origin) return;
	if (request.method === "GET" && url.pathname === configPath) {
		event.respondWith(launcherConfig(request));
		return;
	}
	if (
		(request.method === "GET" || request.method === "HEAD") &&
		Object.hasOwn(files, url.pathname)
	) {
		event.respondWith(
			launcherFile(url.pathname).then((response) =>
				request.method === "HEAD" ? new Response(null, response) : response,
			),
		);
		return;
	}
	if (
		url.pathname.startsWith("/__topcoat/") ||
		url.pathname === "/topcoat-sw.js"
	)
		return;

	const task = withRecovery(
		request,
		(signal, connected) => appRequest(request, signal, connected),
		launcher,
	);
	event.respondWith(
		task
			.then(({ response }) => response)
			.catch(
				(error) =>
					new Response(
						`App connection failed: ${String(error)}\nReconnect at /__topcoat/index.html`,
						{
							status: 502,
							headers: {
								"Content-Type": "text/plain; charset=utf-8",
								"Cache-Control": "no-store",
							},
						},
					),
			),
	);
	// Keep the worker alive until a streamed response ends or is cancelled.
	event.waitUntil(task.then(({ finished }) => finished).catch(() => {}));
});
