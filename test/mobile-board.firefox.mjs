import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

// Run through: PI_STUDIO_MOBILE_FIREFOX_TEST=1 node --test test/mobile-board-routes.test.ts
async function waitFor(probe, reason, ms = 5000) {
	const end = performance.now() + ms;
	do {
		const found = await probe();
		if (found) return found;
		await delay(35);
	} while (performance.now() < end);
	throw new Error(`Timed out: ${reason()}`);
}

// Installed before application code. Real SSE and POSTs go to the fixture daemon;
// only the failure timing and speech synthesis are controlled here.
function installFixture() {
	const fx = window.fx = { streams: [], writes: [], spoken: [], cancelled: 0, sendMode: "real", sockets: [] };
	const NativeSource = window.EventSource;
	window.EventSource = class extends NativeSource {
		closed = false;
		constructor(...args) { super(...args); fx.streams.push(this); }
		close() { this.closed = true; super.close(); }
	};
	const NativeSocket = window.WebSocket;
	window.WebSocket = class extends NativeSocket {
		constructor(...args) { super(...args); fx.sockets.push(new URL(this.url).pathname); }
	};
	fx.disconnect = () => fx.streams.at(-1).dispatchEvent(new Event("error"));
	const realFetch = window.fetch;
	window.fetch = async (input, init) => {
		if (new URL(input, location.href).pathname !== "/message" || init?.method !== "POST") return realFetch(input, init);
		fx.writes.push(JSON.parse(init.body));
		if (fx.sendMode === "refuse") return new Response("Fixture refused the send", { status: 409 });
		if (fx.sendMode === "lose") {
			const response = await realFetch(input, init);
			fx.accepted = { status: response.status, data: await response.json() };
			await new Promise((resolve) => { fx.releaseSend = resolve; });
			throw new TypeError("Fixture lost the response after acceptance");
		}
		return realFetch(input, init);
	};
	fx.voices = [{ name: "Fixture remote", lang: "en-GB", localService: false }];
	Object.defineProperty(window, "speechSynthesis", { value: {
		getVoices: () => fx.voices,
		speak: (utterance) => fx.spoken.push({ text: utterance.text, voice: utterance.voice?.name }),
		cancel: () => { fx.cancelled++; },
	} });
	window.SpeechSynthesisUtterance = class { constructor(text) { this.text = text; } };
	fx.el = (selector) => document.querySelector(selector);
	fx.field = () => fx.el("textarea");
	fx.send = () => fx.el('.mc-composer [type="submit"]');
	fx.status = () => fx.el("#mobile-connection").dataset.status;
	fx.scroll = () => fx.el("[data-mobile-scroll]");
	fx.listen = () => [...document.querySelectorAll(".mc-pi button:not([hidden])")].at(-1);
	fx.edit = (text) => {
		fx.field().value = text;
		fx.field().dispatchEvent(new InputEvent("input", { bubbles: true }));
	};
}

export async function exerciseMobile({ base, token, dir, env, workspace, threadId, reply, post }) {
	const profile = join(dir, "profile");
	await mkdir(profile);
	const seed = await post(`/message?workspace=${workspace}&token=${token}`, {
		cardId: threadId, text: Array.from({ length: 60 }, (_, i) => `Line ${i + 1} of the fixture prompt.`).join("\n"),
	});
	assert.equal(seed.status, 200, await seed.text());
	const browser = spawn(process.env.FIREFOX_BIN || "firefox", [
		"--no-remote", "--headless", "--profile", profile, "--remote-debugging-port", "0", "about:blank",
	], { env, stdio: ["ignore", "ignore", "pipe"] });
	let stderr = "";
	let launchError;
	let ws;
	browser.on("error", (error) => { launchError = error; });
	browser.stderr.on("data", (data) => { stderr = (stderr + data).slice(-4096); });
	try {
		const endpoint = await waitFor(() => {
			if (launchError) throw launchError;
			assert.equal(browser.exitCode, null, stderr);
			return /WebDriver BiDi listening on (ws:\/\/[^\s]+)/.exec(stderr)?.[1];
		}, () => `Firefox BiDi endpoint:\n${stderr}`, 12000);
		ws = new WebSocket(`${endpoint}/session`);
		await waitFor(() => ws.readyState === WebSocket.OPEN, () => "Firefox BiDi connection");
		const requests = new Map();
		const errors = [];
		ws.addEventListener("message", (event) => {
			const message = JSON.parse(event.data);
			if (message.method === "log.entryAdded" && message.params.type === "javascript" && message.params.level === "error") errors.push(message.params.text);
			requests.get(message.id)?.(message);
		});
		let nextId = 0;
		async function call(method, params = {}) {
			const id = ++nextId;
			try {
				const response = new Promise((resolve) => requests.set(id, resolve));
				ws.send(JSON.stringify({ id, method, params }));
				const message = await Promise.race([response, delay(8000, null, { ref: false })]);
				assert.ok(message, `Firefox did not respond to ${method}:\n${stderr}`);
				assert.notEqual(message.type, "error", `${method}: ${message.message}`);
				return message.result;
			} finally { requests.delete(id); }
		}
		await call("session.new", { capabilities: {} });
		await call("session.subscribe", { events: ["log.entryAdded"] });
		const { contexts: [{ context }] } = await call("browsingContext.getTree");
		await call("script.addPreloadScript", { functionDeclaration: installFixture.toString() });
		const viewport = (width, height) => call("browsingContext.setViewport", { context, viewport: { width, height } });
		const navigate = (url) => call("browsingContext.navigate", { context, url, wait: "complete" });
		const ev = async (expression) => {
			const result = await call("script.evaluate", { target: { context }, expression, awaitPromise: true });
			assert.equal(result.type, "success", `${expression}: ${result.exceptionDetails?.text}`);
			return result.result.value;
		};
		const check = async (expression) => assert.equal(await ev(expression), true, expression);
		const until = (expression) => waitFor(() => ev(expression), () => `${expression}\nFirefox errors: ${JSON.stringify(errors)}`);
		const path = `/w/${workspace}`;
		await viewport(390, 750);
		await navigate(`${base}${path}?view=mobile&token=${token}&keep=1`);
		await until('fx.status() === "fresh" && !!fx.el(".mc-row")');
		assert.equal(await ev("location.pathname + location.search"), `${path}?view=mobile&keep=1`);
		assert.equal(await ev('fx.el("#mobile-classic").getAttribute("href")'), `${path}?keep=1`);
		await check('fx.el("h1").textContent === "Threads" && fx.streams.length === 1 && fx.sockets.length === 0');
		await ev('fx.el(".mc-row").click()');
		await until("!!fx.listen()");
		assert.equal(await ev("location.hash"), `#thread/${threadId}`);

		await check("fx.spoken.length === 0");
		await ev('fx.listen().click()');
		await check('fx.spoken.length === 0 && fx.el(".mc-pi .mc-voice").textContent === "No on-device voice is available."');
		await ev('fx.voices.push({ name: "Fixture local", lang: "en-US", localService: true }); fx.listen().click()');
		assert.deepEqual(JSON.parse(await ev("JSON.stringify(fx.spoken)")), [{ text: reply, voice: "Fixture local" }]);
		await check('fx.listen().textContent === "Stop"');
		await ev("fx.listen().click()");
		await check('fx.cancelled === 1 && fx.listen().textContent === "Listen"');

		await ev('fx.sendMode = "refuse"; fx.edit("Refused draft"); fx.send().click()');
		await until('fx.el(".mc-notice").textContent === "Fixture refused the send"');
		await check('fx.field().value === "Refused draft" && !fx.send().disabled && fx.writes.length === 1');
		await ev('fx.sendMode = "lose"; fx.edit("Original submission"); fx.send().click(); fx.send().click(); fx.edit("Later edit")');
		await until("typeof fx.releaseSend === 'function'");
		await check('fx.accepted.status === 200 && fx.writes.length === 2 && fx.send().disabled && fx.field().value === "Later edit"');
		await until('fx.el(".mc-messages").textContent.includes("Original submission")');
		await ev('fx.releaseSend()');
		await until('fx.el(".mc-notice").textContent.includes("Send not confirmed. Check the conversation before sending again.")');
		await check('fx.send().disabled && fx.el(".mc-action-status .mc-submitted p").textContent === "Original submission" && fx.field().value === "Later edit"');

		await ev('fx.savedField = fx.field(); fx.savedField.focus(); fx.savedField.setSelectionRange(2, 5); fx.scroll().scrollTop = 90; fx.disconnect()');
		await check('fx.status() === "stale" && fx.streams[0].closed && fx.send().disabled');
		await until('fx.status() === "fresh" && fx.streams.length === 2');
		await check('fx.streams.filter(s => !s.closed).length === 1 && fx.field() === fx.savedField && document.activeElement === fx.field()');
		await check('fx.field().selectionStart === 2 && fx.field().selectionEnd === 5 && fx.scroll().scrollTop === 90');
		await check('fx.writes.length === 2 && fx.send().disabled && !fx.el(".mc-review").hidden');

		await ev('fx.listen().click(); fx.el("#mobile-cards").click()');
		await check('fx.cancelled === 2 && fx.el("h1").textContent === "Cards"');
		await ev('history.back()');
		await until('fx.field()?.value === "Later edit" && fx.scroll().scrollTop === 90');
		await check('fx.send().disabled && fx.el(".mc-action-status .mc-submitted p").textContent === "Original submission" && fx.writes.length === 2 && fx.streams.length === 2');
		for (const width of [320, 390]) {
			await viewport(width, 420);
			await until(`innerWidth === ${width} && innerHeight === 420`);
			await check('(() => { const r = fx.send().getBoundingClientRect(); return r.width > 0 && r.left >= 0 && r.right <= innerWidth && r.bottom <= innerHeight; })()');
		}
		await ev('fx.sendMode = "real"; fx.el(".mc-review input").click()');
		await check('!fx.send().disabled && fx.writes.length === 2');
		await ev('fx.send().click()');
		await until('fx.field().value === "" && fx.el(".mc-messages").textContent.includes("Later edit")');
		assert.deepEqual(JSON.parse(await ev("JSON.stringify(fx.writes)")),
			["Refused draft", "Original submission", "Later edit"].map((text) => ({ cardId: threadId, text })));

		assert.equal(await ev('fetch("/logout", { method: "POST" }).then(r => r.status)'), 200);
		await ev('fx.disconnect()');
		await until('fx.status() === "signed-out"');
		await check('!fx.el("#mobile-unlock").hidden && new URL(fx.el("#mobile-unlock").href).searchParams.get("next") === location.pathname + location.search');

		await navigate(`${base}/w/000000?view=mobile&token=${token}`);
		await until('fx.status() === "unavailable" && fx.el("#mobile-status").textContent === "no such workspace"');
		await check('!fx.field() && !fx.el("#mobile-workspaces").hidden && fx.el("#mobile-unlock").hidden');
		assert.deepEqual(errors, []);
	} finally {
		ws?.close();
		for (const signal of ["SIGTERM", "SIGKILL"]) {
			if (!browser.pid || browser.exitCode !== null || browser.signalCode !== null) break;
			const exited = once(browser, "exit", { signal: AbortSignal.timeout(2000) });
			browser.kill(signal);
			try { await exited; break; }
			catch (error) { if (error.name !== "AbortError" || signal === "SIGKILL") throw error; }
		}
	}
}
