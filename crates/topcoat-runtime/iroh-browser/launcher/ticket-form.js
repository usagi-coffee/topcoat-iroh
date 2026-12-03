// The markup contains the bundled destination. Keep it available when a user
// clears a ticket, including after a saved ticket has been restored.
export function ticketPreview(elements, inspect) {
	const input = elements.namedItem("addressTicket");
	const endpoint = elements.namedItem("endpoint");
	const relay = elements.namedItem("relay");
	const bundledEndpoint = endpoint?.defaultValue;
	const bundledRelay = relay?.defaultValue;
	const relayReadOnly = relay?.readOnly;
	let previous;
	let revision = 0;
	let pending;

	function update() {
		const ticket = input.value.trim();
		if (previous === ticket) return pending;
		const hadTicket = Boolean(previous);
		previous = ticket;
		const current = ++revision;
		input.setCustomValidity("");
		if (!ticket) {
			if (hadTicket && endpoint) endpoint.value = bundledEndpoint;
			if (hadTicket && relay) {
				relay.value = bundledRelay;
				relay.readOnly = relayReadOnly;
			}
			pending = Promise.resolve(true);
			return pending;
		}
		if (endpoint) endpoint.value = "";
		if (relay) {
			relay.value = "";
			relay.readOnly = true;
		}
		pending = inspect(ticket).then(
			(address) => {
				if (revision !== current) return false;
				if (endpoint) endpoint.value = address.endpoint;
				if (relay) relay.value = address.relay;
				return true;
			},
			(error) => {
				if (revision !== current) return false;
				input.setCustomValidity(error.message ?? String(error));
				return false;
			},
		);
		return pending;
	}

	return {
		update,
		restore(settings, edited, bundledTicket) {
			if (
				!edited.has(input) &&
				input.value === input.defaultValue &&
				!edited.has(relay) &&
				!edited.has(endpoint)
			) {
				input.value =
					settings.ticket === bundledTicket ? "" : (settings.ticket ?? "");
				if (
					!input.value &&
					relay &&
					relay.value === relay.defaultValue &&
					settings.relay !== undefined
				)
					relay.value = settings.relay;
			}
			return update();
		},
	};
}
