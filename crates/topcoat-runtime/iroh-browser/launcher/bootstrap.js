import {
	connect,
	inspectAddressTicket,
	openApp,
	prepareLauncher,
	retry,
	setState,
} from "./connect.js";
import { initialAction, restoreDestination, restoreRelay } from "./settings.js";
import { ticketPreview } from "./ticket-form.js";

const script = document.querySelector("script[data-topcoat-launcher]");
const mode = script?.dataset.topcoatLauncher ?? "auto";
const fixed = script?.hasAttribute("data-topcoat-fixed-destination");
const recovery = document.querySelector(
	'meta[name="topcoat-recovery"]',
)?.content;
const messages = {
	ready: "Ready to connect.",
	connecting: "Connecting...",
	offline: "Offline. Reconnect to open the app.",
	"needs-identity": "Enter your client identity to connect.",
	"peer-unreachable": "Could not reach the app. Try connecting again.",
};
const edited = new WeakSet();
const previews = new WeakMap();
let attempted = false;
let submitting = false;
let retryOnReconnect = false;
let editingTicket = false;
let invalidTicket;

function render({ detail: { state, message } }) {
	invalidTicket = undefined;
	const root = document.documentElement;
	root.dataset.topcoatState = state;
	if (state === "connecting") attempted = true;
	for (const element of document.querySelectorAll("[data-topcoat-when]")) {
		element.hidden = !element.dataset.topcoatWhen.split(/\s+/).includes(state);
	}
	const text = message ?? messages[state];
	const statuses = document.querySelectorAll("[data-topcoat-status]");
	if (statuses.length) {
		for (const status of statuses) status.textContent = text;
	} else if (
		state !== "ready" &&
		state !== "connecting" &&
		!(attempted && document.querySelector("form:not([data-topcoat-connect])"))
	) {
		// Preserve the existing role=status convention on welcome screens.
		const status =
			document.querySelector('[role="status"]') ??
			document.body.appendChild(document.createElement("p"));
		status.setAttribute("role", "status");
		status.textContent = text;
	}
	if (
		state === "error" ||
		state === "peer-unreachable" ||
		state === "offline"
	) {
		if (!document.querySelector("form, [data-topcoat-retry]")) {
			const button = document.createElement("button");
			button.type = "button";
			button.dataset.topcoatRetry = "";
			button.dataset.topcoatWhen = "error peer-unreachable offline";
			button.textContent = "Retry";
			document.body.appendChild(button);
		}
	}
}

async function enter(attempt) {
	try {
		await attempt;
		openApp();
	} catch {
		// connect() has already published the failure to the view.
	}
}

function previewFor(form) {
	if (!fixed || !form.elements.namedItem("addressTicket")) return;
	if (!previews.has(form))
		previews.set(form, ticketPreview(form.elements, inspectAddressTicket));
	return previews.get(form);
}

function isTicketField(input) {
	return (
		fixed &&
		input.name === "addressTicket" &&
		input.form?.matches("form[data-topcoat-connect]")
	);
}

async function prepareForms() {
	const selection = await prepareLauncher();
	for (const form of document.querySelectorAll("form[data-topcoat-connect]")) {
		const preview = previewFor(form);
		if (preview) {
			void preview.restore(
				selection.settings,
				edited,
				selection.bundled?.ticket,
			);
			continue;
		}
		restoreRelay(form.elements, selection.settings, edited);
		if (recovery || mode === "standalone") {
			restoreDestination(form.elements, selection.settings, edited);
		}
	}
	return selection;
}

document.addEventListener("topcoat:launcher-state", render);
document.addEventListener("input", ({ target }) => {
	edited.add(target);
	if (!isTicketField(target)) return;
	editingTicket = true;
	if (invalidTicket === target)
		setState(navigator.onLine ? "ready" : "offline");
	void previewFor(target.form).update();
});
document.addEventListener(
	"invalid",
	({ target }) => {
		if (!isTicketField(target)) return;
		setState("error", target.validationMessage);
		invalidTicket = target;
	},
	true,
);
document.addEventListener("submit", async (event) => {
	const form = event.target;
	if (!form.matches("form[data-topcoat-connect]")) return;
	event.preventDefault();
	if (submitting) return;
	submitting = true;
	try {
		const preview = previewFor(form);
		if (preview || recovery || (fixed && form.elements.namedItem("relay")))
			await prepareForms();
		if (preview && !(await preview.update())) {
			form.elements.namedItem("addressTicket").reportValidity();
			return;
		}
		const data = new FormData(form);
		const options = {};
		for (const field of ["endpoint", "ticket", "secret", "relay"]) {
			if (data.has(field)) options[field] = data.get(field);
		}
		if (preview && data.has("addressTicket"))
			options.addressTicket = data.get("addressTicket");
		// An untouched password field stays empty on screen. Recovery can reuse the
		// saved identity for this destination without putting its key into the DOM.
		if (
			recovery &&
			options.secret === "" &&
			!edited.has(form.elements.namedItem("secret"))
		)
			delete options.secret;
		if (preview) editingTicket = false;
		await enter(connect(options));
	} catch (error) {
		setState(navigator.onLine ? "error" : "offline", String(error));
	} finally {
		submitting = false;
	}
});
document.addEventListener("click", (event) => {
	if (!event.target.closest("[data-topcoat-retry]")) return;
	event.preventDefault();
	void enter(retry());
});

async function start() {
	try {
		const selection = await prepareForms();
		if (attempted || submitting) return;
		const action = initialAction(
			{
				mode,
				recovery,
				pathname: location.pathname,
				requireIdentity: script?.hasAttribute("data-topcoat-require-identity"),
			},
			selection,
		);
		retryOnReconnect =
			!editingTicket && (action === "connect" || action === "peer-unreachable");
		if (!navigator.onLine) setState("offline");
		else if (editingTicket && action === "connect") setState("ready");
		else if (action === "connect") await enter(connect());
		else setState(action);
	} catch (error) {
		setState(navigator.onLine ? "error" : "offline", String(error));
	}
}

window.addEventListener("offline", () => setState("offline"));
window.addEventListener("online", () => {
	if (submitting) return;
	if (editingTicket) setState("ready");
	else if (retryOnReconnect || attempted) void enter(retry());
	else void start();
});

await start();
