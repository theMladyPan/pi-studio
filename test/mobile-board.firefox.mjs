import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, readFile, writeFile } from "node:fs/promises";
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

// Installed before application code. SSE and accepted writes use the fixture daemon;
// the browser substitutes controlled write failures, voice, clipboard and keyboard bounds.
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
		if (fx.sendMode === "hold") {
			fx.heldSignal = init.signal;
			await new Promise((resolve) => { fx.releaseHeld = resolve; });
			throw new TypeError("Fixture lost the held response");
		}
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
	const visual = window.visualViewport;
	const { get: viewportHeight } = Object.getOwnPropertyDescriptor(VisualViewport.prototype, "height");
	Object.defineProperties(visual, {
		height: { get: () => fx.keyboard?.height ?? viewportHeight.call(visual) },
		offsetTop: { get: () => fx.keyboard?.top ?? 0 },
	});
	fx.keyboardAt = (height, top) => {
		fx.keyboard = height ? { height, top } : null;
		visual.dispatchEvent(new Event("resize"));
		visual.dispatchEvent(new Event("scroll"));
	};
	fx.copied = [];
	Object.defineProperty(navigator, "clipboard", { value: { writeText: async (value) => fx.copied.push(value) } });
	window.confirm = () => Boolean(fx.allowDiscard);
	fx.el = (selector) => document.querySelector(selector);
	fx.pickerClicks = 0;
	document.addEventListener("click", (event) => {
		if (event.target.matches?.('.mc-composer input[type="file"]')) {
			fx.pickerClicks++;
			event.preventDefault(); // The headless browser supplies the selection via BiDi.
		}
	});
	fx.field = () => fx.el("textarea");
	fx.send = () => fx.el('.mc-composer [type="submit"]');
	fx.status = () => fx.el("#mobile-connection").dataset.status;
	fx.scroll = () => fx.el("[data-mobile-scroll]");
	fx.atLatest = () => {
		const scroller = fx.scroll();
		return scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop < 2;
	};
	fx.hittable = (el) => {
		if (!el) return false;
		const r = el.getBoundingClientRect();
		const y = (r.top + r.bottom) / 2;
		return r.width > 0 && r.height > 0 && r.top >= visual.offsetTop && r.bottom <= visual.offsetTop + visual.height &&
			el.contains(document.elementFromPoint((r.left + r.right) / 2, y));
	};
	fx.drafts = () => sessionStorage.getItem(`pi-studio.mobile.conversation.v1:${location.pathname.split("/")[2]}`);
	fx.listen = () => [...document.querySelectorAll(".mc-pi button:not([hidden])")].at(-1);
	fx.edit = (text) => {
		fx.field().value = text;
		fx.field().dispatchEvent(new InputEvent("input", { bubbles: true }));
	};
}

export async function exerciseMobile({ base, token, dir, env, workspace, threadId, reply, post, selectedCommit, longBranch, stopOnly = false }) {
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
		const headPoint = async (selector) => JSON.parse(await ev(`(() => {
			const { left, top, height } = fx.el(${JSON.stringify(selector)}).getBoundingClientRect();
			return JSON.stringify({ x: Math.round(left + 15), y: Math.round(top + height / 2) });
		})()`));
		const pointer = (actions, pointerType = "mouse") => call("input.performActions", {
			context, actions: [{ type: "pointer", id: `mobile-${pointerType}`, parameters: { pointerType }, actions }],
		});
		const hold = async (selector, pointerType) => pointer([
			{ type: "pointerMove", ...await headPoint(selector) }, { type: "pointerDown", button: 0 },
			{ type: "pause", duration: 515 }, { type: "pointerUp", button: 0 },
		], pointerType);
		const navigate = (url) => call("browsingContext.navigate", { context, url, wait: "complete" });
		const ev = async (expression, targetContext = context) => {
			const result = await call("script.evaluate", { target: { context: targetContext }, expression, awaitPromise: true });
			assert.equal(result.type, "success", `${expression}: ${result.exceptionDetails?.text}`);
			return result.result.value;
		};
		const check = async (expression) => assert.equal(await ev(expression), true, expression);
		const until = (expression) => waitFor(() => ev(expression), () => `${expression}\nFirefox errors: ${JSON.stringify(errors)}`);
		const path = `/w/${workspace}`;
		const reload = () => call("browsingContext.reload", { context, wait: "complete" });
		if (stopOnly) {
			await viewport(320, 680);
			const running = await post(`/thread?workspace=${workspace}&token=${token}`, { title: "Stop fixture", provider: "fixture-provider", model: "fixture-model" });
			assert.equal(running.status, 200);
			const { threadId: runningId } = await running.json();
			await navigate(`${base}${path}?view=mobile&token=${token}#thread/${runningId}`);
			await until('fx.status() === "fresh" && !!fx.send()');
			await check('fx.el("#mobile-connection").hidden');
			await ev('fx.edit("Hold for Stop fixture"); fx.send().click()');
			await until('fx.el(".mc-composer .mc-primary").textContent === "Stop"');
			await check('fx.el(".mc-typing-dots").hidden && !fx.el(".mc-composer .mc-primary").disabled');
			// Model the wire events explicitly, without timing the test against a real provider.
			await ev(`fx.activity = (kind, status) => fx.streams.at(-1).dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ type: "activity", row: { id: "fixture-work", kind, status, thread: { id: ${JSON.stringify(runningId)} } } }) }))`);
			await ev('fx.activity("thinking", "running")');
			await check('!fx.el(".mc-typing-dots").hidden && fx.el(".mc-typing-dots").children.length === 3 && fx.hittable(fx.el(".mc-typing-dots"))');
			await ev('fx.activity("thinking", "ok")');
			await check('fx.el(".mc-typing-dots").hidden');
			await ev('fx.activity("tool", "running")');
			await check('!fx.el(".mc-typing-dots").hidden');
			await ev('fx.el("#quick-launch").click(); fx.el(`[data-tool="context"]`).click()');
			await check('fx.el("#quick-sheet .mobile-quick-control").disabled');
			await ev('fx.el(".mobile-quick-close").click()');
			await ev('fx.edit("Keep this draft"); fx.disconnect()');
			await check('!fx.el("#mobile-connection").hidden && fx.el(".mc-composer .mc-primary").disabled && fx.el(".mc-typing-dots").hidden');
			await until('fx.status() === "fresh" && !fx.el(".mc-composer .mc-primary").disabled');
			await ev('fx.el(".mc-composer .mc-primary").click()');
			await until('fx.send()?.textContent === "Send"');
			await check('fx.field().value === "Keep this draft" && fx.el("#mobile-connection").hidden && fx.el(".mc-typing-dots").hidden');
			assert.deepEqual(errors, []);
			return;
		}

		await viewport(390, 750);
		await navigate(`${base}${path}?view=mobile&token=${token}&keep=1`);
		await until('fx.status() === "fresh" && !!fx.el(".mc-row")');
		assert.equal(await ev("location.pathname + location.search"), `${path}?view=mobile&keep=1`);
		assert.equal(await ev('fx.el("#mobile-classic").getAttribute("href")'), `${path}?view=classic&keep=1`);
		await check('!fx.el(".mc-mast") && fx.hittable(fx.el("#mobile-new-thread")) && fx.el(".mc-board-title").textContent === "Board" && fx.el("#mobile-board").getAttribute("aria-current") === "page"');
		await check('fx.streams.length === 1 && fx.sockets.length === 0');
		await ev('fx.el("#mobile-new-thread").click()');
		await until('location.hash === "#new-thread" && !!fx.field()');
		await ev('fx.el("#mobile-board").click()');
		await until('location.hash === "#threads" && !!fx.el(".mc-board-title")');
		await ev('fx.el("#quick-launch").click()');
		await check('fx.el(\'[data-tool="attach"]\').hidden');
		await ev('fx.el("#quick-launch").click(); fx.el(".mc-row").click()');
		await until("!!fx.listen()");
		assert.equal(await ev("location.hash"), `#thread/${threadId}`);
		await check('fx.scroll().scrollTop > 0 && fx.atLatest()');
		await ev('fx.scroll().scrollTop -= 8');
		await until('!fx.atLatest() && fx.hittable(fx.el(".mc-jump"))');
		await ev('fx.el(".mc-jump").click()');

		await check("fx.spoken.length === 0");
		await ev('fx.listen().click()');
		await check('fx.spoken.length === 0 && fx.el(".mc-pi .mc-voice").textContent === "No on-device voice is available."');
		await ev('fx.voices.push({ name: "Fixture local", lang: "en-US", localService: true }); fx.listen().click()');
		assert.deepEqual(JSON.parse(await ev("JSON.stringify(fx.spoken)")), [{ text: reply, voice: "Fixture local" }]);
		await check('fx.listen().textContent === "Stop"');
		await ev("fx.listen().click()");
		await check('fx.cancelled === 1 && fx.listen().textContent === "Listen"');

		await until('fx.el(".mc-context-meter").value === 42 && !fx.el(".mc-context-meter").hidden');
		await check('fx.el(".mc-context-meter").getBoundingClientRect().height === 2');
		await ev('fx.el("#quick-launch").click(); fx.el(`[data-tool="context"]`).click()');
		await check('!fx.el("#quick-sheet .mobile-quick-control").disabled && fx.el("#quick-sheet progress").value === 42');
		await ev('fx.el("#quick-sheet .mobile-quick-control").click()');
		await until('fx.el("#quick-sheet [role=status]").textContent.includes("42 → about 12")');
		await until('fx.el("#quick-sheet progress").value === 12 && fx.el(".mc-context-meter").value === 12');
		await ev('fx.el(".mobile-quick-close").click()');
		await check('fx.el(".mc-messages").textContent.includes("Reply from the isolated Pi stub.")');


		await ev('fx.sendMode = "refuse"; fx.edit("Refused draft"); fx.send().click()');
		await until('fx.el(".mc-notice").textContent === "Fixture refused the send"');
		await check('fx.field().value === "Refused draft" && !fx.send().disabled && fx.writes.length === 1');
		await ev('fx.scroll().scrollTop = 90; fx.sendMode = "lose"; fx.edit("Original submission"); fx.send().click(); fx.send().click(); fx.edit("Later edit")');
		await until("typeof fx.releaseSend === 'function' && !!fx.send()");
		await check('fx.accepted.status === 200 && fx.writes.length === 2 && fx.send().disabled && fx.field().value === "Later edit"');
		await until('fx.el(".mc-messages").textContent.includes("Original submission")');
		await ev('fx.releaseSend()');
		await until('fx.el(".mc-notice").textContent.includes("Send not confirmed. Check the conversation before sending again.")');
		await check('fx.send().disabled && fx.el(".mc-action-status .mc-submitted p").textContent === "Original submission" && fx.field().value === "Later edit"');
		await check('fx.scroll().scrollTop === 90 && fx.hittable(fx.el(".mc-jump"))');

		await ev('fx.savedField = fx.field(); fx.savedField.focus(); fx.savedField.setSelectionRange(2, 5); fx.scroll().scrollTop = 90; fx.disconnect()');
		await check('fx.status() === "stale" && fx.streams[0].closed && fx.send().disabled && fx.drafts()?.includes("Later edit")');
		await until('fx.status() === "fresh" && fx.streams.length === 2');
		await check('fx.streams.filter(s => !s.closed).length === 1 && fx.field() === fx.savedField && document.activeElement === fx.field()');
		await check('fx.field().selectionStart === 2 && fx.field().selectionEnd === 5 && fx.scroll().scrollTop === 90');
		await check('fx.writes.length === 2 && fx.send().disabled && !fx.el(".mc-review").hidden');

		await ev('fx.listen().click(); fx.el("#mobile-board").click()');
		await check('fx.cancelled === 2 && !fx.el(".mc-mast, input[type=search]") && fx.el("#mobile-board").getAttribute("aria-current") === "page" && !fx.el("#mobile-new-thread").hidden && !!fx.el(".mc-tree-group") && fx.el(".mc-tree-toggle").disabled && fx.el(".mc-tree-toggle").getAttribute("aria-expanded") === "false"');
		await ev('history.back()');
		await until('fx.field()?.value === "Later edit" && fx.scroll().scrollTop === 90');
		await check('fx.send().disabled && fx.el(".mc-action-status .mc-submitted p").textContent === "Original submission" && fx.writes.length === 2 && fx.streams.length === 2');
		for (const width of [320, 390]) {
			await viewport(width, 420);
			await until(`innerWidth === ${width} && innerHeight === 420`);
			await ev('fx.field().focus(); fx.el(".mc-submitted").open = true; fx.keyboardAt(235, 38)');
			await check('fx.hittable(fx.field()) && fx.hittable(fx.send())');
			await ev('fx.el(".mc-action-status").scrollTop = 1000');
			await check('fx.el(".mc-action-status").scrollTop > 0 && fx.hittable(fx.send())');
			await ev('fx.el("#quick-launch").click(); fx.el(\'[data-tool="model"]\').click()');
			await until('fx.el(".mobile-quick-filter")?.hidden === false');
			await ev('fx.el(".mobile-quick-filter").focus(); fx.keyboardAt(235, 54)');
			await check('fx.hittable(fx.el(".mobile-quick-close")) && fx.hittable(fx.el(".mobile-quick-filter"))');
			await ev('fx.el(".mobile-quick-close").click(); fx.el(".mc-submitted").open = false; fx.keyboardAt(0)');
		}
		for (const height of [205, 175]) {
			for (const keyboard of [false, true]) {
				await viewport(740, keyboard ? 420 : height);
				await until(`innerWidth === 740 && innerHeight === ${keyboard ? 420 : height}`);
				await ev(`fx.keyboardAt(${keyboard ? height : 0}, 24); fx.el(".mc-submitted").open = true; fx.el(".mc-action-status").scrollTop = 0`);
				await check(`fx.el("#mobile-app").clientHeight === ${height} && fx.scroll().clientHeight > 0`);
				await check('fx.hittable(fx.el(".mc-notice")) && fx.hittable(fx.field()) && fx.hittable(fx.send())');
				await ev('fx.el(".mc-action-status").scrollTop = 1000');
				await check('fx.hittable(fx.el(".mc-review input")) && fx.hittable(fx.send()) && fx.send().disabled');
			}
		}
		await ev('fx.keyboardAt(0)');
		await viewport(390, 750);
		await ev('fx.scroll().scrollTop = 0');
		await reload();
		await until('fx.status() === "fresh" && fx.field()?.value === "Later edit"');
		await check('fx.scroll().scrollTop === 0 && fx.send().disabled && fx.el(".mc-submitted p").textContent === "Original submission"');
		await viewport(740, 175);
		await until('fx.el("#mobile-app").clientHeight === 175');
		await ev('fx.el(".mc-jump").click()');
		await check('fx.atLatest() && fx.el(".mc-jump").hidden');
		await ev('fx.el(".mc-action-status").scrollTop = 1000');
		await check('fx.hittable(fx.el(".mc-review input")) && fx.send().disabled');
		await ev('fx.sendMode = "real"; fx.el(".mc-review input").click()');
		await check('fx.hittable(fx.send()) && !fx.send().disabled && fx.writes.length === 0');
		await ev('fx.send().click()');
		await until('fx.field().value === "" && fx.el(".mc-messages").textContent.includes("Later edit") && !!fx.send()');
		await check('fx.atLatest()');
		assert.deepEqual(JSON.parse(await ev("JSON.stringify(fx.writes)")), [{ cardId: threadId, text: "Later edit" }]);

		await viewport(320, 750);
		await until('innerWidth === 320');
		await ev('fx.el("#quick-launch").click()');
		await check('[...document.querySelectorAll(".mobile-quick-tool:not([hidden])")].every(fx.hittable)');
		await ev('fx.el(\'[data-tool="attach"]\').click()');
		await check('fx.pickerClicks === 1 && fx.el("#quick-wheel").hidden && !fx.el("#quick-sheet").open');
		const filenames = ["phone document #1.txt", "remove-me.txt", "empty.txt"];
		const files = filenames.map((name) => join(dir, name));
		await Promise.all(files.map((file, i) => writeFile(file, i === 2 ? "" : `picked bytes ${i}`)));
		const { nodes: [picker] } = await call("browsingContext.locateNodes", {
			context, locator: { type: "css", value: '.mc-composer input[type="file"]' },
		});
		await call("input.setFiles", { context, element: { sharedId: picker.sharedId }, files });
		await until('fx.el(".mc-attachments [role=status]").textContent.includes("Could not attach empty.txt: empty file")');
		await check('fx.field().value === "" && fx.writes.length === 1 && !fx.send().disabled && document.querySelectorAll(".mc-attachment").length === 2');
		await ev('fx.el(\'[aria-label="Remove remove-me.txt"]\').click()');
		await reload();
		await until('fx.status() === "fresh" && fx.el(".mc-attachment")?.textContent.includes("phone document #1.txt")');
		await check('document.querySelectorAll(".mc-attachment").length === 1 && !fx.send().disabled && fx.writes.length === 0');
		await ev('fx.sendMode = "refuse"; fx.send().click()');
		await until('fx.el(".mc-notice").textContent === "Fixture refused the send"');
		await check('fx.el(".mc-attachment").textContent.includes("phone document #1.txt") && !fx.send().disabled');
		await ev('fx.sendMode = "real"; fx.send().click()');
		await until('!fx.el(".mc-attachment") && fx.el(".mc-messages").textContent.includes("phone document #1.txt") && !!fx.send()');
		const [refused, sent] = JSON.parse(await ev("JSON.stringify(fx.writes)"));
		assert.deepEqual(sent, refused);
		assert.equal(sent.cardId, threadId);
		const [header, savedPath] = sent.text.split("\n");
		assert.equal(header, "Files and folders:");
		assert.match(savedPath, /\/phone document #1\.txt$/);
		assert.notEqual(savedPath, files[0]);
		assert.equal(await readFile(savedPath, "utf8"), "picked bytes 0");
		await viewport(390, 750);

		await ev('fx.sendMode = "hold"; fx.edit("Pending at sign out"); fx.send().click(); fx.edit("Draft at sign out")');
		await until('!!fx.heldSignal && fx.drafts()?.includes("Pending at sign out")');
		await ev('sessionStorage.setItem("pi-studio.mobile.conversation.v1:000000", "Fixture draft in another workspace")');
		await check('fx.status() === "fresh" && fx.streams.length === 1 && !fx.streams[0].closed');
		assert.equal(await ev('fetch("/logout", { method: "POST" }).then(r => r.status)'), 200);
		await until('fx.status() === "signed-out" && fx.streams[0].closed');
		await check('!fx.el("#mobile-unlock").hidden && new URL(fx.el("#mobile-unlock").href).searchParams.get("next") === location.pathname + location.search');
		await check('fx.heldSignal.aborted && fx.drafts() === null && fx.field().value === "" && fx.field().readOnly');
		await check('sessionStorage.getItem("pi-studio.mobile.conversation.v1:000000") === null');
		await ev('fx.releaseHeld()');
		await check('fx.drafts() === null');
		await navigate(`${base}${path}?view=mobile&token=${token}#thread/${threadId}`);
		await until('fx.status() === "fresh" && !!fx.field()');
		await check('fx.field().value === "" && fx.drafts() === null && fx.el(".mc-submitted").hidden');

		await ev('fx.sendMode = "hold"; fx.edit("Submitted before removal"); fx.send().click(); fx.edit("Draft after submit")');
		await until('typeof fx.releaseHeld === "function"');
		const closed = await post(`/close?workspace=${workspace}&token=${token}`, { cardId: threadId });
		assert.equal(closed.status, 200, await closed.text());
		await until('fx.el(".mc-recovery")?.hidden === false && fx.el("h1").textContent === "Thread not found"');
		await reload();
		await until('fx.status() === "fresh" && fx.el(".mc-recovery")?.hidden === false');
		await ev('[...fx.el(".mc-recovery").querySelectorAll("button")].filter(b => b.textContent.startsWith("Copy")).forEach(b => b.click())');
		assert.deepEqual(JSON.parse(await ev('JSON.stringify(fx.copied)')), ["Draft after submit", "Submitted before removal"]);
		await ev('fx.el("#mobile-board").click()');
		await check('fx.el(".mc-group h2").textContent === "Draft recovery"');
		await ev('fx.el(".mc-row").click(); fx.discard = () => [...fx.el(".mc-recovery").querySelectorAll("button")].find(b => b.textContent === "Discard recovery").click(); fx.discard()');
		await check('!!fx.drafts() && !fx.el(".mc-recovery").hidden');
		await ev('fx.allowDiscard = true; fx.discard()');
		await check('fx.drafts() === null && fx.el(".mc-recovery").hidden');

		await viewport(320, 680);
		await ev('fx.el("#quick-launch").click(); fx.el(`[data-tool="git"]`).click()');
		await until('!!fx.el(".mg-commit")');
		await ev('fx.gitButton = (text, root = document) => [...root.querySelectorAll("button")].find(b => b.textContent === text)');
		await check('!fx.el(".mobile-git h1") && fx.el(\'select[aria-label="Branch"]\').value === "" && !fx.gitButton("Merge branch…")');
		await ev(`fx.commitRow = () => fx.el('[data-commit-hash="${selectedCommit}"]'); fx.commitActions = () => fx.commitRow().parentElement.querySelector(".mg-actions").click()`);
		await check(`fx.commitRow().querySelector(".mg-ref").textContent === ${JSON.stringify(longBranch)} && fx.commitRow().querySelector(".mg-ref-count").textContent === "+2 refs" && !fx.commitRow().querySelector(".mg-chevron")`);
		await check(`(() => {
			const row = fx.commitRow(), ref = row.querySelector(".mg-ref"), menu = row.parentElement.querySelector(".mg-actions");
			const lines = document.createRange(); lines.selectNodeContents(ref.querySelector("code"));
			return row.scrollWidth <= row.clientWidth && ref.scrollWidth <= ref.clientWidth && lines.getClientRects().length > 1
				&& menu.offsetHeight >= 44 && menu.offsetWidth >= 44 && !menu.offsetTop;
		})()`);
		await ev('fx.commitRow().click()');
		await until('!!fx.el(".mg-detail-refs")');
		assert.deepEqual(JSON.parse(await ev('JSON.stringify([...document.querySelectorAll(".mg-detail-refs code")].map(ref => ref.textContent))')), [longBranch, "topic-marker", "selected-tag"]);
		await ev('fx.el("#mobile-back").click()');
		await until('!!fx.commitRow()');
		await ev('fx.commitActions()');
		await check('fx.hittable(fx.gitButton("Merge…", fx.el(".mobile-item-wheel")))');
		await ev('fx.gitButton("Merge…", fx.el(".mobile-item-wheel")).click()');
		await until('fx.el(".mg-write-dialog [role=status]").textContent === "Commit or set aside local changes first."');
		await check('!fx.el(".mg-write-dialog [type=submit]")');
		await ev('fx.gitButton("Close",fx.el(".mg-write-dialog")).click(); fx.gitButton("Changes").click()');
		try { await until('!!fx.gitButton("Stage") && !fx.gitButton("Stage").disabled'); } catch (error) { throw new Error(await ev('fx.el(".mobile-git").innerText'), { cause: error }); }
		await ev('fx.gitButton("Stage").click()');
		await until('!!fx.gitButton("Unstage") && !fx.gitButton("Unstage").disabled');
		await ev('const field = fx.el(".mg-commit-form textarea"); field.value = "Phone commit"; field.dispatchEvent(new Event("input")); fx.gitButton("Commit staged files").click()');
		await until('!!fx.el(".mg-write-dialog form")');
		await check('fx.el(".mg-write-dialog").textContent.includes("1 staged file(s) on main")');
		await ev('fx.el(".mg-write-dialog [type=submit]").click()');
		await until('fx.el(".mg-write-dialog [role=status]").textContent === "Git action completed."');
		await ev('fx.gitButton("Close",fx.el(".mg-write-dialog")).click(); fx.gitButton("History").click()');
		await until('fx.el(".mg-commit")?.textContent.includes("Phone commit")');
		await ev('fx.el(".mg-commit-row .mg-actions").click(); fx.gitButton("Add tag").click()');
		await until('!!fx.el(".mg-write-dialog input")');
		await ev('fx.el(".mg-write-dialog input").value = "phone-tag"; fx.el(".mg-write-dialog [type=submit]").click()');
		await until('fx.el(".mg-write-dialog [role=status]").textContent === "Git action completed."');
		await ev('fx.gitButton("Close",fx.el(".mg-write-dialog")).click()');
		await until('fx.el(".mg-commit")?.textContent.includes("+1 ref")');
		await ev('fx.el(".mg-commit").click()');
		await until('fx.el(".mg-detail-refs")?.textContent.includes("phone-tag")');
		await ev('fx.el("#mobile-back").click()');
		await until('!!fx.commitRow()');
		await ev('fx.commitActions(); fx.gitButton("Merge…", fx.el(".mobile-item-wheel")).click()');
		await until(`fx.el(".mg-write-dialog [role=status]").textContent === "Merge commit ${selectedCommit.slice(0, 7)} into main."`);
		await ev('fx.el(".mg-write-dialog [type=submit]").click()');
		await until('fx.el(".mg-write-dialog [role=status]").textContent === "Git action completed."');
		await ev('fx.gitButton("Close",fx.el(".mg-write-dialog")).click()');
		await until('!!fx.el(".mg-commit .mg-head") && fx.el(".mg-commit").textContent.includes("Merge commit")');

		// Board tree, header pager, and Settings on a fresh thread with owned and unowned cards.
		const alone = await post(`/thread?workspace=${workspace}&token=${token}`, { title: "Alone fixture", provider: "fixture-provider", model: "fixture-model" });
		const aloneBody = await alone.text();
		assert.equal(alone.status, 200, aloneBody);
		const { threadId: aloneId } = JSON.parse(aloneBody);
		const pagerThread = await post(`/thread?workspace=${workspace}&token=${token}`, { title: "Pager fixture", provider: "fixture-provider", model: "fixture-model" });
		const pagerBody = await pagerThread.text();
		assert.equal(pagerThread.status, 200, pagerBody);
		const { threadId: pagerId } = JSON.parse(pagerBody);
		const noteIds = [];
		const noteMarkdown = [
			"[[first-owned|Read the first note]]", "", "1. Open the frame.[^frame]", "2. Keep the pager.[^wire]",
			"[^wire]: `server/cards.ts:154`", "[^frame]: `public/client/board.js:2623`", "",
			"```md", "- [ ] Example task", "```", "- [ ] Real task",
		].join("\r\n");
		for (const [title, key, markdown] of [
			["First owned note", "first-owned", "First owned note body."],
			["Second owned note", "second-owned", noteMarkdown],
		]) {
			const made = await post(`/card/note?workspace=${workspace}&token=${token}`, { title, key, markdown, threadRoot: pagerId });
			const madeBody = await made.text();
			assert.equal(made.status, 200, madeBody);
			noteIds.push(JSON.parse(madeBody).cardId);
			await delay(20);
		}
		const loose = await post(`/card/note?workspace=${workspace}&token=${token}`, { title: "Loose note", markdown: "Loose note body." });
		const looseBody = await loose.text();
		assert.equal(loose.status, 200, looseBody);
		const [firstNote, secondNote] = noteIds;
		await viewport(320, 680);
		await navigate(`${base}${path}?view=mobile&token=${token}#thread/${aloneId}`);
		await until('fx.status() === "fresh" && !!fx.field()');
		await check('!fx.el("#mobile-pager").hidden && fx.el("#mobile-prev").disabled && fx.el("#mobile-next").disabled');
		await check('fx.el("#mobile-page-position").textContent === "Chat · 0 cards"');
		await navigate(`${base}${path}?view=mobile&token=${token}#thread/${pagerId}`);
		await until('fx.status() === "fresh" && !!fx.field()');
		await check('!fx.el("#mobile-pager").hidden && fx.el("#mobile-bar").classList.contains("has-pager")');
		await check('fx.el("#mobile-prev").disabled && !fx.el("#mobile-next").disabled');
		await check('fx.hittable(fx.el("#mobile-prev")) && fx.hittable(fx.el("#mobile-next")) && !fx.hittable(fx.el("#mobile-theme")) && !fx.hittable(fx.el("#mobile-classic"))');
		await check('fx.el("#mobile-bar").scrollWidth <= fx.el("#mobile-bar").clientWidth && fx.el("#mobile-bar").scrollHeight <= fx.el("#mobile-bar").clientHeight');
		await ev('fx.el("#mobile-next").click()');
		await until(`location.hash === ${JSON.stringify(`#card/${secondNote}`)} && !!fx.el(".mc-detail")`);
		await check('!fx.el("#mobile-prev").disabled && !fx.el("#mobile-next").disabled && fx.el("#mobile-page-position").textContent === "Card 1 of 2"');
		const noteShape = selector => `(() => {
			const body = document.querySelector(${JSON.stringify(selector)});
			return JSON.stringify([".xref", "sup.fn", ".fn-list > li"].map(part => [...body.querySelectorAll(part)].map(n => n.textContent)));
		})()`;
		const mobileNote = await ev(noteShape(".mc-body .mc-markdown"));
		assert.deepEqual(JSON.parse(mobileNote), [["Read the first note"], ["1", "2"], ["public/client/board.js:2623", "server/cards.ts:154"]]);
		await ev('fx.el(".mc-markdown .xref").click()');
		await until(`location.hash === ${JSON.stringify(`#card/${firstNote}`)}`);
		await check('!fx.el("#mobile-prev").disabled && fx.el("#mobile-next").disabled');
		await ev('fx.el("#mobile-prev").click()');
		await until(`location.hash === ${JSON.stringify(`#card/${secondNote}`)}`);
		await ev('fx.el("#mobile-prev").click()');
		await until(`location.hash === ${JSON.stringify(`#thread/${pagerId}`)}`);
		await check('fx.el("#mobile-prev").disabled');
		await ev('fx.edit("Pager draft"); fx.el("#mobile-next").click()');
		await until(`location.hash === ${JSON.stringify(`#card/${secondNote}`)}`);
		await ev('fx.el("#mobile-prev").click()');
		await until(`location.hash === ${JSON.stringify(`#thread/${pagerId}`)} && fx.field()?.value === "Pager draft"`);
		await ev('history.back()');
		await until(`location.hash === ${JSON.stringify(`#card/${secondNote}`)}`);
		await ev('fx.el("#mobile-board").click()');
		await until('location.hash === "#threads" && !!fx.el(".mc-tree-group")');
		await check('fx.el(".mc-board-title").textContent === "Board" && !!fx.el("#mobile-board svg rect")');
		await check('fx.el(".mc-tree-head").firstElementChild.matches(".mc-tree-toggle") && !fx.el(".mc-tree-head .mc-mark") && fx.el(".mc-tree-head .mc-muted").textContent === "2 cards"');
		await check('fx.el(".mc-tree-toggle").getAttribute("aria-expanded") === "true" && !fx.el(".mc-tree-cards").hidden && fx.el(".mc-tree-cards").textContent.indexOf("Second owned note") < fx.el(".mc-tree-cards").textContent.indexOf("First owned note")');
		await check('getComputedStyle(fx.el(".mc-tree-cards > .mc-row"), "::before").content !== "none" && parseFloat(getComputedStyle(fx.el(".mc-tree-cards > .mc-row")).borderTopLeftRadius) > 0');
		await ev('fx.el(".mc-tree-toggle").click()');
		await check('fx.el(".mc-tree-cards").hidden');
		await ev('location.hash = "#cards"');
		await until('location.hash === "#cards" && fx.el("#mobile-board").getAttribute("aria-current") === "page"');
		await check('fx.el(".mc-tree-toggle").getAttribute("aria-expanded") === "true" && !fx.el(".mc-tree-cards").hidden && fx.el(".mc-tree-cards").textContent.includes("Second owned note") && fx.scroll().textContent.includes("Loose note")');
		await ev('fx.el("#mobile-board").click()');
		await until('location.hash === "#threads"');
		await check('fx.el(".mc-tree-label").textContent === "Board cards" && fx.hittable(fx.el(".mc-tree-loose .mc-row"))');
		await check('fx.el(`[aria-label="Cards for Alone fixture"]`)?.disabled && fx.el(`[aria-label="Cards for Alone fixture"]`).getAttribute("aria-expanded") === "false"');
		await ev('fx.el(`[aria-label="Cards for Pager fixture"]`).click()');
		await check('fx.el(`[aria-label="Cards for Pager fixture"]`).getAttribute("aria-expanded") === "true"');
		await ev('location.hash = "#cards"');
		await until('location.hash === "#cards"');
		await check('fx.el(`[aria-label="Cards for Alone fixture"]`)?.disabled && fx.el(`[aria-label="Cards for Alone fixture"]`).getAttribute("aria-expanded") === "false"');
		await check('fx.el(".mc-tree-loose").textContent.includes("Loose note")');
		await ev('fx.el(`[aria-label="Cards for Pager fixture"]`).click()');
		await check('fx.el(`[aria-label="Cards for Pager fixture"]`).getAttribute("aria-expanded") === "false"');
		await ev('fx.el("#mobile-board").click()');
		await until('location.hash === "#threads"');
		await check('fx.el(`[aria-label="Cards for Pager fixture"]`).getAttribute("aria-expanded") === "true"');
		await ev('location.hash = "#cards"');
		await until('location.hash === "#cards"');
		await check('fx.el(`[aria-label="Cards for Pager fixture"]`).getAttribute("aria-expanded") === "false"');

		const looseRow = `[data-item-wheel="${JSON.parse(looseBody).cardId}"]`;
		const pagerRow = `[data-item-wheel="${pagerId}"]`;
		const aloneRow = `[data-item-wheel="${aloneId}"]`;
		const exists = selector => `!!fx.el(${JSON.stringify(selector)})`;
		const scrollTo = selector => ev(`fx.el(${JSON.stringify(selector)}).scrollIntoView({ block: "center" })`);
		await scrollTo(looseRow);
		await hold(looseRow, "touch");
		await check('location.hash === "#cards" && Array.from(document.querySelectorAll(".mobile-item-wheel-choice"), n => n.textContent).join() === "Close card"');
		await ev('fx.el(".mobile-item-wheel-choice").click()');
		await until(`!${exists(looseRow)} && fx.el(".mc-board-notice button:not([hidden])")`);
		await ev('fx.el(".mc-board-notice button").click()');
		await until(exists(looseRow));
		await scrollTo(pagerRow);
		await hold(pagerRow, "touch");
		await check('Array.from(document.querySelectorAll(".mobile-item-wheel-choice"), n => n.textContent).join() === "Close thread card,Delete thread…"');
		await ev('fx.el(".mobile-item-wheel-choice").click()');
		await until(`!${exists(pagerRow)} && fx.el(".mc-tree-loose").textContent.includes("First owned note") && fx.el(".mc-board-notice button:not([hidden])")`);
		await ev('fx.el(".mc-board-notice button").click()');
		await until(exists(pagerRow));
		await scrollTo(aloneRow);
		await hold(aloneRow, "touch");
		await ev('fx.el(".mobile-item-wheel-choice:last-child").click()');
		await until('fx.el(".mc-delete-sheet[open]") && !fx.el(".mc-delete-confirm").disabled');
		await check('fx.el(".mc-delete-sheet").textContent.includes("Alone fixture") && fx.hittable(fx.el(".mc-delete-confirm"))');
		await ev('fx.el(".mc-delete-footer button:first-child").click()');
		await check(`!fx.el(".mc-delete-sheet[open]") && ${exists(aloneRow)}`);
		await hold(aloneRow, "touch");
		await ev('fx.el(".mobile-item-wheel-choice:last-child").click()');
		await until('fx.el(".mc-delete-sheet[open]") && !fx.el(".mc-delete-confirm").disabled');
		await ev('fx.el(".mc-delete-confirm").click()');
		await until(`!${exists(aloneRow)} && !fx.el(".mc-delete-sheet[open]") && fx.el(".mc-board-notice").textContent.includes("Thread permanently deleted.")`);
		await check('fx.el(".mc-board-notice button").hidden');

		// Stream the same card updates the daemon sends during a wait and its completion.
		await ev('fx.el("#mobile-board").click()');
		await until('location.hash === "#threads"');
		await ev(`fx.cardEvent = (type, card) => fx.streams.at(-1).dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ type, card, id: card.id }) }));
			fx.parent = { id: "parent-fixture", type: "sticky", title: "Waiting fixture", status: "sent", turns: [] };
			fx.child = { id: "child-fixture", type: "sticky", title: "Review fixture", parentThread: fx.parent.id, status: "sent", turns: [] };
			fx.threadGroup = id => fx.el('[data-key="thread:' + id + '"]');
			fx.cardEvent("card", fx.parent); fx.cardEvent("card", fx.child);
			fx.cardEvent("update", { ...fx.parent, waitingOn: [{ id: fx.child.id, title: fx.child.title, child: true }] });`);
		await check('fx.threadGroup(fx.parent.id).querySelector(".mc-thread-badge").textContent.includes("Waiting on child")');
		await check('fx.threadGroup(fx.parent.id).querySelector(".mc-wait-reason").textContent === "Waiting for Review fixture"');
		await check('fx.el(`[aria-label="Children and cards for Waiting fixture"]`).getAttribute("aria-expanded") === "false"');
		await ev('fx.el(`[aria-label="Children and cards for Waiting fixture"]`).click()');
		await check('fx.threadGroup(fx.parent.id).contains(fx.threadGroup(fx.child.id)) && fx.hittable(fx.threadGroup(fx.child.id).querySelector(".mc-row"))');
		await check('fx.threadGroup(fx.child.id).querySelector(".mc-thread-badge").dataset.state === "running"');
		await ev('fx.cardEvent("update", { ...fx.child, status: "answered", turns: [{ status: "answered" }] }); fx.cardEvent("update", fx.parent)');
		await check('fx.threadGroup(fx.parent.id).querySelector(".mc-wait-reason").hidden && fx.threadGroup(fx.parent.id).querySelector(".mc-thread-badge").dataset.state === "running"');
		await check('fx.threadGroup(fx.child.id).querySelector(".mc-thread-badge").textContent.includes("Finished")');
		await check('fx.threadGroup(fx.parent.id).scrollWidth <= fx.threadGroup(fx.parent.id).clientWidth');
		await ev('document.documentElement.style.setProperty("--mobile-ui-scale", "2")');
		await check('fx.threadGroup(fx.parent.id).scrollWidth <= fx.threadGroup(fx.parent.id).clientWidth');
		await ev('document.documentElement.style.setProperty("--mobile-ui-scale", "1"); fx.cardEvent("remove", fx.parent); fx.cardEvent("remove", fx.child)');
		await ev('fx.el("#mobile-settings-tab").click()');
		await until('location.hash === "#settings" && !fx.el("#mobile-settings").hidden');
		await check('fx.el("#mobile-settings-tab").getAttribute("aria-current") === "page" && fx.el("#mobile-conversation").hidden && fx.el("#mobile-back").hidden && fx.el("#mobile-pager").hidden && fx.el("#mobile-settings").textContent.includes("Audio")');
		await check('fx.el("#dictationLanguage").value === "auto" && fx.el("#dictationLanguage").options.length === 4');
		await ev('const language = fx.el("#dictationLanguage"); language.value = "sk-en"; language.dispatchEvent(new Event("change"))');
		await navigate(`${base}${path}?view=mobile&token=${token}#settings`);
		await until('fx.el("#dictationLanguage")?.value === "sk-en"');
		await ev('localStorage.setItem("pi-studio.dictation.language.v1", "en"); window.dispatchEvent(new StorageEvent("storage", { key: "pi-studio.dictation.language.v1", newValue: "en" }))');
		await until('fx.el("#dictationLanguage")?.value === "en"');
		await ev('fx.el("#mobile-board").click()');
		await until('location.hash === "#threads" && fx.el("#mobile-settings").hidden');

		const settingsUrl = `${base}${path}?view=mobile&token=${token}#settings`;
		await navigate(settingsUrl);
		await until('!fx.el("#mobile-settings").hidden');
		await viewport(320, 680);
		await check('Array.from(fx.el("#mobile-ui-scale").options, option => option.value).join() === "50,66,75,100,125,150,200"');
		await check('fx.el("#mobile-ui-scale").value === "100"');
		const { context: otherTab } = await call("browsingContext.create", { type: "tab", background: true });
		await call("browsingContext.navigate", { context: otherTab, url: settingsUrl, wait: "complete" });
		await ev(`fx.setScale = (value) => { const select = fx.el("#mobile-ui-scale"); select.value = value; select.dispatchEvent(new Event("change")); };
			fx.iconWidth = () => fx.el("#mobile-settings-tab .icon").getBoundingClientRect().width;
			fx.normalIcon = fx.iconWidth(); fx.normalHeading = fx.el("#mobile-settings h1").getBoundingClientRect().height;
			fx.setScale("125");`);
		await check('Math.abs(fx.iconWidth() / fx.normalIcon - 1.25) < .02 && Math.abs(fx.el("#mobile-settings h1").getBoundingClientRect().height / fx.normalHeading - 1.25) < .05');
		await waitFor(() => ev('document.querySelector("#mobile-ui-scale")?.value === "125" && getComputedStyle(document.body).zoom === "1.25"', otherTab), () => "scale in the other tab");
		await call("browsingContext.close", { context: otherTab });
		for (const value of ["50", "200"]) {
			await ev(`fx.setScale(${JSON.stringify(value)})`);
			await check(`Math.abs(fx.iconWidth() / fx.normalIcon - ${Number(value) / 100}) < .02 && fx.hittable(fx.el("#mobile-settings-tab")) && fx.hittable(fx.el("#mobile-ui-scale"))`);
		}
		await reload();
		await until('fx.el("#mobile-ui-scale")?.value === "200" && Number(getComputedStyle(document.body).zoom) === 2');
		await ev(`location.hash = ${JSON.stringify(`#thread/${pagerId}`)}`);
		await until('!!fx.field() && !fx.el("#mobile-pager").hidden');
		await check('fx.hittable(fx.el("#mobile-back")) && fx.hittable(fx.el("#mobile-next")) && fx.hittable(fx.send())');
		const wheelFits = '[...document.querySelectorAll(".mobile-item-wheel-choice")].length === 8 && [...document.querySelectorAll(".mobile-item-wheel-choice")].every(fx.hittable)';
		await ev('fx.el(".card-sticker-handle").scrollIntoView({ block: "center" })');
		await hold(".card-sticker-handle", "touch");
		await check(wheelFits);
		await ev('const items = document.querySelectorAll(".mobile-item-wheel-choice"); items[0].click(); items[1].click();');
		await check('fx.el(".mobile-item-wheel-done").textContent === "Done · 2/8"');
		await ev('fx.el(".mobile-item-wheel-done").click()');
		await until('document.querySelectorAll(".card-sticker").length === 2');
		await reload();
		await until('document.querySelectorAll(".card-sticker").length === 2');
		await ev('fx.el("#quick-launch").click()');
		await check('fx.el("#quick-wheel").classList.contains("is-compact") && [...document.querySelectorAll(".mobile-quick-tool:not([hidden])")].every(fx.hittable)');
		await ev('fx.el(".mobile-quick-tool[data-tool=context]").click()');
		await check('fx.el("#quick-sheet").open && fx.hittable(fx.el(".mobile-quick-close"))');
		await ev('fx.el(".mobile-quick-close").click(); fx.el("#mobile-settings-tab").click()');
		await until('!fx.el("#mobile-settings").hidden');
		await ev('const scale = fx.el("#mobile-ui-scale"); scale.value = "100"; scale.dispatchEvent(new Event("change"))');

		await viewport(1000, 750);
		const note = await post(`/card/note?workspace=${workspace}&token=${token}`, { key: "sticker-browser", markdown: "Classic sticker fixture" });
		assert.equal(note.status, 200);
		const { cardId: noteId } = await note.json();
		await navigate(`${base}${path}?view=classic&token=${token}&jump=sticker-browser`);
		const classicNote = `.card[data-id="${secondNote}"] .note-body`;
		await until(`!!fx.el(${JSON.stringify(`${classicNote} .fn-list`)})`);
		assert.equal(await ev(noteShape(classicNote)), mobileNote);
		const classicTask = JSON.stringify(`${classicNote} .tick`);
		await ev(`fx.el(${classicTask}).click()`);
		await until(`fx.el(${classicTask})?.textContent === "☑"`);
		await check(`fx.el(${JSON.stringify(`${classicNote} pre`)}).textContent === "- [ ] Example task"`);
		const selector = `.card[data-id="${noteId}"] .head`;
		await until(`!!fx.el(${JSON.stringify(selector)})`);
		await ev(`fx.stickerHead = fx.el(${JSON.stringify(selector)}); fx.stickerCard = fx.stickerHead.parentElement;
			fx.stickerWidth = fx.stickerCard.style.width; fx.stickerCard.style.width = "240px";
			fx.stickers = () => [...fx.stickerCard.querySelectorAll(".card-sticker")];
			fx.stickerLabels = () => fx.stickers().flatMap(sticker => [...sticker.querySelectorAll(".card-sticker-label")])
				.filter(label => getComputedStyle(label).display !== "none").map(label => label.textContent);
			fx.stickersAbove = () => fx.stickers().every(sticker => sticker.getBoundingClientRect().bottom < fx.stickerHead.getBoundingClientRect().top + 12);
			fx.stickersInline = () => fx.stickers().every(sticker => {
				const { left, right, top, bottom } = sticker.getBoundingClientRect();
				const gap = fx.stickerHead.querySelector(".spacer").getBoundingClientRect();
				const head = fx.stickerHead.getBoundingClientRect();
				return left >= gap.left - 2 && right <= gap.right + 3 && top >= head.top && bottom <= head.bottom;
			});`);
		const point = await headPoint(selector);
		const left = await ev('fx.stickerCard.style.left');
		await hold(selector);
		await check(wheelFits);
		await ev('document.querySelectorAll(".mobile-item-wheel-choice")[3].click(); fx.el(".mobile-item-wheel-done").click()');
		await check(`fx.stickerLabels().join() === "Needs review" && fx.stickersAbove() && fx.stickerCard.style.left === ${JSON.stringify(left)}`);
		await ev('fx.stickerCard.style.width = "900px"');
		await check('fx.stickersInline() && fx.stickerLabels().join() === "Needs review"');
		await ev('fx.stickers()[0].click(); document.querySelectorAll(".mobile-item-wheel-choice")[4].click(); fx.el(".mobile-item-wheel-done").click()');
		await check('fx.stickersInline() && fx.stickerLabels().join() === "Needs review,Important"');
		await ev('fx.stickerCard.style.width = "240px"');
		await check('fx.stickers().length === 2 && fx.stickerLabels().length === 0 && fx.stickersAbove()');
		await ev('fx.stickerCard.style.width = fx.stickerWidth');
		await pointer([{ type: "pointerMove", ...point }, { type: "pointerDown", button: 0 },
			{ type: "pointerMove", x: point.x + 45, y: point.y + 20 }, { type: "pointerUp", button: 0 }]);
		await check(`fx.el(${JSON.stringify(selector)}).parentElement.style.left !== ${JSON.stringify(left)} && !fx.el(".mobile-item-wheel-multiple")`);

		await viewport(1440, 900);
		const openScale = `fx.el("#configBtn").click()`;
		const desktopSelect = 'select[data-ui-scale="desktop"]';
		const mobileSelect = 'select[data-ui-scale="mobile"]';
		const setScale = (surface, value) => `(() => {
			const select = document.querySelector(${JSON.stringify(surface)});
			select.value = ${JSON.stringify(value)};
			select.dispatchEvent(new Event("change"));
		})()`;
		await ev(openScale);
		await until(`!!fx.el(${JSON.stringify(desktopSelect)})`);
		await ev(`const scale = fx.el(${JSON.stringify(desktopSelect)}).closest("details"); scale.open = scale.parentElement.closest("details").open = true;`);
		await check(`fx.el(${JSON.stringify(desktopSelect)}).closest("details").open && fx.el(${JSON.stringify(desktopSelect)}).value === "100" && Array.from(fx.el(${JSON.stringify(desktopSelect)}).options, o => o.value).join() === "50,66,75,100,125,150,200"`);
		const { context: mobileTab } = await call("browsingContext.create", { type: "tab", background: true });
		await call("browsingContext.navigate", { context: mobileTab, url: settingsUrl, wait: "complete" });
		await ev(setScale(mobileSelect, "75"));
		await waitFor(() => ev('document.querySelector("#mobile-ui-scale")?.value === "75"', mobileTab), () => "Mobile scale from Classic Settings");
		await ev(setScale("#mobile-ui-scale", "100"), mobileTab);
		await until(`fx.el(${JSON.stringify(mobileSelect)}).value === "100"`);
		await call("browsingContext.navigate", { context: mobileTab, url: `${base}${path}?view=classic&token=${token}`, wait: "complete" });
		const cameraZoom = await ev('fx.el("#world").style.zoom');
		for (const value of ["125", "200"]) {
			const title = JSON.stringify(selector);
			const factor = Number(value) / 100;
			await ev(setScale(desktopSelect, value));
			await check(`Math.abs(fx.el("header").getBoundingClientRect().height - 44 * ${factor}) <= 1 && fx.el("#world").style.zoom === ${JSON.stringify(cameraZoom)}`);
			await waitFor(() => ev(`Number(getComputedStyle(document.body).zoom) === ${factor}`, mobileTab), () => "Desktop scale in the other tab");
			await ev(openScale);
			await ev('fx.el("#viewBtn").click()');
			await check('fx.hittable(fx.el("#viewMenu button")) && Math.abs(fx.el("#viewMenu").getBoundingClientRect().left - fx.el("#viewBtn").getBoundingClientRect().left) < 15');
			await ev('fx.el("#viewBtn").click()');
			const start = await headPoint(selector);
			const before = await ev(`fx.el(${title}).getBoundingClientRect().left`);
			await pointer([{ type: "pointerMove", ...start }, { type: "pointerDown", button: 1 },
				{ type: "pointerMove", x: start.x + 36, y: start.y }, { type: "pointerUp", button: 1 }]);
			await check(`Math.abs(fx.el(${title}).getBoundingClientRect().left - ${before} - 36) < 2`);
			const cardPoint = await headPoint(selector);
			const cardBefore = await ev(`fx.el(${title}).getBoundingClientRect().left`);
			await pointer([{ type: "pointerMove", ...cardPoint }, { type: "pointerDown", button: 0 },
				{ type: "pointerMove", x: cardPoint.x + 36, y: cardPoint.y }, { type: "pointerUp", button: 0 }]);
			await check(`Math.abs(fx.el(${title}).getBoundingClientRect().left - ${cardBefore} - 36) < 2`);
			await ev(openScale);
			await until(`fx.el(${JSON.stringify(desktopSelect)})?.value === ${JSON.stringify(value)}`);
		}
		await call("browsingContext.close", { context: mobileTab });
		await reload();
		await until('Number(getComputedStyle(document.body).zoom) === 2');
		await ev(openScale);
		await until(`!!fx.el(${JSON.stringify(desktopSelect)})`);
		await ev(setScale(desktopSelect, "100"));

		// HTML cards run local interaction in a sandbox and keep their state on board updates.
		const html = `<button id="preview" onclick="this.textContent = 'Clicked'">Try mock</button>
			<div style="width:1800px;height:1200px"></div>`;
		const putPreview = (title, content) => post(`/card/html?workspace=${workspace}&token=${token}`, {
			key: "mobile-html-preview", threadRoot: pagerId, title, html: content,
		});
		const added = await putPreview("Interactive fixture", html);
		assert.equal(added.status, 200);
		const { cardId: previewId } = await added.json();
		await ev(`location.assign(${JSON.stringify(`${base}${path}?view=mobile&token=${token}#card/${previewId}`)})`);
		await until('!!document.querySelector(".mc-html-frame")');
		await viewport(320, 680);
		await check('fx.el(".mc-html-frame").getAttribute("sandbox") === "allow-scripts" && fx.el(".mc-html-frame + .mc-body a").textContent === "Open in Classic" && !fx.el(".mc-html-frame + .mc-body a").hidden');
		await check('fx.el(".mc-html-frame").getBoundingClientRect().right <= innerWidth && !fx.el("#mobile-pager").hidden');
		const childContext = async () => (await call("browsingContext.getTree", { root: context })).contexts[0].children?.[0]?.context;
		let previewContext;
		await waitFor(async () => {
			previewContext = await childContext();
			return previewContext && await ev('!!document.querySelector("#preview")', previewContext);
		}, () => "HTML card iframe did not render");
		assert.equal(await ev('try { parent.document.body; false } catch (error) { error.name === "SecurityError" }', previewContext), true);
		assert.equal(await ev('document.querySelector("#preview").click(); document.querySelector("#preview").textContent', previewContext), "Clicked");
		assert.equal(await ev('window.scrollTo(0, 100); scrollY > 0', previewContext), true);
		const updated = await putPreview("Retitled interactive fixture", html);
		assert.equal(updated.status, 200);
		assert.equal((await updated.json()).cardId, previewId);
		await until('fx.el(".mc-html-frame")?.title === "Retitled interactive fixture"');
		assert.equal(await childContext(), previewContext);
		assert.equal(await ev('document.querySelector("#preview").textContent', previewContext), "Clicked");
		await ev('fx.el("#mobile-prev").click()');
		await until(`location.hash === ${JSON.stringify(`#thread/${pagerId}`)} && !fx.el(".mc-html-frame")`);
		await ev('fx.el("#mobile-next").click()');
		await until(`location.hash === ${JSON.stringify(`#card/${previewId}`)} && !!fx.el(".mc-html-frame")`);
		assert.equal(await ev('fetch("/logout", { method: "POST" }).then(r => r.status)'), 200);
		await until('fx.status() === "signed-out" && !fx.el(".mc-html-frame")');

		assert.deepEqual(errors, []);
		await navigate(`${base}/w/000000?view=mobile&token=${token}`);
		await until('fx.status() === "unavailable" && fx.el("#mobile-status").textContent === "no such workspace"');
		await check('!fx.field() && !fx.el("#mobile-workspaces").hidden && fx.el("#mobile-unlock").hidden');
		const missingStreamError = `Firefox can’t establish a connection to the server at ${base}/events?workspace=000000.`;
		assert.deepEqual(errors.filter((error) => error !== missingStreamError), []);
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
