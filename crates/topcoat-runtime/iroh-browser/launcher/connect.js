// Shared by the generated launcher and custom connection screens.
import { connectionFragment } from "./fragment.js";
import { connectionOptions, connectionSettings } from "./settings.js";
import { get } from "./storage.js";

let installation;
let fragment;
let defaults;
let pending;
let lastOptions;

async function installWorker() {
	const container = navigator.serviceWorker;
	if (!isSecureContext || !container)
		throw new Error("Open this launcher over HTTPS (or localhost).");
	const script = new URL("/topcoat-sw.js", location.href).href;
	const controlsPage = () => container.controller?.scriptURL === script;
	if (!navigator.onLine && controlsPage()) return;
	try {
		const registration = await container.register(script, {
			type: "module",
			scope: "/",
			updateViaCache: "none",
		});
		const installing = registration.installing ?? registration.waiting;
		if (installing) {
			await new Promise((resolve, reject) => {
				const changed = () => {
					if (!["activated", "redundant"].includes(installing.state)) return;
					installing.removeEventListener("statechange", changed);
					if (installing.state === "activated") resolve();
					else reject(new Error("Could not install the launcher"));
				};
				installing.addEventListener("statechange", changed);
				changed();
			});
		}
	} catch (error) {
		// An update check may fail offline while the installed worker still works.
		if (!controlsPage()) throw error;
	}
	if (!controlsPage()) {
		await new Promise((resolve) => {
			const changed = () => {
				if (!controlsPage()) return;
				container.removeEventListener("controllerchange", changed);
				resolve();
			};
			container.addEventListener("controllerchange", changed);
			changed();
		});
	}
}

function prepareWorker() {
	installation ??= installWorker().catch((error) => {
		installation = undefined;
		throw error;
	});
	return installation;
}

function fixedDestination() {
	return Boolean(
		document.querySelector("script[data-topcoat-fixed-destination]"),
	);
}

function allowsAddressTicket() {
	return Boolean(
		document.querySelector("form[data-topcoat-connect] [name=addressTicket]"),
	);
}

async function readDefaults() {
	// Read files through the installed worker so they come from the same bundle.
	await prepareWorker();
	const response = await fetch("/__topcoat/config.json", { cache: "no-store" });
	if (!response.ok) throw new Error("Cannot load connection config");
	const config = await response.json();
	config.relay ??= document.querySelector(
		"form[data-topcoat-connect] [name=relay]",
	)?.defaultValue;
	const saved = (await get("connection")) ?? {
		endpoint: (await get("endpoint")) ?? "",
	};
	const fixed = fixedDestination();
	const settings = connectionSettings(fragment, config, saved, {
		fixedDestination: fixed,
		allowAddressTicket: fixed && allowsAddressTicket(),
		recovery: Boolean(document.querySelector('meta[name="topcoat-recovery"]')),
	});
	return {
		settings,
		bundled: config,
		fromLink: fragment.present && (!fixed || fragment.secret !== null),
		wasConnected:
			Boolean(saved.endpoint || saved.ticket) &&
			settings.endpoint === (saved.endpoint ?? "") &&
			settings.ticket === (saved.ticket ?? ""),
	};
}

export function prepareLauncher() {
	if (!fragment) {
		fragment = connectionFragment(location.href);
		if (fragment.present)
			history.replaceState(history.state, "", fragment.href);
	}
	defaults ??= readDefaults().catch((error) => {
		defaults = undefined;
		throw error;
	});
	return defaults;
}

export function formSettings(options, selected, fixed = false) {
	const endpoint = fixed ? "" : (options.endpoint?.trim() ?? "");
	const ticket = fixed ? "" : (options.ticket?.trim() ?? "");
	const override = Boolean(endpoint || ticket);
	const sameDestination =
		!override || (endpoint === selected.endpoint && ticket === selected.ticket);
	return connectionOptions({
		endpoint: override ? endpoint : selected.endpoint,
		ticket: override ? ticket : selected.ticket,
		relay: options.relay ?? (sameDestination ? selected.relay : undefined),
		secret: options.secret ?? (sameDestination ? selected.secret : ""),
	});
}

export async function ticketFormSettings(options, selected, bundled, inspect) {
	const ticket = options.addressTicket.trim();
	const info = ticket ? await inspect(ticket) : undefined;
	const destination = ticket ? { ticket } : bundled;
	let secret = options.secret;
	if (secret === undefined && selected.secret) {
		const serverId = async (choice) =>
			choice.endpoint ||
			(choice.ticket && (await inspect(choice.ticket)).endpoint);
		const sameTicket =
			destination.ticket && destination.ticket === selected.ticket;
		if (
			sameTicket ||
			(info?.endpoint ?? (await serverId(bundled))) ===
				(await serverId(selected))
		)
			secret = selected.secret;
	}
	return connectionOptions({
		endpoint: destination.endpoint ?? "",
		ticket: destination.ticket ?? "",
		relay: info ? info.relay : (options.relay ?? bundled.relay ?? undefined),
		secret,
	});
}

export async function inspectAddressTicket(ticket) {
	await prepareWorker();
	return workerRequest({ type: "inspect-ticket", ticket });
}

export function setState(state, message) {
	document.dispatchEvent(
		new CustomEvent("topcoat:launcher-state", {
			detail: { state, message },
		}),
	);
}

export function connect(options = {}) {
	if (pending)
		return Promise.reject(new Error("A connection is already pending"));
	lastOptions = options;
	pending = configureOptions(options).finally(() => {
		pending = undefined;
	});
	return pending;
}

export function retry() {
	return connect(lastOptions);
}

async function configureOptions(options) {
	let failure = "error";
	try {
		setState("connecting");
		if (!navigator.onLine)
			throw new Error("Offline. Reconnect to open the app.");
		let settings;
		const fixed = fixedDestination();
		if (
			!fixed &&
			(options.endpoint?.trim() || options.ticket?.trim()) &&
			options.secret !== undefined
		) {
			// A fully specified connection also works without a bundled destination.
			settings = connectionOptions(options);
			await prepareWorker();
		} else {
			const { settings: selected, bundled } = await prepareLauncher();
			settings =
				fixed && allowsAddressTicket() && options.addressTicket !== undefined
					? await ticketFormSettings(
							options,
							selected,
							bundled,
							inspectAddressTicket,
						)
					: formSettings(options, selected, fixed);
		}
		if (
			document.querySelector("script[data-topcoat-require-identity]") &&
			!settings.secret
		) {
			failure = "needs-identity";
			throw new Error("Enter your client identity to connect.");
		}
		const { endpointId } = await workerRequest({
			type: "configure",
			...settings,
		});
		return { endpointId };
	} catch (error) {
		setState(
			navigator.onLine ? (error.state ?? failure) : "offline",
			String(error),
		);
		throw error;
	}
}

function workerRequest(message) {
	return new Promise((resolve, reject) => {
		const channel = new MessageChannel();
		const timeout = setTimeout(() => {
			channel.port1.close();
			reject(
				message.type === "inspect-ticket"
					? new Error("Cannot read the server ticket. Reload the launcher.")
					: Object.assign(
							new Error("Connection timed out. Check that the app is running."),
							{ state: "peer-unreachable" },
						),
			);
		}, 45_000);
		channel.port1.onmessage = ({ data }) => {
			clearTimeout(timeout);
			channel.port1.close();
			if (data.error)
				reject(Object.assign(new Error(data.error), { state: data.state }));
			else resolve(data);
		};
		try {
			const worker = navigator.serviceWorker.controller;
			if (worker?.scriptURL !== new URL("/topcoat-sw.js", location.href).href)
				throw new Error(
					"The launcher is no longer controlling this page. Reload to reconnect.",
				);
			worker.postMessage(message, [channel.port2]);
		} catch (error) {
			clearTimeout(timeout);
			channel.port1.close();
			channel.port2.close();
			reject(error);
		}
	});
}

export function openApp() {
	const path = location.pathname.startsWith("/__topcoat/")
		? "/"
		: location.pathname + location.search;
	const fragment = new URL(connectionFragment(location.href).href).hash;
	const target = new URL(path + fragment, location.href);
	if (
		target.pathname === location.pathname &&
		target.search === location.search
	) {
		// Replacing only a fragment does not fetch the app through the new worker.
		history.replaceState(history.state, "", target.href);
		location.reload();
	} else {
		location.replace(target.href);
	}
}
