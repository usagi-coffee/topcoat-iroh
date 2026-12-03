import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { withRecovery } from "./offline.js";
import { peerClient } from "./peer.js";
import { forward } from "./transport.js";

const settings = {
	endpoint: "home",
	ticket: "",
	secret: "tablet",
	relay: "https://first.example",
};

test("overlapping app and live requests share the pending endpoint and HTTP connection", async (t) => {
	const bind = Promise.withResolvers();
	const dial = Promise.withResolvers();
	const clientEndpoint = { connectHttp: t.mock.fn(() => dial.promise) };
	const create = t.mock.fn(() => bind.promise);
	const connect = peerClient(create);
	const first = connect(settings);
	const second = connect({ ...settings });
	await setImmediate();
	assert.deepEqual(
		create.mock.calls.map((call) => call.arguments),
		[[settings.secret, settings.relay]],
	);
	bind.resolve(clientEndpoint);
	await setImmediate();
	const third = connect(settings);
	await setImmediate();
	assert.deepEqual(
		clientEndpoint.connectHttp.mock.calls.map((call) => call.arguments),
		[[settings.endpoint, undefined]],
	);
	const connection = { isClosed: () => false };
	dial.resolve(connection);
	for (const result of await Promise.all([first, second, third])) {
		assert.equal(result.clientEndpoint, clientEndpoint);
		assert.equal(result.connection, connection);
	}
});

test("a closed HTTP connection redials the ticket on the existing endpoint", async (t) => {
	let closed = false;
	const first = { isClosed: () => closed };
	const renewed = { isClosed: () => false };
	const clientEndpoint = {
		connectHttp: t.mock.fn(async () => (closed ? renewed : first)),
		close: t.mock.fn(),
	};
	const create = t.mock.fn(async () => clientEndpoint);
	const connect = peerClient(create);
	const ticket = {
		endpoint: "",
		ticket: "server-ticket",
		secret: "",
		relay: "",
	};
	assert.equal((await connect(ticket)).connection, first);
	closed = true;
	for (const result of await Promise.all([connect(ticket), connect(ticket)])) {
		assert.equal(result.clientEndpoint, clientEndpoint);
		assert.equal(result.connection, renewed);
	}
	assert.deepEqual(
		create.mock.calls.map((call) => call.arguments),
		[[undefined, undefined]],
	);
	assert.deepEqual(
		clientEndpoint.connectHttp.mock.calls.map((call) => call.arguments),
		[
			[undefined, ticket.ticket],
			[undefined, ticket.ticket],
		],
	);
	assert.equal(clientEndpoint.close.mock.callCount(), 0);
});

test("switching relays waits for the old endpoint to release the paired key", async (t) => {
	const retired = Promise.withResolvers();
	const oldEndpoint = {
		connectHttp: async () => ({ isClosed: () => false }),
		close: t.mock.fn(() => retired.promise),
	};
	const nextEndpoint = { connectHttp: async () => ({ isClosed: () => false }) };
	const create = t.mock.fn(async (_secret, relay) =>
		relay === settings.relay ? oldEndpoint : nextEndpoint,
	);
	const connect = peerClient(create);
	await connect(settings);
	const next = { ...settings, relay: "https://second.example" };
	const pending = Promise.all([connect(next), connect(next)]);
	await setImmediate();
	assert.equal(oldEndpoint.close.mock.callCount(), 1);
	assert.equal(create.mock.callCount(), 1);
	retired.resolve();
	for (const result of await pending)
		assert.equal(result.clientEndpoint, nextEndpoint);
	assert.deepEqual(
		create.mock.calls.map((call) => call.arguments),
		[
			[settings.secret, settings.relay],
			[settings.secret, next.relay],
		],
	);
});

test("a failed device command only redials on a subsequent request", async (t) => {
	const command = t.mock.fn(async () => {
		throw new Error("response lost");
	});
	const dial = t.mock.fn(async () => ({
		isClosed: () => true,
		open: command,
	}));
	dial.mock.mockImplementationOnce(async () => {
		throw new Error("peer unavailable");
	});
	const connect = peerClient(async () => ({ connectHttp: dial }));
	const issue = () => {
		const request = new Request("https://app.example/device/toggle", {
			method: "POST",
		});
		return withRecovery(
			request,
			async () => {
				const { connection } = await connect(settings);
				return forward(request, connection, { get: async () => null });
			},
			() => assert.fail("device command opened the offline launcher"),
		);
	};
	await assert.rejects(issue(), /peer unavailable/);
	assert.equal(dial.mock.callCount(), 1);
	assert.equal(command.mock.callCount(), 0);
	await assert.rejects(issue(), /response lost/);
	await setImmediate();
	assert.equal(dial.mock.callCount(), 2);
	assert.equal(command.mock.callCount(), 1);
});
