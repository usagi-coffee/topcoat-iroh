import assert from "node:assert/strict";
import { test } from "node:test";
import { ticketPreview } from "./ticket-form.js";

function form(inspect) {
	const fields = {};
	for (const [name, value] of Object.entries({
		addressTicket: "",
		endpoint: "home",
		relay: "https://home.example/",
	})) {
		fields[name] = {
			value,
			defaultValue: value,
			readOnly: name === "endpoint",
			setCustomValidity(message) {
				this.validationMessage = message;
			},
		};
	}
	const preview = ticketPreview({ namedItem: (name) => fields[name] }, inspect);
	return { ...fields, ...preview };
}

test("a restored ticket previews its destination and clearing it restores the bundled route", async () => {
	const route = { endpoint: "other", relay: "https://other.example/" };
	const view = form(async () => route);
	const edited = new WeakSet();
	await view.restore({ ticket: "saved" }, edited);
	assert.equal(view.addressTicket.value, "saved");
	assert.equal(view.endpoint.value, route.endpoint);
	assert.equal(view.relay.value, route.relay);
	assert.equal(view.relay.readOnly, true);

	view.addressTicket.value = "";
	edited.add(view.addressTicket);
	await view.update();
	await view.restore({ ticket: "saved", relay: route.relay }, edited);
	assert.equal(view.addressTicket.value, "");
	assert.equal(view.endpoint.value, "home");
	assert.equal(view.relay.value, "https://home.example/");
	assert.equal(view.relay.readOnly, false);
});

test("a late inspection cannot replace a newer paste or a clear", async () => {
	const work = new Map();
	const view = form((ticket) => {
		const deferred = Promise.withResolvers();
		work.set(ticket, deferred);
		return deferred.promise;
	});
	view.addressTicket.value = "first";
	const first = view.update();
	view.addressTicket.value = "second";
	const second = view.update();
	work.get("second").resolve({ endpoint: "office", relay: "" });
	assert.equal(await second, true);
	work.get("first").reject(new Error("Malformed endpoint ticket"));
	assert.equal(await first, false);
	assert.equal(view.endpoint.value, "office");
	assert.equal(view.relay.value, "");
	assert.equal(view.addressTicket.validationMessage, "");

	view.addressTicket.value = "pending";
	const pending = view.update();
	view.addressTicket.value = "";
	await view.update();
	work.get("pending").resolve({ endpoint: "stale", relay: "" });
	assert.equal(await pending, false);
	assert.equal(view.endpoint.value, "home");
});

test("validation blocks a malformed ticket and preserves a manual edit during restoration", async () => {
	const view = form(async () => {
		throw new Error("Invalid endpoint ticket");
	});
	const edited = new WeakSet([view.addressTicket]);
	view.addressTicket.value = "invalid";
	assert.equal(await view.restore({ ticket: "saved" }, edited), false);
	assert.equal(view.addressTicket.value, "invalid");
	assert.equal(view.endpoint.value, "");
	assert.equal(view.addressTicket.validationMessage, "Invalid endpoint ticket");
	view.addressTicket.value = "";
	assert.equal(await view.update(), true);
	assert.equal(view.addressTicket.validationMessage, "");
});

test("a blank ticket keeps the saved or edited relay for a direct endpoint selection", async () => {
	const view = form(() => assert.fail("blank ticket should not be inspected"));
	const edited = new WeakSet();
	await view.restore({ relay: "https://paired.example/" }, edited);
	assert.equal(view.endpoint.value, "home");
	assert.equal(view.relay.value, "https://paired.example/");
	assert.equal(view.relay.defaultValue, "https://home.example/");
	view.relay.value = "https://manual.example/";
	edited.add(view.relay);
	await view.restore({ ticket: "saved" }, edited);
	assert.equal(view.relay.value, "https://manual.example/");
	assert.equal(view.addressTicket.value, "");
});

test("the optional field stays empty when the bundled destination is itself a ticket", async () => {
	const view = form(() =>
		assert.fail("only a user-provided ticket is previewed"),
	);
	await view.restore({ ticket: "bundled" }, new WeakSet(), "bundled");
	assert.equal(view.addressTicket.value, "");
});
