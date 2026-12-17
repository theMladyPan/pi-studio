import assert from "node:assert/strict";
import { test } from "node:test";
// @ts-expect-error The served JavaScript module has no Node type declarations.
import { HARNESSES, createHarnessTabs, formatModelPayload, formatQuotaSummary, harnessLabel, modelsUrl, parseModelValue, thinkingLabel, usageUrl } from "../public/client/model-picker.js";
// @ts-expect-error The served JavaScript module has no Node type declarations.
import { settingsWriteBody } from "../public/client/settings-tree.js";

const url = (path: string) => new URL(path, "http://studio.test");

test("model and usage URLs encode context and accept existing auth query parameters", () => {
	assert.equal(modelsUrl({ harness: "pi" }), "/models?harness=pi");
	const models = url(modelsUrl({ harness: "agy", workspace: "board & two", card: "child/#1", scope: "all models", auth: "?token=a%2Bb&workspace=old" }));
	assert.equal(models.pathname, "/models");
	assert.deepEqual([...models.searchParams], [
		["harness", "agy"], ["workspace", "board & two"], ["card", "child/#1"], ["scope", "all models"], ["token", "a+b"],
	]);
	assert.equal(usageUrl({ harness: "agy", fresh: false }), "/usage?harness=agy");
	assert.equal(usageUrl({ harness: "agy", fresh: true, auth: { token: "a&b" } }), "/usage?harness=agy&fresh=1&token=a%26b");
});

test("quota summaries retain zero, skip empty windows, and show trouble and available resets", () => {
	const windows = [
		{ group: "Gemini", label: "5h", window: "5h", remainingPercent: 98.999 },
		{ group: "Gemini", label: "weekly", window: "weekly", remainingPercent: 0 },
		{ group: "Other", label: "5h", window: "5h", resetsAt: "invalid" },
	];
	assert.equal(formatQuotaSummary({ windows }), "Gemini 5h 99% · Weekly 0%");
	assert.equal(formatQuotaSummary({ windows, trouble: "quota temporarily unavailable" }), "Gemini 5h 99% · Weekly 0% · quota temporarily unavailable");
	assert.equal(formatQuotaSummary({ windows: [] }), "");
	assert.match(formatQuotaSummary({ windows: [{ label: "5h", resetsAt: "2035-01-02T03:04:05Z" }] }), /^5h \(resets .+\)$/);
});

test("assignments preserve slashes and use the selected harness in one settings write", () => {
	const field = { pick: "model", harness: "pi", write: { body: { harness: "pi", provider: "@head", model: "@rest" } } };
	const parsed = parseModelValue("fictional-provider/group/fictional-model");
	assert.ok(parsed);
	const pi = formatModelPayload({ harness: "pi", ...parsed });
	assert.deepEqual(pi, { harness: "pi", provider: "fictional-provider", model: "group/fictional-model" });
	assert.deepEqual(settingsWriteBody(field, pi), pi);
	const agy = formatModelPayload({ harness: "agy", provider: "agy", model: "fictional-model" });
	assert.deepEqual(settingsWriteBody(field, agy), agy);
	assert.deepEqual(settingsWriteBody(field, "fictional-provider/group/fictional-model"), pi);
	assert.deepEqual(settingsWriteBody({ ...field, write: { body: { helperProvider: "@head", helperModel: "@rest" } } }, pi), {
		helperProvider: "fictional-provider", helperModel: "group/fictional-model",
	});
	assert.equal(parseModelValue("provider/"), null);
	assert.equal(parseModelValue("/model"), null);
	assert.equal(parseModelValue("model"), null);
});

test("use the familiar harness and thinking labels", () => {
	assert.deepEqual(HARNESSES.map(harnessLabel), ["Pi", "agy"]);
	assert.equal(thinkingLabel("xhigh"), "Extra");
	assert.deepEqual(["off", "minimal", "low", "medium", "high", "max"].map(thinkingLabel), ["off", "minimal", "low", "medium", "high", "max"]);
});

class FakeElement extends EventTarget {
	children: FakeElement[] = [];
	attributes = new Map<string, string>();
	textContent = "";
	title = "";
	disabled = false;
	append(child: FakeElement) { this.children.push(child); }
	setAttribute(name: string, value: string) { this.attributes.set(name, value); }
}

test("tabs browse without reselecting the active tab and enforce locks and allowlists", (t) => {
	t.mock.method(globalThis, "fetch", () => assert.fail("browsing a tab must only call onSelect"));
	Object.defineProperty(globalThis, "document", { configurable: true, value: { createElement: () => new FakeElement() } });
	t.after(() => Reflect.deleteProperty(globalThis, "document"));
	const browsed: string[] = [];
	const onSelect = (harness: string) => browsed.push(harness);
	const options = { allowedHarnesses: HARNESSES, activeHarness: "pi", onSelect };
	const tabs = createHarnessTabs(options) as unknown as FakeElement;
	const [pi, agy] = tabs.children;
	const pressed = () => tabs.children.map(button => button.attributes.get("aria-pressed"));
	assert.deepEqual(pressed(), ["true", "false"]);
	pi.dispatchEvent(new Event("click"));
	agy.dispatchEvent(new Event("click"));
	agy.dispatchEvent(new Event("click"));
	assert.deepEqual(browsed, ["agy"]);
	assert.deepEqual(pressed(), ["false", "true"]);
	pi.dispatchEvent(new Event("click"));
	assert.deepEqual(browsed, ["agy", "pi"]);

	const locked = createHarnessTabs({ ...options, locked: true, lockedReason: "Start a new thread to change harness." }) as unknown as FakeElement;
	assert.equal(locked.children[0].disabled, false);
	assert.equal(locked.children[1].disabled, true);
	assert.equal(locked.children[1].title, "Start a new thread to change harness.");
	locked.children[1].dispatchEvent(new Event("click"));
	assert.deepEqual(browsed, ["agy", "pi"]);
	const helper = createHarnessTabs({ ...options, allowedHarnesses: ["pi"] }) as unknown as FakeElement;
	assert.deepEqual(helper.children.map(button => button.textContent), ["Pi"]);
});
