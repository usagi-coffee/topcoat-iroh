export class PeerConnectionError extends Error {}

// HTTP and live connections belong to one endpoint. An idle HTTP stream can
// reconnect without tearing down live sessions or registering the key twice.
export function peerClient(createEndpoint) {
	let current;
	let retiring = Promise.resolve();
	return async ({ endpoint, ticket, secret, relay = "" }) => {
		if (
			current &&
			(current.endpoint !== endpoint ||
				current.ticket !== ticket ||
				current.secret !== secret ||
				current.relay !== relay)
		) {
			retiring = current.identity.then(
				(identity) => identity.close(),
				() => {},
			);
			current = undefined;
		}
		if (!current) {
			current = {
				endpoint,
				ticket,
				secret,
				relay,
				identity: retiring.then(() =>
					createEndpoint(secret || undefined, relay || undefined),
				),
			};
		}
		const peer = current;
		let clientEndpoint;
		try {
			clientEndpoint = await peer.identity;
		} catch (error) {
			if (current === peer) current = undefined;
			throw error;
		}
		const stillSelected = () => {
			if (current !== peer) throw new Error("App connection settings changed");
		};
		stillSelected();
		if (peer.connection?.isClosed()) {
			peer.connection = undefined;
			peer.opening = undefined;
		}
		peer.opening ??= clientEndpoint
			.connectHttp(endpoint || undefined, ticket || undefined)
			.then((connection) => {
				peer.connection = connection;
				return connection;
			})
			.catch((error) => {
				peer.opening = undefined;
				if (error instanceof Error)
					throw new PeerConnectionError(error.message, { cause: error });
				throw error;
			});
		const connection = await peer.opening;
		stillSelected();
		return { connection, clientEndpoint };
	};
}
