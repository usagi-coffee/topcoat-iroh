import assert from "node:assert/strict";
import test from "node:test";

import { connect, formSettings, retry, ticketFormSettings } from "./connect.js";
import {
	connectionSettings,
	initialAction,
	restoreDestination,
	restoreRelay,
} from "./settings.js";

test("a key-only form uses the selected destination", () => {
	const selected = { endpoint: "", ticket: "ticket", secret: "first" };
	assert.deepEqual(formSettings({ secret: "second" }, selected), {
		endpoint: "",
		ticket: "ticket",
		secret: "second",
	});
	assert.deepEqual(formSettings({}, selected), selected);
	assert.equal(formSettings({ secret: "" }, selected).secret, "");
});

test("changing destinations clears the previous identity", () => {
	const selected = { endpoint: "one", ticket: "", secret: "its-key" };
	assert.deepEqual(formSettings({ ticket: "two" }, selected), {
		endpoint: "",
		ticket: "two",
		secret: "",
	});
	assert.equal(formSettings({ endpoint: " one " }, selected).secret, "its-key");
});

test("a pinned destination accepts a relay change and explicit reset", () => {
	const selected = {
		endpoint: "home",
		ticket: "",
		secret: "home-key",
		relay: "https://old.example/",
	};
	const updated = formSettings(
		{ endpoint: "other", relay: "https://new.example" },
		selected,
		true,
	);
	assert.deepEqual(updated, { ...selected, relay: "https://new.example/" });
	assert.deepEqual(formSettings({ relay: "" }, updated, true), {
		...selected,
		relay: "",
	});
	assert.deepEqual(formSettings({}, updated, true), updated);
	assert.equal(
		Object.hasOwn(formSettings({ endpoint: "different" }, selected), "relay"),
		false,
	);
});

test("a manual ticket selects its own peer and relay until cleared", async () => {
	const bundled = {
		endpoint: "home",
		ticket: null,
		relay: "https://default.example/",
	};
	const home = { ...bundled, ticket: "", secret: "home-key" };
	const info = { endpoint: "away", relay: "https://away.example/" };
	const inspect = (ticket) => {
		assert.equal(ticket, "route");
		return info;
	};
	const form = {
		addressTicket: " route ",
		endpoint: "untrusted-form-value",
		relay: "https://stale.example/",
	};
	const paired = await ticketFormSettings(
		{ ...form, secret: "away-key" },
		home,
		bundled,
		inspect,
	);
	assert.deepEqual(paired, {
		endpoint: "",
		ticket: "route",
		secret: "away-key",
		relay: info.relay,
	});
	assert.equal(
		(await ticketFormSettings(form, home, bundled, inspect)).secret,
		"",
	);
	assert.deepEqual(
		await ticketFormSettings(form, paired, bundled, inspect),
		paired,
	);
	assert.deepEqual(formSettings({}, paired, true), paired);
	assert.equal(
		(
			await ticketFormSettings(
				{ addressTicket: "new-route" },
				paired,
				bundled,
				() => info,
			)
		).secret,
		paired.secret,
	);

	assert.deepEqual(
		await ticketFormSettings({ addressTicket: " " }, paired, bundled, inspect),
		{
			...home,
			secret: "",
		},
	);
	assert.equal(
		(
			await ticketFormSettings(
				{ addressTicket: "", relay: "" },
				paired,
				bundled,
				inspect,
			)
		).relay,
		"",
	);
	await assert.rejects(
		() =>
			ticketFormSettings(form, paired, bundled, () => {
				throw new Error("Invalid server ticket");
			}),
		/Invalid server ticket/,
	);
});

test("clearing a manual ticket uses a bundled ticket and its optional relay", async () => {
	const bundled = { endpoint: null, ticket: "default-route", relay: null };
	const previous = {
		endpoint: "",
		ticket: "manual-route",
		secret: "manual-key",
	};
	const settings = await ticketFormSettings(
		{ addressTicket: "", secret: "selected-key" },
		previous,
		bundled,
		() => assert.fail("clearing the field should use the bundled destination"),
	);
	assert.deepEqual(settings, {
		endpoint: "",
		ticket: "default-route",
		secret: "selected-key",
	});
});

test("connection errors distinguish validation, missing identity, and a failed peer", async () => {
	const document = new EventTarget();
	let requireIdentity = false;
	document.querySelector = (selector) =>
		selector === "script[data-topcoat-require-identity]" && requireIdentity;
	const states = [];
	document.addEventListener("topcoat:launcher-state", ({ detail }) =>
		states.push(detail.state),
	);
	const attempts = [];
	let response = { error: "invalid key" };
	const worker = {
		scriptURL: "https://home.test/topcoat-sw.js",
		postMessage(settings, [reply]) {
			attempts.push(settings);
			reply.postMessage(response);
			reply.close();
		},
	};
	const browser = {
		onLine: true,
		serviceWorker: {
			controller: worker,
			register: async () => ({}),
		},
	};
	Object.defineProperties(globalThis, {
		document: { configurable: true, value: document },
		isSecureContext: { configurable: true, value: true },
		location: { configurable: true, value: new URL("https://home.test/clock") },
		navigator: { configurable: true, value: browser },
	});

	await assert.rejects(
		connect({
			endpoint: "peer",
			secret: "key",
			relay: "https://relay.example",
		}),
	);
	assert.equal(states.at(-1), "error");
	assert.equal(attempts[0].relay, "https://relay.example/");
	response = { error: "connection failed", state: "peer-unreachable" };
	await assert.rejects(retry());
	assert.equal(states.at(-1), "peer-unreachable");
	assert.deepEqual(attempts[1], attempts[0]);

	requireIdentity = true;
	await assert.rejects(connect({ endpoint: "peer", secret: "" }));
	assert.equal(states.at(-1), "needs-identity");
	assert.equal(attempts.length, 2);
	browser.onLine = false;
	await assert.rejects(retry());
	assert.equal(states.at(-1), "offline");
	assert.equal(attempts.length, 2);
});

test("an unpaired interactive screen still waits when connectivity returns", () => {
	const manual = { mode: "custom", pathname: "/clock", recovery: "offline" };
	const selection = {
		settings: { endpoint: "home", secret: "" },
		wasConnected: false,
	};
	assert.equal(initialAction(manual, selection), "ready");
	assert.equal(
		initialAction({ ...manual, requireIdentity: true }, selection),
		"needs-identity",
	);
});

test("recovered deep links wait for retry even with automatic connection", () => {
	const welcome = {
		mode: "auto",
		pathname: "/clock",
		recovery: "peer-unreachable",
	};
	const selection = {
		settings: { endpoint: "home", secret: "key" },
		wasConnected: true,
	};
	assert.equal(initialAction(welcome, selection), "peer-unreachable");
	assert.equal(
		initialAction(welcome, { ...selection, fromLink: true }),
		"connect",
	);
	assert.equal(
		initialAction({ ...welcome, recovery: null }, selection),
		"connect",
	);
});

test("fixed destinations apply to both connection links and form submissions", () => {
	const config = { endpoint: "home" };
	const saved = { endpoint: "home", secret: "home-key" };
	const link = { endpoint: null, ticket: "other", secret: null };
	const selected = connectionSettings(link, config, saved, {
		fixedDestination: true,
	});
	assert.deepEqual(selected, {
		endpoint: "home",
		ticket: "",
		secret: "home-key",
	});
	assert.deepEqual(formSettings({ ticket: "other" }, selected, true), selected);
	assert.equal(
		formSettings({ endpoint: "other", secret: "new-key" }, selected, true)
			.secret,
		"new-key",
	);
	assert.equal(
		connectionSettings({ ...link, secret: "from-link" }, config, saved, {
			fixedDestination: true,
		}).secret,
		"from-link",
	);
	assert.equal(
		connectionSettings(link, { ticket: "new-home" }, saved, {
			fixedDestination: true,
		}).secret,
		"",
	);
	assert.throws(() =>
		connectionSettings(link, {}, saved, { fixedDestination: true }),
	);
});

test("recovery chooses the saved peer and key even when the bundle has a different default", () => {
	const link = { endpoint: null, ticket: null, secret: null };
	const config = { endpoint: "bundled" };
	const saved = { endpoint: "", ticket: "last-peer", secret: "last-key" };
	const recovery = { recovery: true };
	assert.deepEqual(connectionSettings(link, config, saved, recovery), saved);
	const bundled = { endpoint: "bundled", ticket: "", secret: "" };
	assert.deepEqual(connectionSettings(link, config, saved), bundled);
	assert.deepEqual(
		connectionSettings(link, config, saved, {
			...recovery,
			fixedDestination: true,
		}),
		bundled,
	);
	assert.deepEqual(
		connectionSettings(
			{ ...link, endpoint: "from-link" },
			config,
			saved,
			recovery,
		),
		{
			endpoint: "from-link",
			ticket: "",
			secret: "",
		},
	);
});

test("a recovered form replaces its untouched destination and keeps the key out of its fields", () => {
	const fields = [
		{ name: "endpoint", value: "bundled", defaultValue: "bundled" },
		{ name: "ticket", value: "", defaultValue: "" },
		{ name: "secret", value: "", defaultValue: "" },
	];
	const settings = {
		endpoint: "",
		ticket: "saved-ticket",
		secret: "saved-key",
	};
	const edited = new WeakSet();
	restoreDestination(fields, settings, edited);
	assert.deepEqual(
		fields.map((field) => field.value),
		["", "saved-ticket", ""],
	);
	assert.equal(fields[1].defaultValue, "saved-ticket");

	fields[1].value = "typed-ticket";
	edited.add(fields[1]);
	restoreDestination(fields, { endpoint: "other", ticket: "" }, edited);
	assert.deepEqual(
		fields.map((field) => field.value),
		["", "typed-ticket", ""],
	);
});

test("a relay field restores saved choices while keeping edits made during startup", () => {
	const initial = "https://form.example/";
	const relay = {
		name: "relay",
		type: "url",
		defaultValue: initial,
		value: initial,
	};
	const edited = new WeakSet();
	restoreRelay([relay], {}, edited);
	assert.equal(relay.value, initial);
	restoreRelay([relay], { relay: "https://saved.example/" }, edited);
	assert.equal(relay.value, "https://saved.example/");
	restoreRelay([relay], { relay: "" }, edited);
	assert.equal(relay.value, "");

	relay.value = "https://typed.example/";
	edited.add(relay);
	restoreRelay([relay], { relay: "https://saved.example/" }, edited);
	assert.equal(relay.value, "https://typed.example/");
});
