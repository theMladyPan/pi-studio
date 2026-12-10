import assert from "node:assert/strict";
import { test } from "node:test";
import type { TestContext } from "node:test";
// @ts-expect-error The served JavaScript module has no Node type declarations.
import { createPlayback } from "../public/client/mobile/playback.js";

type Voice = { name: string; localService?: boolean; lang: string };
class Utterance {
	voice?: Voice;
	lang?: string;
	onend?: () => void;
	onerror?: () => void;
	readonly text: string;
	constructor(text: string) { this.text = text; }
}

function fixture(t: TestContext, voices: Voice[]) {
	const synth = { getVoices: () => voices, speak: t.mock.fn((_utterance: Utterance) => {}), cancel: t.mock.fn() };
	for (const [key, value] of Object.entries({
		document: { documentElement: { lang: "en-GB" } }, speechSynthesis: synth, SpeechSynthesisUtterance: Utterance,
	})) {
		const before = Object.getOwnPropertyDescriptor(globalThis, key);
		Object.defineProperty(globalThis, key, { configurable: true, value });
		t.after(() => {
			if (before) Object.defineProperty(globalThis, key, before);
			else Reflect.deleteProperty(globalThis, key);
		});
	}
	const onChange = t.mock.fn();
	return { synth, onChange, playback: createPlayback(onChange) };
}

const remote = { name: "Fixture remote", localService: false, lang: "en-GB" };
const local = { name: "Fixture local", localService: true, lang: "en-US" };

test("Listen leaves text readable and never falls back to a voice not marked local", (t) => {
	const voices = [remote, { name: "Fixture unspecified", lang: "en-GB" }];
	const { synth, onChange, playback } = fixture(t, voices);
	playback.toggle("reply", "Some readable text");
	voices.length = 0;
	playback.toggle("reply", "Some readable text");
	assert.equal(synth.speak.mock.callCount(), 0);
	assert.deepEqual(onChange.mock.calls.map(({ arguments: args }) => args), [
		["reply", false, "No on-device voice is available."],
		["reply", false, "On-device voices are still loading or unavailable. Try Listen again."],
	]);
});

test("Listen picks an explicit local voice, and Stop cancels only the active utterance", (t) => {
	const { synth, onChange, playback } = fixture(t, [remote, { ...local, lang: "fr-FR" }, local]);
	assert.equal(synth.speak.mock.callCount(), 0);
	playback.toggle("reply", "First completed reply");
	const [first] = synth.speak.mock.calls[0].arguments;
	assert.equal(first.voice, local);
	assert.equal(first.lang, "en-US");
	assert.equal(first.text, "First completed reply");
	assert.equal(playback.owns("reply"), true);
	playback.toggle("reply", "First completed reply");
	assert.equal(playback.owns("reply"), false);
	assert.equal(synth.cancel.mock.callCount(), 1);
	assert.deepEqual(onChange.mock.calls.at(-1)?.arguments, ["reply", false, "Playback stopped."]);

	playback.toggle("next", "Next completed reply");
	first.onerror?.();
	first.onend?.();
	assert.equal(playback.owns("next"), true, "late callbacks from a stopped voice cannot stop a later reply");
	playback.stop();
	assert.equal(synth.cancel.mock.callCount(), 2);
	assert.equal(playback.owns("next"), false);
});
