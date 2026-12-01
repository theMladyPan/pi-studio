// @ts-nocheck -- lifted byte for byte; annotating it is its own commit.
/**
 * The wire: reading a request body, answering it, and handing back a static file.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { PUBLIC_DIR } from "./paths.ts";
import { MAX_BODY_BYTES } from "./limits.ts";



/** Read and parse a JSON body. Answers 400 or 413 itself and returns null, so the caller stops. */
export async function readJson(req, res) {
	const body = await readBody(req);
	if (body === undefined) {
		fail(res, 413, "body too large");
		return null;
	}
	if (!body.trim()) return {};
	try {
		return JSON.parse(body);
	} catch {
		fail(res, 400, "bad json");
		return null;
	}
}



export function fail(res, status, message) {
	res.writeHead(status, { "Content-Type": "text/plain", "Cache-Control": "no-store" });
	res.end(message);
	return undefined;
}



export function answer(res, status, payload) {
	res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
	res.end(JSON.stringify(payload));
}



/**
 * A file under `public/`, with any extra headers the caller's surface needs. A page that carries a
 * Content Security Policy or a framing rule says so here rather than at four call sites that each have
 * to remember the same four lines.
 */
export function serveStatic(res, file, type, headers) {
	try {
		const body = readFileSync(join(PUBLIC_DIR, file));
		res.writeHead(200, { "Content-Type": type, "Cache-Control": "no-store", ...headers });
		res.end(body);
	} catch (error) {
		console.error(`pi-studio: cannot serve ${file}: ${error.message}`);
		fail(res, 404, "not found");
	}
}



const WEBSOCKET_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

/** Answer a socket asking for a WebSocket upgrade without switching protocols. */
export function rejectUpgrade(socket, status, message) {
	const reason = status === 403 ? "Forbidden" : status === 409 ? "Conflict" : "Bad Request";
	socket.write(
		`HTTP/1.1 ${status} ${reason}\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(message)}\r\nConnection: close\r\nCache-Control: no-store\r\n\r\n${message}`,
	);
	socket.destroy();
}

function encodeWebSocketFrame(opcode, payload = Buffer.alloc(0)) {
	const body = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload));
	let header;
	if (body.length < 126) {
		header = Buffer.from([0x80 | opcode, body.length]);
	} else if (body.length <= 0xffff) {
		header = Buffer.alloc(4);
		header[0] = 0x80 | opcode;
		header[1] = 126;
		header.writeUInt16BE(body.length, 2);
	} else {
		header = Buffer.alloc(10);
		header[0] = 0x80 | opcode;
		header[1] = 127;
		header.writeBigUInt64BE(BigInt(body.length), 2);
	}
	return Buffer.concat([header, body]);
}

export type BoundedWebSocket = {
	write(payload: string, useErrorReserve?: boolean): boolean;
	close(): void;
	readonly destroyed: boolean;
};

type BoundedText = {
	maxMessageBytes: number;
	maxQueuedBytes: number;
	onOpen(client: BoundedWebSocket): void;
	onText(text: string): void;
	onError(reason: "protocol" | "backpressure"): void;
	onClose(): void;
};

function validClosePayload(payload: Buffer): boolean {
	if (payload.length < 2) return payload.length === 0;
	const code = payload.readUInt16BE(0);
	const known = code >= 1000 && code <= 1014 && code !== 1004 && code !== 1005 && code !== 1006;
	const appCode = code >= 3000 && code <= 4999;
	if (!known && !appCode) return false;
	try {
		new TextDecoder("utf-8", { fatal: true }).decode(payload.subarray(2));
		return true;
	} catch {
		return false;
	}
}

/** Strict, bounded text frames for callers carrying untrusted application data. */
function boundedTextReader(socket: Duplex, opts: BoundedText, client: BoundedWebSocket, close: (payload: Buffer) => void) {
	const header = Buffer.alloc(14);
	const message = Buffer.alloc(opts.maxMessageBytes);
	const control = Buffer.alloc(125);
	const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
	let headerBytes = 0;
	let headerSize = 2;
	let payloadLength = 0;
	let frameBytes = 0;
	let messageBytes = 0;
	let fragmented = false;

	return (chunk: Buffer) => {
		let at = 0;
		while (at < chunk.length && !client.destroyed) {
			if (headerBytes < headerSize) {
				const size = Math.min(headerSize - headerBytes, chunk.length - at);
				chunk.copy(header, headerBytes, at, at + size);
				headerBytes += size;
				at += size;
				if (headerBytes < headerSize) return;
				const opcode = header[0] & 15;
				const fin = (header[0] & 128) !== 0;
				const marker = header[1] & 127;
				if (headerSize === 2) {
					if ((header[0] & 0x70) || !(header[1] & 128) ||
						(opcode >= 8 ? opcode > 10 || !fin || marker > 125 : opcode !== (fragmented ? 0 : 1))) {
						return opts.onError("protocol");
					}
					headerSize += 4 + (marker === 126 ? 2 : marker === 127 ? 8 : 0);
					continue;
				}
				const length = marker === 127 ? header.readBigUInt64BE(2) : BigInt(marker === 126 ? header.readUInt16BE(2) : marker);
				if ((marker === 126 && length < 126n) || (marker === 127 && length < 65_536n) ||
					(opcode < 8 && length > BigInt(message.length - messageBytes))) return opts.onError("protocol");
				payloadLength = Number(length);
			}
			const opcode = header[0] & 15;
			const fin = (header[0] & 128) !== 0;
			const payload = opcode >= 8 ? control : message;
			const base = opcode >= 8 ? 0 : messageBytes;
			const take = Math.min(payloadLength - frameBytes, chunk.length - at);
			for (let i = 0; i < take; i++) {
				const pos = frameBytes + i;
				payload[base + pos] = chunk[at + i] ^ header[headerSize - 4 + (pos % 4)];
			}
			frameBytes += take;
			at += take;
			if (frameBytes < payloadLength) return;
			headerBytes = 0;
			headerSize = 2;
			frameBytes = 0;
			if (opcode === 8) {
				const body = control.subarray(0, payloadLength);
				if (!validClosePayload(body)) return opts.onError("protocol");
				return close(body);
			}
			if (opcode === 9) {
				if (socket.writableLength + payloadLength + 2 > opts.maxQueuedBytes - 256) return opts.onError("backpressure");
				socket.write(encodeWebSocketFrame(0xa, control.subarray(0, payloadLength)));
			}
			if (opcode >= 8) continue;
			messageBytes += payloadLength;
			fragmented = !fin;
			if (fragmented) continue;
			let text: string;
			try {
				text = decoder.decode(message.subarray(0, messageBytes));
			} catch {
				return opts.onError("protocol");
			}
			messageBytes = 0;
			opts.onText(text);
		}
	};
}

/**
 * Upgrade one authenticated request to a WebSocket. The returned object keeps the small write shape
 * the board's broadcast helper already knows, so a board tab and a welcome tab differ only in which
 * client set they join.
 *
 * `onMessage`, when given, is what the browser's own frames are handed to: the terminal socket
 * needs the keys the human types. Without it a client frame ends the socket, because the live
 * streams are one-way and a stray frame is a mistake to close over. The bounded text mode receives
 * decoded messages and installs its lifecycle callbacks before consuming any bytes in `head`.
 */
export function upgradeWebSocket(req, socket, head, onMessage?: ((data: Buffer) => void) | BoundedText) {
	const bounded = typeof onMessage === "object" ? onMessage : null;
	const key = req.headers["sec-websocket-key"];
	const upgrade = String(req.headers.upgrade || "").toLowerCase();
	const connection = String(req.headers.connection || "")
		.split(",")
		.map((part) => part.trim().toLowerCase());
	const keyBytes = typeof key === "string" && /^[A-Za-z0-9+/]+={0,2}$/.test(key) && key.length % 4 === 0
		? Buffer.from(key, "base64")
		: Buffer.alloc(0);
	if (
		upgrade !== "websocket" ||
		!connection.includes("upgrade") ||
		keyBytes.length !== 16 ||
		req.headers["sec-websocket-version"] !== "13"
	) {
		rejectUpgrade(socket, 400, "bad websocket handshake");
		return null;
	}

	let closed = false;
	let inbound = Buffer.alloc(0);
	const client = {
		webSocket: true,
		readyState: 1,
		onClose: bounded?.onClose ?? null,
		write(payload, useErrorReserve = false) {
			if (closed || socket.destroyed) return bounded ? false : undefined;
			// Leave room for a small application error and closing frame even under backpressure.
			if (bounded && socket.writableLength + Buffer.byteLength(payload) + 10 > bounded.maxQueuedBytes - (useErrorReserve ? 128 : 256)) return false;
			socket.write(encodeWebSocketFrame(0x1, payload));
			return bounded ? true : undefined;
		},
		ping() {
			if (!closed && !socket.destroyed) socket.write(encodeWebSocketFrame(0x9));
		},
		close(payload?: Buffer) {
			if (closed) return;
			try {
				socket.write(encodeWebSocketFrame(0x8, payload));
			} catch {}
			if (bounded) {
				// Give a stalled peer a short chance to read the terminal event, not an open-ended FIN.
				const deadline = setTimeout(() => socket.destroy(), 1000).unref();
				socket.once("close", () => clearTimeout(deadline));
			}
			socket.end();
			markClosed();
		},
		get writableEnded() {
			return closed || socket.destroyed;
		},
		get destroyed() {
			return closed || socket.destroyed;
		},
	};
	const markClosed = () => {
		if (closed) return;
		closed = true;
		client.readyState = 3;
		client.onClose?.();
	};
	const handleData = (chunk) => {
		inbound = Buffer.concat([inbound, chunk]);
		for (;;) {
			if (inbound.length < 2) return;
			const fin = (inbound[0] & 0x80) !== 0;
			const opcode = inbound[0] & 0x0f;
			const masked = (inbound[1] & 0x80) !== 0;
			if ((inbound[0] & 0x70) !== 0 || ![0, 1, 2, 8, 9, 10].includes(opcode) || !masked) {
				socket.destroy();
				return;
			}
			if (opcode >= 8 && (!fin || (inbound[1] & 0x7f) > 125)) {
				socket.destroy();
				return;
			}
			let payloadLength = inbound[1] & 0x7f;
			let offset = 2;
			if (payloadLength === 126) {
				if (inbound.length < 4) return;
				payloadLength = inbound.readUInt16BE(2);
				offset = 4;
			} else if (payloadLength === 127) {
				if (inbound.length < 10) return;
				const length = inbound.readBigUInt64BE(2);
				if (length > BigInt(Number.MAX_SAFE_INTEGER)) {
					socket.destroy();
					return;
				}
				payloadLength = Number(length);
				offset = 10;
			}
			if (payloadLength > 16 * 1024 * 1024) {
				socket.destroy();
				return;
			}
			const maskLength = masked ? 4 : 0;
			if (inbound.length < offset + maskLength + payloadLength) return;
			let payload = Buffer.from(inbound.subarray(offset + maskLength, offset + maskLength + payloadLength));
			if (masked) {
				const mask = inbound.subarray(offset, offset + 4);
				for (let at = 0; at < payload.length; at++) payload[at] ^= mask[at % 4];
			}
			inbound = Buffer.from(inbound.subarray(offset + maskLength + payloadLength));
			if (opcode === 0x8) {
				if (!validClosePayload(payload)) {
					socket.destroy();
					return;
				}
				client.close();
				return;
			}
			if (opcode === 0x9) {
				if (!closed && !socket.destroyed) socket.write(encodeWebSocketFrame(0xa, payload));
				continue;
			}
			if (opcode === 0xa) continue;
			// Application messages are not used in this direction: the browser only receives live
			// frames, so the server only needs control frames and close codes from it. Continuation
			// frames without a message are not accepted either way. A stray text or binary frame
			// ends a one-way socket, and is handed to the terminal's own handler where one is.
			if (opcode === 0 || opcode === 0x1 || opcode === 0x2) {
				if ((opcode === 0x1 || opcode === 0x2) && typeof onMessage === "function") {
					onMessage(payload);
					continue;
				}
				socket.destroy();
				return;
			}
		}
	};

	const receive = bounded ? boundedTextReader(socket, bounded, client, client.close) : handleData;
	socket.once("close", markClosed);
	socket.once("error", markClosed);
	socket.on("data", receive);
	if (typeof socket.setNoDelay === "function") socket.setNoDelay(true);
	const accept = createHash("sha1").update(`${key}${WEBSOCKET_GUID}`).digest("base64");
	socket.write(
		`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
	);
	bounded?.onOpen(client);
	if (head?.length) receive(head);
	return client;
}

export function send(target, payload) {
	const data = JSON.stringify(payload);
	for (const client of target) {
		// A tab that closed is still in the set for a moment; writing to its dead socket would raise
		// an error nobody is listening for. WebSocket adapters carry the JSON itself. A plain
		// Server-Sent Events response still needs the `data:` framing the EventSource client reads.
		const frame = client.webSocket ? data : `data: ${data}\n\n`;
		if (client.writableEnded || client.destroyed || client.closed) {
			target.delete(client);
			continue;
		}
		try {
			client.write(frame);
		} catch {
			target.delete(client);
		}
	}
}



// ---------- http plumbing --------------------------------------------------

/** Read a body as text, or `undefined` when it outgrew the limit. */
export function readBody(req, limit = MAX_BODY_BYTES) {
	return readBytes(req, limit).then((bytes) => bytes?.toString("utf8"));
}


/**
 * Read a body as the bytes that arrived, or `undefined` when it outgrew the limit. A dropped file is not
 * text, so the body is kept whole rather than decoded into a string a write would mangle.
 */
export function readBytes(req, limit = MAX_BODY_BYTES) {
	return new Promise((done) => {
		const chunks = [];
		let size = 0;
		let oversized = false;
		req.on("data", (chunk) => {
			size += chunk.length;
			if (size > limit) oversized = true;
			else chunks.push(chunk);
		});
		req.on("end", () => done(oversized ? undefined : Buffer.concat(chunks)));
		req.on("error", () => done(undefined));
	});
}
