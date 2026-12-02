import assert from "node:assert/strict";
import test from "node:test";

import { launcherDocument, withRecovery } from "./offline.js";
import { forward } from "./transport.js";

const navigation = {
	method: "GET",
	mode: "navigate",
	signal: new AbortController().signal,
};
globalThis.self = { navigator: { onLine: true } };

test("returns the original app response even for failing status codes", async () => {
	const response = new Response("No access", { status: 403 });
	const result = await withRecovery(navigation, () => response, assert.fail);
	assert.equal(result, response);
});

test("recovers a timed-out navigation and aborts its outstanding request", async () => {
	let attempt;
	const reason = await withRecovery(
		navigation,
		(signal) => {
			attempt = signal;
			return new Promise(() => {});
		},
		(state) => state,
		1,
	);
	assert.equal(reason, "peer-unreachable");
	assert.equal(attempt.aborted, true);
});

test("a slow render on a connected peer keeps its original response", async () => {
	const response = await withRecovery(
		navigation,
		async (signal, connected) => {
			connected();
			await new Promise((resolve) => setTimeout(resolve, 10));
			signal.throwIfAborted();
			return new Response("rendered");
		},
		assert.fail,
		1,
	);
	assert.equal(await response.text(), "rendered");
});

test("a disconnected stream still recovers after establishing the peer", async () => {
	const state = await withRecovery(
		navigation,
		(_, connected) => {
			connected();
			throw new Error("transport closed");
		},
		(state) => state,
	);
	assert.equal(state, "peer-unreachable");
});

test("an offline document can open without contacting a peer", async () => {
	self.navigator.onLine = false;
	try {
		const state = await withRecovery(navigation, assert.fail, (state) => state);
		assert.equal(state, "offline");
	} finally {
		self.navigator.onLine = true;
	}
});

test("a failed mutation or subresource is neither replayed nor replaced with HTML", async () => {
	for (const request of [
		{ ...navigation, method: "POST" },
		{ ...navigation, mode: "cors" },
	]) {
		let attempts = 0;
		const error = new Error("peer disconnected");
		await assert.rejects(
			withRecovery(
				request,
				() => {
					attempts++;
					throw error;
				},
				assert.fail,
			),
			error,
		);
		assert.equal(attempts, 1);
	}
});

test("a response the browser cannot deliver retains its diagnostic", async () => {
	const stream = {
		finish() {},
		head: async () =>
			JSON.stringify({ status: 200, headers: [["set-cookie", "session=abc"]] }),
		free() {},
		cancel() {},
	};
	await assert.rejects(
		withRecovery(
			navigation,
			(signal) =>
				forward(
					new Request("https://app.example/", { signal }),
					{ open: async () => stream },
					{ get: async () => null },
				),
			assert.fail,
		),
		/cannot set HTTP cookies/,
	);
});

test("the recovery document retains the deep link and the host's CSP", async () => {
	const html = "<!doctype html><title>Launcher</title>";
	const headers = {
		"content-type": "text/html",
		"content-security-policy": "script-src 'self'",
		"content-encoding": "gzip",
		"content-length": "123",
	};
	const plain = await launcherDocument(new Response(html, { headers }));
	assert.equal(await plain.text(), html);
	const recovered = await launcherDocument(
		new Response(html, { headers }),
		"peer-unreachable",
	);
	assert.equal(recovered.url, "");
	assert.equal(
		recovered.headers.get("content-security-policy"),
		headers["content-security-policy"],
	);
	assert.equal(recovered.headers.get("content-type"), headers["content-type"]);
	assert.equal(recovered.headers.has("content-encoding"), false);
	assert.equal(recovered.headers.has("content-length"), false);
	assert.ok(
		(await recovered.text()).startsWith(`${html}<meta name="topcoat-recovery"`),
	);
});
