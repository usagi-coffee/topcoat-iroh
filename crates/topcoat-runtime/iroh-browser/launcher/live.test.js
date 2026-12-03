import assert from "node:assert/strict";
import { on } from "node:events";
import { test } from "node:test";
import { MessageChannel } from "node:worker_threads";
import { liveSessions, serveLive } from "./live.js";

const timeout = { timeout: 5000 };

function session(t, open) {
	const { port1, port2 } = new MessageChannel();
	const replies = on(port1, "message");
	t.after(() => {
		port1.close();
		port2.close();
	});
	const finished = serveLive(port2, open);
	return {
		post: (message) => port1.postMessage(message),
		next: async () => (await replies.next()).value[0],
		finished,
	};
}

function connection() {
	const frame = Promise.withResolvers();
	const write = Promise.withResolvers();
	const reading = Promise.withResolvers();
	const closed = Promise.withResolvers();
	const writes = [];
	let closeCount = 0;
	let freed = false;
	return {
		frame,
		write,
		reading,
		closed,
		writes,
		stream: {
			receive() {
				reading.resolve();
				return frame.promise;
			},
			send(message) {
				writes.push(message);
				return write.promise;
			},
			close() {
				closed.resolve(++closeCount);
			},
			free() {
				assert.equal(freed, false);
				freed = true;
			},
		},
		get closeCount() {
			return closeCount;
		},
		get freed() {
			return freed;
		},
	};
}

test(
	"reads remain responsive while a write awaits acknowledgement",
	timeout,
	async (t) => {
		const transport = connection();
		const page = session(t, async () => transport.stream);
		assert.deepEqual(await page.next(), { type: "open" });
		page.post({ type: "send", message: "first" });
		page.post({ type: "read" });
		await transport.reading.promise;
		assert.deepEqual(transport.writes, ["first"]);
		transport.frame.resolve("snapshot");
		assert.deepEqual(await page.next(), {
			type: "message",
			message: "snapshot",
		});
		transport.write.resolve();
		assert.deepEqual(await page.next(), { type: "sent" });
		page.post({ type: "send", message: "second" });
		assert.deepEqual(await page.next(), { type: "sent" });
		assert.deepEqual(transport.writes, ["first", "second"]);
		page.post({ type: "close" });
		await page.finished;
		assert.equal(transport.closeCount, 1);
	},
);

test(
	"closing a pending open aborts startup and disposes a late result",
	timeout,
	async (t) => {
		const opening = Promise.withResolvers();
		const aborted = Promise.withResolvers();
		const transport = connection();
		const page = session(t, (signal) => {
			signal.addEventListener("abort", aborted.resolve, { once: true });
			return opening.promise;
		});
		page.post({ type: "close" });
		await aborted.promise;
		opening.resolve(transport.stream);
		await transport.closed.promise;
		await page.finished;
		assert.equal(transport.closeCount, 1);
	},
);

test(
	"opening failures reach the page and finish the session",
	timeout,
	async (t) => {
		const page = session(t, async () => {
			throw new Error("peer unavailable");
		});
		const error = await page.next();
		assert.equal(error.type, "error");
		assert.match(error.message, /peer unavailable/);
		await page.finished;
	},
);

test(
	"a failed read closes the stream and reports the failure",
	timeout,
	async (t) => {
		const transport = connection();
		const page = session(t, async () => transport.stream);
		await page.next();
		page.post({ type: "read" });
		await transport.reading.promise;
		transport.frame.reject(new Error("connection lost"));
		const error = await page.next();
		assert.equal(error.type, "error");
		assert.match(error.message, /connection lost/);
		await page.finished;
		assert.equal(transport.closeCount, 1);
	},
);

test(
	"an overlapping send cannot enter the transport or replay its pending write",
	timeout,
	async (t) => {
		const transport = connection();
		const page = session(t, async () => transport.stream);
		await page.next();
		page.post({ type: "send", message: "toggle" });
		page.post({ type: "send", message: "repeat" });
		assert.equal((await page.next()).type, "error");
		transport.write.resolve();
		await page.finished;
		assert.deepEqual(transport.writes, ["toggle"]);
		assert.equal(transport.closeCount, 1);
	},
);

test(
	"closing a tab with a pending read leaves another tab's session usable",
	timeout,
	async (t) => {
		const first = connection();
		const second = connection();
		const a = session(t, async () => first.stream);
		const b = session(t, async () => second.stream);
		await Promise.all([a.next(), b.next()]);
		a.post({ type: "read" });
		await first.reading.promise;
		a.post({ type: "close" });
		await first.closed.promise;
		assert.equal(first.freed, false);
		first.frame.reject(new Error("read interrupted by close"));
		await a.finished;
		assert.equal(first.freed, true);
		assert.equal(second.closeCount, 0);
		b.post({ type: "send", message: "next render" });
		second.write.resolve();
		assert.deepEqual(await b.next(), { type: "sent" });
		assert.deepEqual(second.writes, ["next render"]);
		b.post({ type: "close" });
		await b.finished;
		assert.equal(first.closeCount, 1);
		assert.equal(second.closeCount, 1);
	},
);

test(
	"only the owner can renew a live session, with a new bounded event each time",
	timeout,
	async (t) => {
		const transport = connection();
		const dispatch = liveSessions(async () => transport.stream, 100);
		const { port1, port2 } = new MessageChannel();
		const replies = on(port1, "message");
		t.after(() => {
			port1.close();
			port2.close();
		});
		function event(type, owner = "tab") {
			let lifetime;
			dispatch({
				data: { type, id: "session", url: "/room" },
				source: { type: "window", id: owner },
				ports: type === "open-live" ? [port2] : [],
				waitUntil: (promise) => {
					lifetime = promise;
				},
			});
			return lifetime;
		}
		const start = event("open-live");
		assert.equal((await replies.next()).value[0].type, "accepted");
		assert.equal((await replies.next()).value[0].type, "open");
		assert.equal(event("keep-live", "other tab"), undefined);
		const renewed = event("keep-live");
		await start;
		assert.equal((await replies.next()).value[0].type, "pong");
		assert.equal(transport.closeCount, 0);
		await renewed;
		assert.equal((await replies.next()).value[0].type, "error");
		assert.equal(transport.closeCount, 1);
	},
);
