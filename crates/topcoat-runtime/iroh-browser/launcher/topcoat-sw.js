import { launcherDocument, withRecovery } from "/__topcoat/offline.js";
import { files, version } from "/__topcoat/precache.js";
import { connectionOptions } from "/__topcoat/settings.js";
import { get, set } from "/__topcoat/storage.js";
import init, {
	createEndpoint,
} from "/__topcoat/topcoat_runtime_iroh_browser.js";
import { forward } from "/__topcoat/transport.js";

const cachePrefix = "topcoat-iroh-launcher-";
const cacheName = cachePrefix + version;

async function launcherFile(path) {
	const cache = await caches.open(cacheName);
	return (await cache.match(path)) ?? fetch(path, { integrity: files[path] });
}

// Standalone hosts can edit the destination without rebuilding the launcher.
async function launcherConfig(request) {
	const path = "/__topcoat/config.json";
	const cache = await caches.open(cacheName);
	let response;
	try {
		response = await fetch(request, {
			cache: "no-store",
			signal: AbortSignal.any([request.signal, AbortSignal.timeout(4_000)]),
		});
	} catch (error) {
		if (request.signal.aborted) throw error;
		const saved = await cache.match(path);
		if (!saved) throw error;
		return saved;
	}
	if (response.ok) await cache.put(path, response.clone());
	return response;
}

class PeerConnectionError extends Error {}

let bindings;
let client;

async function connect({ endpoint, ticket, secret }) {
	if (
		client &&
		(client.endpoint !== endpoint ||
			client.ticket !== ticket ||
			client.secret !== secret)
	) {
		const previous = client;
		client = undefined;
		void previous.ready
			.then(async ({ clientEndpoint, connection }) => {
				connection.close();
				await clientEndpoint.close();
			})
			.catch(() => {});
	}
	if (client) {
		const cached = client;
		const current = await cached.ready;
		if (!current.connection.isClosed()) return current;
		if (client === cached) {
			client = undefined;
			void current.clientEndpoint.close();
		}
		return connect({ endpoint, ticket, secret });
	}
	bindings ??= init({
		module_or_path: launcherFile(
			"/__topcoat/topcoat_runtime_iroh_browser_bg.wasm",
		),
	}).catch((error) => {
		bindings = undefined;
		throw error;
	});
	const pending = {
		endpoint,
		ticket,
		secret,
		ready: (async () => {
			await bindings;
			const clientEndpoint = await createEndpoint(secret || undefined);
			try {
				return {
					clientEndpoint,
					connection: await clientEndpoint.connectHttp(
						endpoint || undefined,
						ticket || undefined,
					),
				};
			} catch (error) {
				await clientEndpoint.close();
				clientEndpoint.free();
				if (error instanceof Error)
					throw new PeerConnectionError(error.message, { cause: error });
				throw error;
			}
		})(),
	};
	client = pending;
	try {
		return await pending.ready;
	} catch (error) {
		if (client === pending) client = undefined;
		throw error;
	}
}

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
self.addEventListener("message", (event) => {
	if (event.data?.type !== "configure" || !event.source || !event.ports[0])
		return;
	if (new URL(event.source.url).origin !== self.location.origin) return;
	configuring = configuring.then(async () => {
		try {
			const settings = connectionOptions(event.data);
			const { clientEndpoint } = await connect(settings);
			await set("connection", settings);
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

async function appRequest(request, signal, connected) {
	const settings = (await get("connection")) ?? {
		endpoint: (await get("endpoint")) ?? "",
		ticket: "",
		secret: "",
	};
	const { endpoint, ticket, secret } = settings;
	if (!endpoint && !ticket) {
		if (request.method === "GET" && request.mode === "navigate")
			return launcher();
		throw new Error("Open the launcher to connect to an app");
	}
	const { connection, clientEndpoint } = await connect(
		connectionOptions(settings),
	);
	signal.throwIfAborted();
	connected?.();
	let sessionKey = ticket ? `session:ticket:${ticket}` : `session:${endpoint}`;
	if (secret) sessionKey += `:${clientEndpoint.id()}`;
	return forward(
		signal === request.signal ? request : new Request(request, { signal }),
		connection,
		{
			get: () => get(sessionKey),
			set: (value) => set(sessionKey, value),
		},
	);
}

self.addEventListener("fetch", (event) => {
	const request = event.request;
	const url = new URL(request.url);
	if (url.origin !== self.location.origin) return;
	if (request.method === "GET" && url.pathname === "/__topcoat/config.json") {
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
