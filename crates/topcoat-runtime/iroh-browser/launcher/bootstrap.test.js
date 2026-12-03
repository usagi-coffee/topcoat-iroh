import assert from "node:assert/strict";
import { test } from "node:test";
import { bootstrapLive } from "./live.js";

const origin = "https://launcher.example";
const address = { id: "home", addrs: [] };
const issued = { address, ticket: "bound-ticket" };

function peer(t, status, reply) {
	const requests = [];
	const writes = [];
	const runtime = { send: t.mock.fn() };
	const connect = t.mock.fn(async () => runtime);
	const getConnection = t.mock.fn(async () => ({
		clientEndpoint: { id: () => "tablet", connect },
		connection: {
			remoteId: () => "home",
			async open(head) {
				requests.push(JSON.parse(head));
				const uploaded = Promise.withResolvers();
				let body = new TextEncoder().encode(JSON.stringify(reply));
				return {
					async write(chunk) {
						writes.push(...chunk);
					},
					finish: uploaded.resolve,
					async head() {
						await uploaded.promise;
						return JSON.stringify({ status, headers: [] });
					},
					async read() {
						const chunk = body;
						body = undefined;
						return chunk;
					},
					cancel() {},
					free() {},
				};
			},
		},
		sessions: {
			get: async () => ({ token: "session", expires: Number.MAX_SAFE_INTEGER }),
		},
	}));
	return {
		requests,
		writes,
		connect,
		runtime,
		getConnection,
		open: (path) =>
			bootstrapLive(path, origin, new AbortController().signal, getConnection),
	};
}

test("same-origin bootstrap sends the paired ID and session and opens the bound runtime ticket", async (t) => {
	for (const url of [
		"/dashboard/live?room=hall",
		origin + "/dashboard/live?room=hall",
	]) {
		const app = peer(t, 200, issued);
		assert.equal(await app.open(url), app.runtime);
		assert.equal(app.requests.length, 1);
		const [request] = app.requests;
		assert.equal(request.method, "POST");
		assert.equal(request.url, origin + "/dashboard/live?room=hall");
		const headers = new Headers(request.headers);
		assert.equal(headers.get("authorization"), "Bearer session");
		assert.equal(headers.get("x-topcoat-iroh"), "true");
		assert.equal(headers.get("content-type"), "application/json");
		assert.equal(
			JSON.parse(new TextDecoder().decode(Uint8Array.from(app.writes))),
			"tablet",
		);
		assert.deepEqual(
			app.connect.mock.calls.map((call) => call.arguments),
			[[JSON.stringify(address), issued.ticket]],
		);
	}
});

test("untrusted bootstrap URLs fail before a paired connection or session is opened", async (t) => {
	const app = peer(t, 200, issued);
	for (const url of [
		"https://outside.example/live",
		"//outside.example/live",
		"http://launcher.example/live",
		"https://name:password@launcher.example/live",
		"blob:https://launcher.example/id",
	]) {
		await assert.rejects(app.open(url), /launcher origin/);
	}
	assert.equal(app.getConnection.mock.callCount(), 0);
});

test("a refusal, redirect, or mismatched runtime ticket ends bootstrap before the runtime dial", async (t) => {
	for (const [status, reply, expected] of [
		[403, issued, /403/],
		[307, issued, /307/],
		[
			200,
			{ ...issued, address: { id: "different-peer" } },
			/Invalid live ticket/,
		],
		[200, { address, ticket: "" }, /Invalid live ticket/],
	]) {
		const app = peer(t, status, reply);
		await assert.rejects(app.open("/live"), expected);
		assert.equal(app.requests.length, 1);
		assert.equal(app.connect.mock.callCount(), 0);
		assert.equal(app.runtime.send.mock.callCount(), 0);
	}
});
