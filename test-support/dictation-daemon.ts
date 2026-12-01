import { start } from "../server/main.ts";
import type { DictationConnector, DictationUpstream } from "../server/dictation.ts";

export type ProviderEvent =
	| { type: "connect"; id: number; url: string; options: Parameters<DictationConnector>[1] }
	| { type: "sent"; id: number; frame: Record<string, unknown> }
	| { type: "closed" | "buffered"; id: number };

export type ProviderCommand =
	| { type: "open" | "error"; id: number }
	| { type: "buffer"; id: number; bytes: number }
	| { type: "messages"; id: number; frames: object[] };

// Stand-in for just the upstream; the daemon still runs its real HTTP and browser WebSocket server.
// IPC lets a test hold, advance, or fail each provider phase without credentials or network access.
function report(event: ProviderEvent) { process.send!(event); }

class FakeUpstream extends EventTarget implements DictationUpstream {
	id: number;
	readyState: number = WebSocket.CONNECTING;
	bufferedAmount = 0;

	constructor(id: number) {
		super();
		this.id = id;
	}

	send(text: string) {
		if (this.readyState !== WebSocket.OPEN) throw new Error("provider is not open");
		report({ type: "sent", id: this.id, frame: JSON.parse(text) });
	}

	close() {
		this.readyState = WebSocket.CLOSED;
		report({ type: "closed", id: this.id });
		this.dispatchEvent(new Event("close"));
	}
}

const peers = new Map<number, FakeUpstream>();
process.on("message", (command: ProviderCommand) => {
	const peer = peers.get(command.id)!;
	if (command.type === "open") {
		peer.readyState = WebSocket.OPEN;
		peer.dispatchEvent(new Event("open"));
	} else if (command.type === "error") {
		peer.dispatchEvent(new Event("error"));
	} else if (command.type === "buffer") {
		peer.bufferedAmount = command.bytes;
		report({ type: "buffered", id: peer.id });
	} else if (command.type === "messages") {
		for (const frame of command.frames) {
			peer.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(frame) }));
		}
	}
});
// A failed parent must not strand the fixture daemon.
process.once("disconnect", () => process.kill(process.pid, "SIGTERM"));

start({ connectDictation: (url, options) => {
	const id = peers.size + 1;
	const peer = new FakeUpstream(id);
	peers.set(id, peer);
	report({ type: "connect", id, url, options });
	return peer;
} });
