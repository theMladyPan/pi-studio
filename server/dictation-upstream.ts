import { Worker, parentPort, workerData } from "node:worker_threads";
import type { MessagePort } from "node:worker_threads";

export const MAX_UPSTREAM_QUEUE_BYTES = 128 * 1024;
export const MAX_PROVIDER_MESSAGE_BYTES = 128 * 1024;
const CLOSE_MS = 250;
const DRAIN_POLL_MS = 5;

// `close` requests teardown; only `exited` proves the transport no longer owns a connection.
export type DictationUpstream = Pick<WebSocket, "readyState" | "bufferedAmount" | "send" | "addEventListener" | "removeEventListener"> & {
	close(immediate?: boolean): void;
	readonly exited: Promise<void>;
};
type Options = { headers: { Authorization: string } };
export type DictationConnector = (url: string, options: Options) => DictationUpstream;

type ToWorker = { type: "send"; text: string } | { type: "received"; bytes: number } | { type: "close" };
type Fault = "error" | "provider" | "capacity";
type FromWorker = { type: "open" | "closed" | Fault } | { type: "message"; text: string } | { type: "drained"; bytes: number };
// Also bound the number of queued messages, including empty or very short strings.
const charge = (text: string) => Math.max(64, Buffer.byteLength(text));

class WorkerUpstream extends EventTarget implements DictationUpstream {
	#worker: Worker;
	#state: number = WebSocket.CONNECTING;
	#queued = 0;
	#closeDeadline?: NodeJS.Timeout;
	#terminating = false;
	readonly exited: Promise<void>;

	constructor(url: string, options: Options) {
		super();
		const worker = this.#worker = new Worker(new URL(import.meta.url), { workerData: { url, options } });
		this.exited = new Promise((resolve) => worker.once("exit", () => {
			clearTimeout(this.#closeDeadline);
			this.#state = WebSocket.CLOSED;
			this.#queued = 0;
			resolve();
			this.dispatchEvent(new Event("close"));
		}));
		worker.on("error", () => this.#fault("error"));
		worker.on("message", (msg: FromWorker) => {
			if (msg.type === "closed") this.close(true);
			else if (msg.type === "drained") this.#queued -= msg.bytes;
			else if (msg.type === "open") {
				if (this.#state !== WebSocket.CONNECTING) return;
				this.#state = WebSocket.OPEN;
				this.dispatchEvent(new Event("open"));
			} else if (msg.type === "message") {
				if (this.#state !== WebSocket.OPEN) return;
				this.dispatchEvent(new MessageEvent("message", { data: msg.text }));
				if (this.#state === WebSocket.OPEN) this.#post({ type: "received", bytes: charge(msg.text) });
			} else this.#fault(msg.type);
		});
	}

	get readyState() { return this.#state; }
	get bufferedAmount() { return this.#queued; }

	send(text: string) {
		if (this.#state !== WebSocket.OPEN) throw new Error("upstream is not open");
		const bytes = charge(text);
		if (this.#queued + bytes > MAX_UPSTREAM_QUEUE_BYTES) {
			this.#fault("capacity");
			return;
		}
		this.#queued += bytes;
		this.#post({ type: "send", text });
	}

	close(immediate = false) {
		if (this.#state === WebSocket.CLOSED || this.#terminating) return;
		if (immediate || this.#state === WebSocket.CONNECTING) {
			clearTimeout(this.#closeDeadline);
			this.#state = WebSocket.CLOSING;
			this.#terminating = true;
			void this.#worker.terminate();
		} else if (this.#state === WebSocket.OPEN) {
			this.#state = WebSocket.CLOSING;
			this.#closeDeadline = setTimeout(() => this.close(true), CLOSE_MS).unref();
			this.#post({ type: "close" });
		}
	}

	#post(msg: ToWorker) { this.#worker.postMessage(msg); }

	#fault(type: Fault) {
		if (this.#state !== WebSocket.CONNECTING && this.#state !== WebSocket.OPEN) return;
		this.dispatchEvent(new Event(type));
		this.close();
	}
}

export function connectDictationUpstream(url: string, options: Options): DictationUpstream & EventTarget {
	return new WorkerUpstream(url, options);
}

function run(port: MessagePort, { url, options }: { url: string; options: Options }) {
	const socket = new WebSocket(url, options);
	let closing = false;
	let inbound = 0;
	let awaitingDrain = 0;
	let drainPoll: NodeJS.Timeout | undefined;
	const post = (msg: FromWorker) => port.postMessage(msg);
	function stopForwarding() {
		closing = true;
		clearTimeout(drainPoll);
	}
	function fault(type: Fault) {
		if (closing) return;
		stopForwarding();
		post({ type });
	}
	function checkDrain() {
		if (socket.bufferedAmount > 0) {
			drainPoll = setTimeout(checkDrain, DRAIN_POLL_MS).unref();
		} else {
			post({ type: "drained", bytes: awaitingDrain });
			awaitingDrain = 0;
			drainPoll = undefined;
		}
	}

	socket.addEventListener("open", () => post({ type: "open" }));
	socket.addEventListener("error", () => fault("error"));
	socket.addEventListener("close", () => {
		stopForwarding();
		post({ type: "closed" });
		port.close();
	});
	socket.addEventListener("message", ({ data }) => {
		if (closing) return;
		// Native WebSocket delivers whole messages; enforce the cap before crossing into the daemon.
		if (typeof data !== "string" || Buffer.byteLength(data) > MAX_PROVIDER_MESSAGE_BYTES) return fault("provider");
		const bytes = charge(data);
		if (inbound + bytes > MAX_UPSTREAM_QUEUE_BYTES) return fault("capacity");
		inbound += bytes;
		post({ type: "message", text: data });
	});
	port.on("message", (msg: ToWorker) => {
		if (msg.type === "close") {
			stopForwarding();
			socket.close();
		} else if (msg.type === "received") inbound -= msg.bytes;
		else if (!closing) {
			if (socket.readyState !== WebSocket.OPEN) return fault("error");
			try {
				socket.send(msg.text);
			} catch {
				return fault("error");
			}
			// A worker receipt alone is not a drain. Keep charging IPC and native sends together.
			awaitingDrain += charge(msg.text);
			drainPoll ??= setTimeout(checkDrain, DRAIN_POLL_MS).unref();
		}
	});
}

if (import.meta.main && parentPort) run(parentPort, workerData);
