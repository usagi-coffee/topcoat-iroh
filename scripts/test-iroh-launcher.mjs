import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";

// Run against the iroh-app example and a fresh Chromium profile with remote debugging.
const debuggerUrl = process.env.IROH_TEST_DEBUGGER || "http://127.0.0.1:9398";
const appUrl = process.env.IROH_TEST_URL || "http://127.0.0.1:3198";
const mode = process.env.IROH_TEST_MODE || "legacy";
if (mode !== "offline")
	assert.ok(
		process.env.IROH_TEST_PEER,
		"Set IROH_TEST_PEER to the example endpoint ID",
	);
const targets = await (await fetch(`${debuggerUrl}/json/list`)).json();
const page = targets.find((t) => t.type === "page");
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((resolve) =>
	ws.addEventListener("open", resolve, { once: true }),
);
let id = 0;
let loads = 0;
const pending = new Map();
const errors = [];
const responses = [];
ws.addEventListener("message", (event) => {
	const message = JSON.parse(event.data);
	if (message.method === "Page.loadEventFired") loads++;
	if (message.id) {
		pending.get(message.id)?.(message);
		pending.delete(message.id);
	}
	if (message.method === "Runtime.exceptionThrown")
		errors.push(message.params.exceptionDetails);
	if (message.method === "ServiceWorker.workerErrorReported")
		errors.push(message.params);
	if (message.method === "Network.responseReceived")
		responses.push({
			url: message.params.response.url,
			status: message.params.response.status,
			worker: message.params.response.fromServiceWorker,
		});
});
const send = (method, params = {}) =>
	new Promise((resolve) => {
		const key = ++id;
		pending.set(key, resolve);
		ws.send(JSON.stringify({ id: key, method, params }));
	});
const evaluate = async (expression) => {
	const r = await send("Runtime.evaluate", {
		expression,
		returnByValue: true,
		awaitPromise: true,
	});
	if (r.result?.exceptionDetails)
		throw new Error(JSON.stringify(r.result.exceptionDetails));
	return r.result?.result?.value;
};
const waitFor = async (expression, attempts = 60) => {
	for (let i = 0; i < attempts; i++) {
		if (await evaluate(expression)) return;
		await new Promise((resolve) => setTimeout(resolve, 1000));
	}
	throw new Error(
		"Timeout: " +
			expression +
			"; body=" +
			(await evaluate("document.body?.innerText")) +
			"; errors=" +
			JSON.stringify(errors),
	);
};
await send("Page.enable");
await send("Runtime.enable");
await send("Network.enable");
await send("ServiceWorker.enable");
const reload = async () => {
	const previous = loads;
	await send("Page.reload");
	for (let attempt = 0; attempt < 60; attempt++) {
		if (loads > previous) return;
		await new Promise((resolve) => setTimeout(resolve, 1000));
	}
	throw new Error("Reload did not complete");
};
async function openOfflineLauncher() {
	// The static site is up for installation. No iroh peer or pairing is needed.
	await send("Page.navigate", { url: appUrl });
	await waitFor(
		"navigator.serviceWorker?.controller && document.documentElement.dataset.topcoatState === 'ready'",
	);
	await send("ServiceWorker.stopAllWorkers");
	await send("Network.emulateNetworkConditions", {
		offline: true,
		latency: 0,
		downloadThroughput: 0,
		uploadThroughput: 0,
	});
	const deepLink = new URL("/next?view=full#details", appUrl).href;
	await send("Page.navigate", { url: deepLink });
	await waitFor(
		`location.href === ${JSON.stringify(deepLink)} && document.documentElement.dataset.topcoatState === 'offline'`,
	);
	assert.equal(
		await evaluate(
			"document.querySelector('link[rel=manifest]').getAttribute('href')",
		),
		"/manifest.webmanifest",
	);
	assert.equal(
		await evaluate(
			'fetch("/manifest.webmanifest").then(r => r.json()).then(m => m.start_url)',
		),
		"/",
	);
	assert.notEqual(
		await evaluate("getComputedStyle(document.body).maxWidth"),
		"none",
	);
	assert.ok(
		responses.some(
			({ url, worker }) => worker && url.includes("/next?view=full"),
		),
	);
	await send("Network.emulateNetworkConditions", {
		offline: false,
		latency: 0,
		downloadThroughput: -1,
		uploadThroughput: -1,
	});
	await waitFor("document.documentElement.dataset.topcoatState === 'ready'");
	assert.equal(await evaluate("location.href"), deepLink);
	assert.equal(errors.length, 0, JSON.stringify(errors));
	console.log(
		"The unpaired launcher and manifest opened offline at the original deep link.",
	);
}

async function openConnectedApp() {
	const ticket = process.env.IROH_TEST_TICKET;
	if (mode === "custom" || mode === "identity")
		assert.ok(ticket, "Set IROH_TEST_TICKET to the example endpoint ticket");
	const secret =
		"9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60";
	const fragment =
		mode === "custom"
			? ""
			: mode === "identity"
				? `#ticket=${encodeURIComponent(ticket)}&secret=${secret}&tab=files`
				: mode === "configured"
					? ""
					: `#endpoint=${process.env.IROH_TEST_PEER}`;
	await send("Page.navigate", { url: `${appUrl}/${fragment}` });
	if (mode === "denied") {
		await waitFor(
			'document.documentElement.dataset.topcoatState === "peer-unreachable" || document.body?.textContent.includes("App connection failed") || document.querySelector("[role=status]")?.textContent.includes("Error")',
		);
		assert.equal(await evaluate('!!document.querySelector("#tick")'), false);
		console.log("Unlisted client was denied before the app loaded");
	} else {
		await waitFor(
			'document.readyState === "complete" && (document.querySelector("input#ticket") || document.querySelector("#tick"))',
		);
		const customLauncher = mode === "custom";
		if (customLauncher) {
			assert.equal(
				await evaluate('document.querySelector("input#endpoint").value'),
				process.env.IROH_TEST_PEER,
			);
			assert.equal(
				await evaluate('document.querySelector("input#ticket").value'),
				"",
			);
			const fill = async (name, value) =>
				evaluate(
					`{ const input = document.querySelector('input#${name}'); input.value = ${JSON.stringify(value)}; input.dispatchEvent(new Event('input', { bubbles: true })); }`,
				);
			await fill("ticket", ticket);
			await fill("endpoint", process.env.IROH_TEST_PEER);
			await evaluate('document.querySelector("form").requestSubmit()');
			await waitFor(
				'document.querySelector("[role=status]")?.textContent.includes("either an endpoint or a ticket")',
			);
			await fill("endpoint", "");
			await fill("secret", "invalid-secret");
			await evaluate('document.querySelector("form").requestSubmit()');
			await waitFor(
				'document.querySelector("[role=status]")?.textContent && document.querySelector("[role=status]").textContent !== "Connecting..." && !document.querySelector("[role=status]").textContent.includes("either an endpoint or a ticket")',
			);
			await fill("secret", secret);
			await evaluate('document.querySelector("form").requestSubmit()');
		}
		await waitFor(
			'document.querySelector("#tick")?.textContent.match(/Tick: [1-9]/)',
		);
		const peer = await evaluate('document.querySelector("#peer")?.textContent');
		if (customLauncher || mode === "identity")
			assert.equal(
				peer,
				"d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a",
			);
		if (mode === "identity")
			assert.equal(await evaluate("location.hash"), "#tab=files");
		if (mode === "automatic" || mode === "configured")
			assert.match(peer, /^[a-f0-9]{64}$/);
		console.log("Initial page and live updates arrived");
		assert.notEqual(
			await evaluate("getComputedStyle(document.body).maxWidth"),
			"none",
		);
		await evaluate('document.querySelector("#double").click()');
		await waitFor('document.querySelector("#value")?.textContent === "4"');
		await evaluate(
			'document.querySelector("#name").value="across networks"; document.querySelector("#name").dispatchEvent(new Event("input",{bubbles:true}))',
		);
		await waitFor(
			'document.querySelector("#greeting")?.textContent.includes("across networks")',
		);
		assert.deepEqual(
			await evaluate(
				'(async()=> { const r=await fetch("/echo", {method:"POST",body:new Uint8Array([0,128,255])}); return [...new Uint8Array(await r.arrayBuffer())]; })()',
			),
			[0, 128, 255],
		);
		console.log("Stylesheet, procedure, shard, binary upload arrived");
		await evaluate(
			'document.querySelector("form[action=\\"/login\\"]").requestSubmit()',
		);
		await waitFor(
			'document.querySelector("#session")?.textContent === "Session: active"',
		);
		await send("ServiceWorker.stopAllWorkers");
		await reload();
		await waitFor(
			'document.querySelector("#session")?.textContent === "Session: active"',
		);
		if (customLauncher || mode === "identity")
			assert.equal(
				await evaluate('document.querySelector("#peer")?.textContent'),
				peer,
			);
		await send("Page.navigate", { url: `${appUrl}/next` });
		await waitFor(
			'document.querySelector("h1")?.textContent === "Another page over iroh"',
		);
		await send("Page.navigate", { url: `${appUrl}/` });
		await waitFor(
			'document.querySelector("#session")?.textContent === "Session: active"',
		);
		await evaluate(
			'document.querySelector("form[action=\\"/logout\\"]").requestSubmit()',
		);
		await waitFor(
			'document.querySelector("#session")?.textContent === "Session: none"',
		);
		console.log(
			"Forms, redirects, sessions after worker restart, navigation, and logout worked",
		);
		assert.equal(errors.length, 0, JSON.stringify(errors));
		assert.ok(
			responses.some(
				(response) => response.worker && response.url.endsWith("/next"),
			),
		);
		console.log(
			"App routes and assets were served by the worker; no browser exceptions.",
		);
	}
}

async function openPairedAppWithRelay() {
	const secret = process.env.IROH_TEST_CLIENT_SECRET;
	const client = process.env.IROH_TEST_CLIENT_ID;
	const relay = process.env.IROH_TEST_RELAY;
	assert.ok(
		secret && client && relay,
		"Supply the test client key, ID, and relay",
	);
	const server = process.env.IROH_TEST_PEER;
	await send("Page.navigate", { url: appUrl });
	await waitFor(
		'navigator.serviceWorker?.controller && document.documentElement.dataset.topcoatState === "ready"',
	);
	assert.equal(
		await evaluate('document.querySelector("[name=endpoint]").value'),
		server,
	);
	assert.equal(
		await evaluate('document.querySelector("[name=relay]").value'),
		new URL("/", relay).href,
	);
	const submit = (key) =>
		evaluate(`{
		const form = document.querySelector("form[data-topcoat-connect]");
		for (const [name, value] of Object.entries(${JSON.stringify({ secret: key, relay })})) {
			const input = form.elements.namedItem(name);
			input.value = value;
			input.dispatchEvent(new Event("input", { bubbles: true }));
		}
		form.requestSubmit();
	}`);
	await submit(randomBytes(32).toString("hex"));
	await waitFor(
		'document.documentElement.dataset.topcoatState === "peer-unreachable"',
	);
	assert.equal(
		await evaluate(
			'import("/__topcoat/storage.js").then(({ get }) => get("connection")).then(value => value === undefined)',
		),
		true,
	);
	await submit(secret);
	const checkSession = async () => {
		await waitFor(
			'document.querySelector("#tick")?.textContent.match(/Tick: [1-9]/)',
		);
		assert.equal(
			await evaluate('document.querySelector("#peer").textContent'),
			client,
		);
		assert.deepEqual(
			await evaluate(`(async () => {
				const { get } = await import("/__topcoat/storage.js");
				const { endpoint, relay } = await get("connection");
				return { endpoint, relay };
			})()`),
			{ endpoint: server, relay: new URL("/", relay).href },
		);
		await evaluate('document.querySelector("#double").click()');
		await waitFor('document.querySelector("#value")?.textContent === "4"');
	};
	await checkSession();
	console.log(
		"The paired relay served the page, live updates, and a procedure.",
	);
	const other = await send("Target.createTarget", { url: "about:blank" });
	await send("Target.activateTarget", { targetId: other.result.targetId });
	await waitFor('document.visibilityState === "hidden"');
	await send("ServiceWorker.stopAllWorkers");
	const resumedAt = performance.now();
	await send("Page.bringToFront");
	const tick = 'document.querySelector("#tick")?.textContent';
	for (let i = 0; i < 2; i++) {
		const previous = await evaluate(tick);
		await waitFor(
			`${tick} !== ${JSON.stringify(previous)} && /Tick: [1-9]/.test(${tick})`,
			120,
		);
	}
	const current = Number(
		await evaluate('document.querySelector("#value").textContent'),
	);
	await evaluate('document.querySelector("#double").click()');
	await waitFor(
		`document.querySelector("#value")?.textContent === "${current * 2}"`,
	);
	console.log(
		`On return to the tab, live updates and a procedure resumed in ${((performance.now() - resumedAt) / 1000).toFixed(1)} s.`,
	);
	await send("Target.closeTarget", { targetId: other.result.targetId });
	await reload();
	await checkSession();
	assert.equal(errors.length, 0, JSON.stringify(errors));
	console.log(
		"Paired client received live updates and completed a procedure before and after the worker restart.",
	);
}

try {
	if (mode === "offline") await openOfflineLauncher();
	else if (mode === "relay") await openPairedAppWithRelay();
	else await openConnectedApp();
} finally {
	ws.close();
}
