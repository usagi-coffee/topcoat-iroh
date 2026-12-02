export function connectionOptions({ endpoint = "", ticket = "", secret = "" }) {
	if ([endpoint, ticket, secret].some((value) => typeof value !== "string"))
		throw new Error("Connection fields must be strings");
	endpoint = endpoint.trim();
	ticket = ticket.trim();
	secret = secret.trim();
	if (!!endpoint === !!ticket)
		throw new Error("Supply either an endpoint or a ticket");
	if (endpoint.length > 8192 || ticket.length > 8192 || secret.length > 256)
		throw new Error("Connection field is too long");
	return { endpoint, ticket, secret };
}

// A link replaces the configured destination as a whole, keeping its fields distinct.
export function connectionSettings(
	fragment,
	config,
	saved,
	{ fixedDestination = false, recovery = false } = {},
) {
	if (fixedDestination && !config.endpoint && !config.ticket)
		throw new Error("This launcher requires a bundled endpoint or ticket");
	const fromLink =
		!fixedDestination &&
		(fragment.endpoint !== null || fragment.ticket !== null);
	let source = config;
	if (
		!fixedDestination &&
		(saved.endpoint || saved.ticket) &&
		(recovery || (!config.endpoint && !config.ticket))
	)
		source = saved;
	if (fromLink) source = fragment;
	const endpoint = source.endpoint ?? "";
	const ticket = source.ticket ?? "";
	const secret =
		fragment.secret ??
		(!fromLink &&
		endpoint === (saved.endpoint ?? "") &&
		ticket === (saved.ticket ?? "")
			? (saved.secret ?? "")
			: "");
	return { endpoint, ticket, secret };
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
