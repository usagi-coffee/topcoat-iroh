import type { IrohConnection } from "./iroh";

// A page bundle can arrive before an installed launcher's worker updates.
const checkedWorkers = new WeakSet<ServiceWorker>();
function checkForUpdate(worker: ServiceWorker) {
	if (checkedWorkers.has(worker)) return;
	checkedWorkers.add(worker);
	void navigator.serviceWorker
		.getRegistration()
		.then((registration) => registration?.update())
		.catch(() => {});
}

/** Open a live stream on the worker's paired endpoint. Only runtime frames
 * cross the port; the worker owns the key, the bootstrap and its ticket. */
export function workerConnection(
	worker: ServiceWorker,
	url: URL,
	signal: AbortSignal,
): Promise<IrohConnection> {
	return new Promise((resolve, reject) => {
		const { port1: port, port2: remote } = new MessageChannel();
		const id = crypto.randomUUID();
		let closed = false;
		let open = false;
		let read: ((message: string) => void) | undefined;
		let readError: ((error: Error) => void) | undefined;
		let sent: (() => void) | undefined;
		let sendError: ((error: Error) => void) | undefined;
		let timeout: ReturnType<typeof setTimeout>;
		let keepAlive: ReturnType<typeof setTimeout>;

		function close(error = new Error("Worker live connection closed")) {
			if (closed) return;
			closed = true;
			clearTimeout(timeout);
			clearTimeout(keepAlive);
			port.postMessage({ type: "close" });
			port.close();
			reject(error);
			sendError?.(error);
			readError?.(error);
			signal.removeEventListener("abort", stop);
			window.removeEventListener("pagehide", stop);
			window.removeEventListener("online", renew);
			window.removeEventListener("pageshow", renew);
			navigator.serviceWorker.removeEventListener("controllerchange", stop);
			document.removeEventListener("visibilitychange", visible);
		}
		const stop = () => close();
		function renew() {
			if (!open || closed) return;
			clearTimeout(keepAlive);
			clearTimeout(timeout);
			timeout = setTimeout(
				() => close(new Error("Live worker stopped")),
				5_000,
			);
			try {
				worker.postMessage({ type: "keep-live", id });
			} catch {
				stop();
			}
		}
		// Each ServiceWorker.postMessage creates a bounded worker event without
		// radio traffic. Hidden pages can run timers as rarely as once a minute.
		function scheduleRenewal() {
			clearTimeout(timeout);
			clearTimeout(keepAlive);
			keepAlive = setTimeout(renew, document.hidden ? 45_000 : 8_000);
		}
		function visible() {
			if (!document.hidden) renew();
		}
		if (signal.aborted) {
			close();
			remote.close();
			return;
		}
		signal.addEventListener("abort", stop);
		window.addEventListener("pagehide", stop);
		window.addEventListener("online", renew);
		window.addEventListener("pageshow", renew);
		navigator.serviceWorker.addEventListener("controllerchange", stop);
		document.addEventListener("visibilitychange", visible);
		port.onmessage = ({ data }) => {
			switch (data?.type) {
				case "accepted":
					clearTimeout(timeout);
					timeout = setTimeout(
						() => close(new Error("Live bootstrap timed out")),
						45_000,
					);
					break;
				case "open":
					open = true;
					scheduleRenewal();
					resolve({
						close: stop,
						send(message) {
							if (closed)
								return Promise.reject(new Error("Live worker closed"));
							return new Promise<void>((done, fail) => {
								sent = done;
								sendError = fail;
								port.postMessage({ type: "send", message });
							});
						},
						receive() {
							if (closed)
								return Promise.reject(new Error("Live worker closed"));
							return new Promise<string>((done, fail) => {
								read = done;
								readError = fail;
								port.postMessage({ type: "read" });
							});
						},
					});
					break;
				case "message":
					if (!read || typeof data.message !== "string") return close();
					read(data.message);
					read = undefined;
					readError = undefined;
					break;
				case "sent":
					if (!sent) return close();
					sent();
					sent = undefined;
					sendError = undefined;
					break;
				case "pong":
					scheduleRenewal();
					break;
				case "error":
					close(new Error(data.message));
					break;
				default:
					close();
			}
		};
		port.onmessageerror = stop;
		port.addEventListener("close", stop);
		timeout = setTimeout(() => {
			checkForUpdate(worker);
			close(new Error("Live worker did not accept the stream"));
		}, 5_000);
		try {
			worker.postMessage({ type: "open-live", id, url: url.href }, [remote]);
		} catch (error) {
			remote.close();
			close(error instanceof Error ? error : new Error(String(error)));
		}
	});
}
