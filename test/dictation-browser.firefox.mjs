import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { bootDaemon } from "../test-support/daemon.ts";

const repo = fileURLToPath(new URL("../", import.meta.url));
const mic = '[data-id="111111"] .dictate';
const mobileMic = '.card.mobile-open .dictate';

async function waitFor(probe, reason, ms = 5000) {
	const deadline = performance.now() + ms;
	do {
		const found = await probe();
		if (found) return found;
		await delay(40);
	} while (performance.now() < deadline);
	throw new Error(typeof reason === "function" ? reason() : `Timed out waiting for ${reason}`);
}

async function stopChild(child) {
	for (const signal of ["SIGTERM", "SIGKILL"]) {
		if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
		const exited = once(child, "exit", { signal: AbortSignal.timeout(2000) });
		child.kill(signal);
		try {
			await exited;
			return;
		} catch (error) {
			if (error.name !== "AbortError" || signal === "SIGKILL") throw error;
		}
	}
}

async function connectToFirefox(ws) {
	await waitFor(() => {
		assert.notEqual(ws.readyState, WebSocket.CLOSED, "Firefox closed its BiDi socket during setup");
		return ws.readyState === WebSocket.OPEN;
	}, "Firefox BiDi connection");
	let nextId = 0;
	const requests = new Map();
	const errors = [];
	ws.addEventListener("message", (event) => {
		const message = JSON.parse(event.data);
		if (message.method === "log.entryAdded" && message.params.level === "error") errors.push(message.params.text);
		requests.get(message.id)?.(message);
	});
	async function send(method, params = {}) {
		const id = ++nextId;
		try {
			const response = new Promise((resolve) => requests.set(id, resolve));
			ws.send(JSON.stringify({ id, method, params }));
			const message = await Promise.race([response, delay(8000, null, { ref: false })]);
			assert.ok(message, `Firefox did not respond to ${method}`);
			assert.notEqual(message.type, "error", `${method}: ${message.message}`);
			return message.result;
		} finally {
			requests.delete(id);
		}
	}
	await send("session.new", { capabilities: {} });
	await send("session.subscribe", { events: ["log.entryAdded"] });
	const { contexts: [{ context }] } = await send("browsingContext.getTree");
	const command = (method, params) => send(method, { context, ...params });
	async function evaluate(expression) {
		const reply = await send("script.evaluate", { expression, target: { context }, awaitPromise: false });
		assert.equal(reply.type, "success", `${expression}: ${reply.exceptionDetails?.text}`);
		return reply.result.value;
	}
	return {
		errors, evaluate,
		check: async (expression) => assert.equal(await evaluate(expression), true, expression),
		until: (expression) => waitFor(() => evaluate(expression), () => `Timed out: ${expression}\nFirefox errors: ${JSON.stringify(errors)}`),
		navigate: (url) => command("browsingContext.navigate", { url, wait: "complete" }),
		viewport: (width, height) => command("browsingContext.setViewport", { viewport: { width, height } }),
		preload: (fn) => send("script.addPreloadScript", { functionDeclaration: fn.toString() }),
		actions: (source, actions) => command("input.performActions", { actions: [{ ...source, actions }] }),
	};
}

// Runs in the page before any app script. Only the board's sources of data, actions and mic are fake;
// the app, Web Audio context/graph, AudioWorklet, and UI events/layout run in Firefox.
function installFixture() {
	const fx = window.fx = {
		sockets: [], posted: [], captures: [], permission: "ok",
		cards: [
			{ id: "111111", type: "sticky", title: "One", text: "one", status: "answered", w: 550, h: 380 },
			{ id: "222222", type: "sticky", title: "Two", text: "two", status: "answered", w: 550, h: 380 },
		],
	};
	const meta = { mode: "threads", dictationAvailable: false };
	fx.receive = (payload) => fx.events.onmessage(new MessageEvent("message", { data: JSON.stringify(payload) }));
	fx.meta = (patch, snapshot = false) => {
		Object.assign(meta, patch);
		fx.receive(snapshot ? { type: "snapshot", meta, cards: fx.cards } : { type: "meta", meta });
	};
	window.WebSocket = class extends EventTarget {
		static OPEN = 1;
		static CLOSING = 2;
		readyState = 1;
		bufferedAmount = 0;
		frames = [];
		constructor(raw) {
			super();
			this.url = new URL(raw);
			if (this.url.pathname === "/events") {
				fx.events = this;
				setTimeout(() => { this.onopen(); fx.meta({}, true); }, 0);
			} else {
				if (this.url.pathname !== "/dictation") throw new Error(`Unexpected socket ${this.url.pathname}`);
				fx.sockets.push(this);
			}
		}
		send(frame) { this.frames.push(JSON.parse(frame)); }
		close() {
			this.readyState = 3;
			this.dispatchEvent(new Event("close"));
		}
		respond(data) { this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(data) })); }
	};
	const fetchReal = window.fetch;
	window.fetch = (url, init) => {
		const path = new URL(url, location.href).pathname;
		if (init?.method === "POST" && path === "/layout") return Promise.resolve(new Response("{}"));
		if (init?.method === "POST" && ["/message", "/shell", "/command", "/mode", "/close"].includes(path)) {
			fx.posted.push({ path, body: JSON.parse(init.body) });
			return fx.postPromise ?? Promise.resolve(new Response(JSON.stringify({ exitCode: 0 })));
		}
		return fetchReal(url, init);
	};
	navigator.mediaDevices.getUserMedia = () => {
		if (fx.permission === "deny") return Promise.reject(new DOMException("Denied", "NotAllowedError"));
		const audio = new AudioContext();
		const tone = audio.createConstantSource();
		const output = audio.createMediaStreamDestination();
		tone.offset.value = 0.25;
		tone.connect(output);
		tone.start();
		void audio.resume().catch(() => {});
		const [track] = output.stream.getTracks();
		const stop = track.stop.bind(track);
		track.stop = () => { stop(); void audio.close(); };
		fx.captures.push(track);
		if (fx.permission === "pending") return new Promise((resolve) => { fx.grant = () => resolve(output.stream); });
		return Promise.resolve(output.stream);
	};
	fx.card = (id = "111111") => document.querySelector(`.card[data-id="${id}"]`);
	fx.mic = (id) => fx.card(id)?.querySelector(".dictate");
	fx.field = (id) => fx.card(id)?.querySelector(".msg");
	fx.send = (id) => fx.card(id)?.querySelector(".send");
	fx.hint = (id) => fx.card(id)?.querySelector(".hintline").textContent;
	fx.sock = () => fx.sockets.at(-1);
	fx.heard = () => fx.sock().frames.some(({ type, pcm }) => type === "audio" && /[^A=]/.test(pcm));
	fx.edit = (text) => {
		fx.field().value = text;
		fx.field().dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText" }));
	};
	fx.attach = (id) => {
		const pixels = document.createElement("canvas");
		pixels.width = pixels.height = 1;
		const bytes = Uint8Array.from(atob(pixels.toDataURL("image/png").split(",")[1]), (letter) => letter.charCodeAt(0));
		const data = new DataTransfer();
		data.items.add(new File([bytes], "fixture.png", { type: "image/png" }));
		fx.field(id).dispatchEvent(new DragEvent("drop", { dataTransfer: data, bubbles: true, cancelable: true }));
	};
	fx.key = (kind, key, opts = {}) => document.activeElement.dispatchEvent(new KeyboardEvent(kind, {
		bubbles: true, cancelable: true, key, code: key.toLowerCase() === "m" ? "KeyM" : undefined, ...opts,
	}));
}

test("Firefox composer gestures, ownership, worklet and layout", {
	skip: process.env.PI_STUDIO_FIREFOX_TEST !== "1" && "opt in with PI_STUDIO_FIREFOX_TEST=1",
}, async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "pi-dictation-browser-"));
	const profile = join(dir, "profile");
	const folder = join(dir, "project");
	const home = join(dir, "home");
	let ws, browser, daemon;
	try {
		await Promise.all([profile, folder, home].map((path) => mkdir(path)));
		await writeFile(join(profile, "user.js"), 'user_pref("media.autoplay.default", 0);\n');
		daemon = await bootDaemon({ repo, state: join(dir, "state"), env: {
			PI_STUDIO_HOST: "127.0.0.1", PI_STUDIO_TLS: "0", HOME: home, XDG_CONFIG_HOME: join(home, ".config"),
		} });
		const suffix = `?token=${daemon.token}`;
		const response = await fetch(`${daemon.base}/workspace${suffix}`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ folder }),
		});
		assert.ok(response.ok, `workspace creation failed: ${response.status}`);
		const { board } = await response.json();
		const asset = await fetch(`${daemon.base}/client/dictation-worklet.js`);
		assert.ok(asset.ok, `worklet did not serve: ${asset.status}`);
		assert.match(asset.headers.get("content-type"), /javascript/);
		assert.match(await asset.text(), /registerProcessor\("studio-dictation"/);

		browser = spawn(process.env.FIREFOX_BIN || "firefox", [
			"--no-remote", "--headless", "--profile", profile, "--remote-debugging-port", "0", "about:blank",
		], { stdio: ["ignore", "ignore", "pipe"], env: { ...process.env, HOME: home } });
		let stderr = "";
		let spawnError;
		browser.on("error", (error) => { spawnError = error; });
		browser.stderr.on("data", (data) => { stderr = (stderr + data).slice(-4096); });
		const endpoint = await waitFor(() => {
			if (spawnError) throw spawnError;
			assert.equal(browser.exitCode, null, stderr);
			return /WebDriver BiDi listening on (ws:\/\/[^\s]+)/.exec(stderr)?.[1];
		}, () => `Firefox did not announce BiDi:\n${stderr}`, 12000);
		ws = new WebSocket(`${endpoint}/session`);
		const { evaluate: ev, check, until, navigate, viewport, preload, actions, errors } = await connectToFirefox(ws);
		await navigate(`${daemon.base}/${suffix}`);
		await preload(installFixture);
		await viewport(1250, 850);
		await navigate(`${daemon.base}/w/${board.id}/`);
		await until("!!fx.mic()");

		const pointer = (kind, ...steps) => actions({ type: "pointer", id: kind, parameters: { pointerType: kind } }, steps);
		const key = (type, value) => ({ type, value });
		const keyboard = (...steps) => actions({ type: "key", id: "keyboard" }, steps);
		const down = { type: "pointerDown", button: 0 };
		const up = { type: "pointerUp", button: 0 };
		const move = (x, y) => ({ type: "pointerMove", x, y });
		const center = async (selector) => move(...JSON.parse(await ev(`JSON.stringify((() => {
			const { x, y, width, height } = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
			return [Math.floor(x + width / 2), Math.floor(y + height / 2)];
		})())`)));
		const ready = async (count, sampleRate = 24_000, micExpr = "fx.mic()") => {
			await until(`fx.sockets.length === ${count}`);
			await check('fx.sock().frames.length === 0');
			await ev(`fx.sock().respond({type: "ready", sampleRate: ${sampleRate}})`);
			await until(`${micExpr}.dataset.state === "recording"`);
		};
		const heard = () => until("fx.heard()");
		const finish = () => until('fx.sock().frames.at(-1)?.type === "finish"');
		const final = (text) => ev(`fx.sock().respond({type: "final", text: ${JSON.stringify(text)}})`);
		const lastPost = () => ev("JSON.stringify(fx.posted.at(-1))").then(JSON.parse);

		await check('fx.mic().hidden && document.querySelector("#composerHome .dictate").hidden');
		await keyboard(key("keyDown", "m"), key("keyUp", "m"));
		await check('document.body.classList.contains("map-on") && fx.captures.length === 0');
		await ev('document.querySelector("#configBtn").click()');
		const map = '[...document.querySelectorAll("#cfgTree .cfg-row")].find(el => el.textContent.includes("overview map"))';
		await until(`!!${map}`);
		await ev(`${map}.click()`);
		await check('!document.body.classList.contains("map-on")');
		await ev(`${map}.click(); document.querySelector("#configBtn").click()`);
		await check('document.body.classList.contains("map-on")');

		await ev('fx.meta({dictationAvailable: true}); fx.field().focus(); fx.edit("typed"); fx.field().setSelectionRange(5, 5)');
		await keyboard(key("keyDown", "m"), key("keyUp", "m"));
		await check('fx.field().value === "typedm" && fx.captures.length === 0');
		await check('document.activeElement === fx.field()');
		await ev('fx.edit("typed"); fx.card().querySelector(".reply").click(); fx.card("222222").querySelector(".reply").click(); fx.attach()');
		await check('!!fx.card().querySelector(".refs .ref")');
		await until('!!fx.card().querySelector(".shot img")');
		await pointer("mouse", await center(mic), down);
		await check("fx.captures.length === 0");
		await pointer("mouse", up);
		await ready(1);
		assert.equal(await ev('fx.sock().url.searchParams.get("workspace")'), board.id);
		await check('document.activeElement === fx.field() && fx.send().disabled && fx.hint().includes("click the mic")');
		await ev('fx.mic("222222").click(); fx.key("keydown", "Enter"); fx.edit("typed mid-turn"); fx.field().setSelectionRange(2, 4)');
		await heard();
		await pointer("mouse", await center(mic), down, up);
		await check('fx.captures[0].readyState === "ended" && fx.sockets.length === 1 && fx.posted.length === 0');
		await check('fx.mic().dataset.state === "finalizing" && fx.send().disabled');
		await finish();
		await check('fx.sock().frames.slice(0, -1).every(x => x.type === "audio" && atob(x.pcm).length <= 4800)');
		await final("  first  ");
		await check('fx.field().value === "typed mid-turn first" && document.activeElement === fx.field()');
		await check('fx.field().selectionStart === 2 && fx.field().selectionEnd === 4');
		await ev('fx.key("keydown", "Enter", {repeat: true}); fx.field().blur(); fx.key("keydown", "m", {repeat: true})');
		await check('fx.captures.length === 1 && fx.posted.length === 0');
		await keyboard(key("keyDown", "m"));
		await ev('fx.key("keydown", "m", {repeat: true})');
		await ready(2, 16_000);
		await check('fx.hint().includes("release M")');
		await ev('fx.meta({dictationAvailable: false}); fx.mic().click()');
		await check('fx.mic().dataset.state === "recording" && !fx.mic().hidden && fx.mic("222222").hidden');
		await heard();
		await ev('fx.field("222222").focus()');
		await keyboard(key("keyUp", "m"));
		await finish();
		await check('fx.sock().frames.slice(0, -1).every(x => x.type === "audio" && atob(x.pcm).length <= 3200)');
		await final("second");
		await check('fx.field().value === "typed mid-turn first second" && fx.field("222222").value === ""');
		await check('document.activeElement === fx.field("222222") && fx.mic().hidden && fx.posted.length === 0');
		await ev('fx.meta({dictationAvailable: true}); fx.send().click()');
		await until('fx.posted.length === 1 && !fx.send().disabled');
		const { path, body } = await lastPost();
		assert.equal(path, "/message");
		assert.equal(body.cardId, "111111");
		assert.equal(body.text, "typed mid-turn first second");
		assert.deepEqual(body.refs, ["222222"]);
		assert.equal(body.images.length, 1);
		assert.equal(body.images[0].mimeType, "image/png");
		t.diagnostic("Desktop click and hold-M append to the current draft; attachments and refs survive to explicit Send");

		for (const [count, text] of [[3, "!not-shell"], [4, "/not-slash"]]) {
			await ev('fx.mic().click()');
			await ready(count);
			await heard();
			await ev('fx.mic().click()');
			await finish();
			await final(text);
			assert.equal(await ev('fx.field().value'), ` ${text}`);
			await check(`fx.posted.length === ${count - 2}`);
			// Removing the protective space must not put existing dictated words on a command route.
			await ev(`fx.edit(${JSON.stringify(text)}); fx.send().click()`);
			await until(`fx.posted.length === ${count - 1} && !fx.send().disabled`);
			const posted = await lastPost();
			assert.equal(posted.path, "/message");
			assert.equal(posted.body.text, text);
		}
		await ev('fx.postPromise = new Promise(r => fx.resolvePost = r); fx.edit("!only-typed"); fx.send().click(); fx.mic().click()');
		await check('fx.posted.at(-1).path === "/shell" && fx.send().disabled && fx.captures.length === 4');
		await ev('fx.resolvePost(new Response(JSON.stringify({exitCode: 0}))); fx.postPromise = null');
		await until('!fx.send().disabled');
		await ev('fx.field().focus(); fx.field().blur(); fx.key("keydown", "m", {ctrlKey: true})');
		await until('fx.posted.at(-1).path === "/mode"');
		t.diagnostic("Dictation cannot dispatch bang/slash commands; typed shell, Send lock and Ctrl+M still work");

		await ev('fx.permission = "pending"; fx.key("keydown", "m")');
		await check('fx.mic().dataset.state === "starting" && fx.send().disabled');
		await ev('fx.key("keyup", "m"); fx.grant()');
		await until('fx.captures.at(-1).readyState === "ended"');
		await check('fx.sockets.length === 4 && !fx.send().disabled');
		await ev('fx.permission = "deny"; fx.mic().click()');
		await until('fx.hint().includes("permission denied")');
		await ev('fx.permission = "ok"; fx.mic().click()');
		await ready(5);
		await heard();
		await ev('fx.mic().click()');
		await finish();
		await final("  ");
		await check('fx.field().value === "" && fx.hint().includes("no speech")');
		await ev('fx.edit("keep"); fx.mic().click()');
		await ready(6);
		await heard();
		await ev('fx.mic().click()');
		await finish();
		await ev('window.oldField = fx.field(); fx.card().querySelector(".close").click(); fx.meta({}, true)');
		await until('!!fx.mic() && fx.field() !== window.oldField');
		await final("discard");
		await check('fx.field().value === "keep" && window.oldField.value === "keep" && fx.sock().readyState === 3');
		await ev('fx.mic().click()');
		await ready(7);
		await heard();
		await ev('fx.sock().close()');
		await check('fx.field().value === "keep" && !fx.send().disabled && fx.hint().includes("connection lost")');
		t.diagnostic("Late permission, denial, blank final, card replacement and relay disconnect leave the draft intact");

		await ev('fx.meta({dictationAvailable: false}); fx.card().style.width = "270px"; document.querySelector("#world").style.zoom = "0.8"; fx.edit("first line\\nsecond line\\nthird line")');
		await until('Math.abs(fx.field().getBoundingClientRect().right - fx.field().parentElement.getBoundingClientRect().right) < 1');
		await ev('fx.meta({dictationAvailable: true})');
		await check('fx.field().getBoundingClientRect().right < fx.mic().getBoundingClientRect().left && getComputedStyle(fx.field()).resize === "vertical"');
		t.diagnostic("Narrow desktop card at 80%: Off leaves no gutter; On has no overlap and preserves resize");

		const mobileLayout = `(() => {
			const composer = document.querySelector('.card.mobile-open .composer');
			const mic = composer.querySelector('.dictate').getBoundingClientRect(), field = composer.querySelector('.msg').getBoundingClientRect();
			return mic.width >= 44 && mic.height >= 44 && field.right < mic.left && mic.right <= innerWidth;
		})()`;
		const openMobile = async () => {
			if (!(await ev('!!document.querySelector(".card.mobile-open")'))) {
				await until('!!document.querySelector("#mobilePicker.on .mobile-tile")');
				await ev('document.querySelector(".mobile-tile").click()');
			}
			await until('!!document.querySelector(".card.mobile-open .dictate")');
		};
		const activeMic = 'document.querySelector(".card.mobile-open .dictate")';
		const mobileDraft = 'document.querySelector(".card.mobile-open .msg").value';
		const back = () => ev('document.querySelector("#mobileBar button").click()');
		const postedBeforeMobile = await ev("fx.posted.length");
		const clipped = [];
		const measureActions = async (label) => {
			const [width, failures] = JSON.parse(await ev(`JSON.stringify((() => {
				const acts = document.querySelector('.card.mobile-open .acts');
				const required = acts.querySelectorAll('.hintline, .usage, .send, .stop:not([hidden])');
				return [innerWidth, [...required].flatMap(el => {
					const { left, top, right, bottom, width, height } = el.getBoundingClientRect();
					const outside = width <= 0 || height <= 0 || left < 0 || top < 0 || right > innerWidth || bottom > innerHeight;
					const textClipped = el.matches('span') && (el.scrollWidth > el.clientWidth || el.scrollHeight > el.clientHeight);
					return outside || textClipped ? [{ control: el.className, left, top, right, bottom, textClipped }] : [];
				})];
			})())`));
			if (failures.length) clipped.push({ width, label, failures });
		};
		const measureIdle = async () => {
			await check('!document.querySelector(".card.mobile-open .hintline").hidden');
			await measureActions("idle with hint");
			await ev('fx.meta({dictationAvailable: false})');
			await check(`${activeMic}.hidden && (() => {
				const field = document.querySelector('.card.mobile-open .msg');
				return Math.abs(field.getBoundingClientRect().right - field.parentElement.getBoundingClientRect().right) < 1;
			})()`);
			await measureActions("mic off with hint");
			await ev('fx.meta({dictationAvailable: true})');
		};
		for (const width of [320, 390]) {
			await viewport(width, 750);
			await openMobile();
			await check(`innerWidth === ${width} && ${mobileLayout}`);
			if (width === 390) {
				await pointer("touch", await center(mobileMic), down);
				await measureActions("starting");
				await ready(11, 24_000, activeMic);
				await check(mobileLayout);
				await measureActions("recording");
				await heard();
				await pointer("touch", { type: "pause", duration: 350 }, up);
				await finish();
				await check(mobileLayout);
				await measureActions("finalizing");
				await final("at 390 px");
				assert.match(await ev(mobileDraft), /at 390 px$/);
				await measureIdle();
				continue;
			}
			await measureIdle();
			await ev('fx.attach(document.querySelector(".card.mobile-open").dataset.id)');
			await until('!!document.querySelector(".card.mobile-open .shot img")');
			await check('document.querySelector(".card.mobile-open .shots").getBoundingClientRect().bottom < document.querySelector(".card.mobile-open .msg").getBoundingClientRect().top');
			const before = await ev(mobileDraft);
			const capturesBeforeTap = await ev('fx.captures.length');
			await ev('fx.permission = "pending"');
			await pointer("touch", await center(mobileMic), down, up);
			await check(`${activeMic}.dataset.state === "starting"`);
			await pointer("touch", await center(mobileMic), down, up);
			await check(`${activeMic}.dataset.state === "idle"`);
			await ev('fx.grant(); fx.permission = "ok"');
			await until('fx.captures.at(-1).readyState === "ended"');
			await check(`fx.captures.length === ${capturesBeforeTap + 1} && fx.sockets.length === 7`);
			assert.equal(await ev(mobileDraft), before);
			for (const [i, text] of [[8, "mobile first"], [9, "mobile second"], [10, "stale mobile"]]) {
				await pointer("touch", await center(mobileMic), down);
				if (i === 8) await measureActions("starting");
				await ready(i, 24_000, activeMic);
				await check(mobileLayout);
				if (i === 8) {
					await measureActions("recording");
					await ev(`fx.receive({type: "update", card: {
						...fx.cards.find(card => card.id === ${activeMic}.closest(".card").dataset.id),
						status: "sent", stats: { input: 19329, output: 5352, messages: 250, cost: 0.0032 },
					}})`);
					await check('!document.querySelector(".card.mobile-open .stop").hidden');
					await measureActions("recording with run controls");
				}
				await heard();
				await pointer("touch", move(3, 205), up);
				await finish();
				await check(mobileLayout);
				if (i === 8) await measureActions("finalizing");
				if (i === 10) await back();
				await final(text);
				assert.equal(await ev('fx.sock().readyState'), 3);
			}
			await openMobile();
			assert.equal(await ev(mobileDraft), `${before}${before && !/\s$/.test(before) ? " " : ""}mobile first mobile second`);
		}
		await t.test("mobile taps toggle an attempt across microphone permission and append without sending", async () => {
			const before = await ev(mobileDraft);
			const next = (await ev('fx.sockets.length')) + 1;
			await ev('fx.permission = "pending"');
			await pointer("touch", await center(mobileMic), down, up);
			await check(`${activeMic}.dataset.state === "starting"`);
			await ev('fx.grant(); fx.permission = "ok"');
			await ready(next, 24_000, activeMic);
			await check(`${activeMic}.title.includes("tap the mic to stop")`);
			await measureActions("tap recording");
			await heard();
			await pointer("touch", await center(mobileMic), down, up);
			await finish();
			await final("tap transcript");
			assert.equal(await ev(mobileDraft), `${before}${before && !/\s$/.test(before) ? " " : ""}tap transcript`);
			await check(`${activeMic}.dataset.state === "idle" && fx.sockets.length === ${next}`);
		});
		assert.equal(await ev("fx.posted.length"), postedBeforeMobile, "mobile dictation never sends a prompt");
		t.diagnostic("320/390 px: 44 px touch target without textarea overlap; tap toggles, drag-release works, repeated holds append, Back rejects late final");
		await t.test("mobile Send and full status hints stay within the viewport", () => {
			assert.deepEqual(clipped, []);
		});

		await viewport(1250, 850);
		await t.test("IME candidate Enter does not send a dictated draft", async () => {
			await ev('fx.meta({}, true); fx.field().focus()');
			const draft = await ev('fx.field().value');
			assert.match(draft, /tap transcript$/);
			for (const opts of [{ isComposing: true }, { keyCode: 229 }]) {
				await check(`fx.key("keydown", "Enter", ${JSON.stringify(opts)})`);
				assert.equal(await ev('fx.posted.length'), postedBeforeMobile);
				assert.equal(await ev('fx.field().value'), draft);
			}
			await ev('fx.key("keydown", "Enter")');
			await until(`fx.posted.length === ${postedBeforeMobile + 1} && !fx.send().disabled`);
			assert.equal((await lastPost()).body.text, draft.trim());
		});

		for (const [label, action, finalizing] of [
			["clear", 'fx.receive({type: "clear"})', false],
			["snapshot replay", 'fx.meta({}, true)', true],
			["desktop minimization", 'fx.card().querySelector(".min").click()', false],
		]) {
			await t.test(`${label} cancels the owning attempt`, async () => {
				try {
					await ev('fx.meta({}, true); fx.edit("keep my draft"); fx.oldField = fx.field()');
					const count = await ev('fx.sockets.length');
					await ev('fx.mic().click()');
					await ready(count + 1);
					await heard();
					if (finalizing) {
						await ev('fx.mic().click()');
						await finish();
					}
					await ev(action);
					await check('fx.captures.at(-1).readyState === "ended" && fx.sock().readyState === 3');
					await final("stale transcript");
					await check('fx.oldField.value === "keep my draft"');
					if (label === "snapshot replay") {
						await check('!fx.oldField.isConnected && fx.field().value === "keep my draft" && !fx.send().disabled');
					} else if (label === "desktop minimization") {
						await check('fx.card().classList.contains("mini")');
						await ev('fx.card().querySelector(".min").click()');
						await check('fx.field().value === "keep my draft" && fx.mic().dataset.state === "idle" && !fx.send().disabled');
					} else {
						await check('!fx.oldField.isConnected && !fx.card()');
					}
				} finally {
					await ev('fx.sock().close()');
				}
			});
		}
		assert.deepEqual(errors, []);
	} finally {
		ws?.close();
		try {
			await Promise.all([stopChild(browser), stopChild(daemon?.child)]);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	}
});
