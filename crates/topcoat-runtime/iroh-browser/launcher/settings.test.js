import assert from "node:assert/strict";
import test from "node:test";

import {
	connectionOptions,
	connectionSettings,
	withRelayDefault,
} from "./settings.js";

const empty = { endpoint: null, ticket: null, secret: null };

test("endpoint and ticket remain separate and are mutually exclusive", () => {
	assert.deepEqual(connectionOptions({ endpoint: " peer " }), {
		endpoint: "peer",
		ticket: "",
		secret: "",
	});
	assert.deepEqual(connectionOptions({ ticket: " ticket " }), {
		endpoint: "",
		ticket: "ticket",
		secret: "",
	});
	assert.throws(() =>
		connectionOptions({ endpoint: "peer", ticket: "ticket" }),
	);
	assert.throws(() => connectionOptions({}));
});

test("a ticket link replaces a configured endpoint without inheriting its identity", () => {
	const saved = { endpoint: "peer", secret: "old identity" };
	assert.deepEqual(
		connectionSettings(
			{ ...empty, ticket: "ticket" },
			{ endpoint: "peer" },
			saved,
		),
		{ endpoint: "", ticket: "ticket", secret: "" },
	);
});

test("an endpoint link replaces a configured ticket", () => {
	assert.deepEqual(
		connectionSettings(
			{ ...empty, endpoint: "peer" },
			{ ticket: "ticket" },
			{},
		),
		{ endpoint: "peer", ticket: "", secret: "" },
	);
});

test("a secret-only link retains the selected destination", () => {
	assert.deepEqual(
		connectionSettings(
			{ ...empty, secret: "identity" },
			{ ticket: "ticket" },
			{},
		),
		{ endpoint: "", ticket: "ticket", secret: "identity" },
	);
});

test("reconnecting retains a saved identity only for the same destination", () => {
	const saved = { endpoint: "peer", ticket: "", secret: "identity" };
	assert.deepEqual(connectionSettings(empty, {}, saved), saved);
	assert.equal(
		connectionSettings(empty, { endpoint: "other" }, saved).secret,
		"",
	);
});

test("the optional relay identifies an HTTPS origin", () => {
	const options = { endpoint: "peer" };
	assert.equal(
		connectionOptions({ ...options, relay: " https://Relay.Example:443 " })
			.relay,
		"https://relay.example/",
	);
	assert.equal(
		connectionOptions({ ...options, relay: "https://relay.example:8443/" })
			.relay,
		"https://relay.example:8443/",
	);
	assert.equal(connectionOptions({ ...options, relay: "  " }).relay, "");
	assert.equal(Object.hasOwn(connectionOptions(options), "relay"), false);
	for (const relay of [
		42,
		"//relay.example",
		"http://relay.example",
		"https://account:password@relay.example",
		"https://@relay.example",
		"https:relay.example",
		"https://relay.example/test/..",
		"https://relay.example/other",
		"https://relay.example/?value=1",
		"https://relay.example/#section",
	]) {
		assert.throws(
			() => connectionOptions({ ...options, relay }),
			String(relay),
		);
	}
});

test("saved relay choices belong to the selected backend", () => {
	const fixed = { fixedDestination: true };
	const config = { endpoint: "home", relay: "https://configured.example/" };
	const saved = { endpoint: "home", relay: "https://saved.example/" };
	const select = (connection) =>
		connectionSettings(empty, config, connection, fixed);
	assert.equal(select(saved).relay, saved.relay);
	assert.equal(select({ ...saved, relay: "" }).relay, "");
	assert.equal(select({ endpoint: "home" }).relay, config.relay);
	assert.equal(select({ ...saved, endpoint: "old-home" }).relay, config.relay);
	assert.equal(
		Object.hasOwn(
			connectionSettings(empty, { endpoint: "other" }, saved, fixed),
			"relay",
		),
		false,
	);
});

test("only a manual-ticket launcher restores its saved server and routes", () => {
	const config = { endpoint: "bundled", relay: "https://default.example/" };
	const saved = {
		endpoint: "",
		ticket: "saved-route",
		relay: "",
		secret: "chosen-key",
	};
	const fixed = { fixedDestination: true };
	const manual = { ...fixed, allowAddressTicket: true };
	const url = { ...empty, endpoint: "unsolicited" };
	assert.deepEqual(connectionSettings(url, config, saved, manual), saved);
	assert.deepEqual(
		connectionSettings(empty, config, saved, { ...manual, recovery: true }),
		saved,
	);
	assert.deepEqual(connectionSettings(url, config, saved, fixed), {
		...config,
		ticket: "",
		secret: "",
	});
	assert.deepEqual(
		connectionSettings(
			{ ...url, secret: "key-for-bundle" },
			config,
			saved,
			manual,
		),
		{
			...config,
			ticket: "",
			secret: "key-for-bundle",
		},
	);
});

test("bookmarks use the bundled relay only for a matching previously paired peer", () => {
	const config = { endpoint: "home", relay: "https://relay.example/" };
	const saved = { endpoint: "home", secret: "key" };
	assert.deepEqual(withRelayDefault(saved, config), {
		...saved,
		relay: config.relay,
	});
	assert.deepEqual(withRelayDefault({ ...saved, relay: "" }, config), {
		...saved,
		relay: "",
	});
	assert.equal(
		withRelayDefault(saved, { ...config, endpoint: "other" }),
		saved,
	);
	assert.equal(withRelayDefault(saved, { ...config, ticket: "ticket" }), saved);
	assert.equal(withRelayDefault(saved, undefined), saved);
	assert.equal(withRelayDefault(saved, { endpoint: "home" }), saved);
});
