function relayOrigin(value) {
	if (typeof value !== "string") throw new Error("Relay URL must be a string");
	const raw = value.trim();
	if (!raw) return "";
	const url =
		/^https:\/\/[^@/?#\\\s]+\/?$/i.test(raw) &&
		URL.canParse(raw) &&
		new URL(raw);
	if (!url || url.href !== url.origin + "/")
		throw new Error(
			"Use an HTTPS relay origin without a path, credentials, query, or fragment",
		);
	return url.href;
}

export function connectionOptions({
	endpoint = "",
	ticket = "",
	secret = "",
	relay,
}) {
	if ([endpoint, ticket, secret].some((value) => typeof value !== "string"))
		throw new Error("Connection fields must be strings");
	endpoint = endpoint.trim();
	ticket = ticket.trim();
	secret = secret.trim();
	if (!!endpoint === !!ticket)
		throw new Error("Supply either an endpoint or a ticket");
	if (endpoint.length > 8192 || ticket.length > 8192 || secret.length > 256)
		throw new Error("Connection field is too long");
	const settings = { endpoint, ticket, secret };
	if (relay !== undefined) settings.relay = relayOrigin(relay);
	return settings;
}

// Apply saved or bundled relay defaults only to their own destination.
export function withRelayDefault(settings, config) {
	if (
		settings.relay !== undefined ||
		config?.relay === undefined ||
		(!settings.endpoint && !settings.ticket) ||
		(settings.endpoint ?? "") !== (config.endpoint ?? "") ||
		(settings.ticket ?? "") !== (config.ticket ?? "")
	)
		return settings;
	return { ...settings, relay: config.relay };
}

// A link replaces the configured destination as a whole, keeping its fields distinct.
export function connectionSettings(
	fragment,
	config,
	saved,
	{
		fixedDestination = false,
		allowAddressTicket = false,
		recovery = false,
	} = {},
) {
	if (fixedDestination && !config.endpoint && !config.ticket)
		throw new Error("This launcher requires a bundled endpoint or ticket");
	const fromLink =
		!fixedDestination &&
		(fragment.endpoint !== null || fragment.ticket !== null);
	let source = config;
	// A pasted ticket is a deliberate form choice. A new key link belongs
	// to the bundled server and must never be applied to another saved peer.
	if (
		fixedDestination &&
		allowAddressTicket &&
		saved.ticket &&
		fragment.secret == null
	)
		source = saved;
	if (
		!fixedDestination &&
		(saved.endpoint || saved.ticket) &&
		(recovery || (!config.endpoint && !config.ticket))
	)
		source = saved;
	if (fromLink) source = fragment;
	const endpoint = source.endpoint ?? "";
	const ticket = source.ticket ?? "";
	const sameDestination =
		!fromLink &&
		endpoint === (saved.endpoint ?? "") &&
		ticket === (saved.ticket ?? "");
	const secret =
		fragment.secret ?? (sameDestination ? (saved.secret ?? "") : "");
	const settings = { endpoint, ticket, secret };
	const relay = (sameDestination ? saved.relay : undefined) ?? source.relay;
	if (relay !== undefined) settings.relay = relayOrigin(relay);
	return settings;
}

// Recovered navigations wait for an explicit retry. The worker can also serve
// the launcher to an unpaired browser on its first offline visit.
export function initialAction(
	{ mode, recovery, requireIdentity, pathname },
	selection,
) {
	const { settings, fromLink, wasConnected } = selection;
	if (requireIdentity && !settings.secret) return "needs-identity";
	if (recovery && wasConnected && !fromLink) return "peer-unreachable";
	if (fromLink || mode === "auto") return "connect";
	if (
		mode === "standalone" &&
		(settings.endpoint || settings.ticket) &&
		!pathname.startsWith("/__topcoat/")
	)
		return "connect";
	return "ready";
}

// Endpoint and ticket fields were rendered with build-time defaults. Keep the
// pair together and preserve edits made while the worker and storage start.
export function restoreDestination(elements, settings, edited) {
	const inputs = [...elements].filter(
		(input) =>
			["endpoint", "ticket"].includes(input.name) &&
			input.type !== "file" &&
			typeof input.defaultValue === "string",
	);
	if (
		inputs.some(
			(input) => edited.has(input) || input.value !== input.defaultValue,
		)
	)
		return;
	for (const input of inputs) {
		input.defaultValue = settings[input.name];
		input.value = settings[input.name];
	}
}

export function restoreRelay(elements, settings, edited) {
	if (settings.relay === undefined) return;
	for (const input of elements) {
		if (
			input.name !== "relay" ||
			input.type === "file" ||
			typeof input.defaultValue !== "string" ||
			edited.has(input) ||
			input.value !== input.defaultValue
		)
			continue;
		input.defaultValue = settings.relay;
		input.value = settings.relay;
	}
}
