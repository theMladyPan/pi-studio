import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { shown, SKILL } from "../server/commands.ts";
import { MAX_CHIPS } from "../server/routes/board/chips.ts";

/**
 * The command-chip contract, exercised on both sides of the wire.
 *
 * A message carries at most five commands, and a skill is named `skill:name` on the way to the daemon
 * and shown as `name` in the composer. The daemon side is imported whole: its cap and its display name
 * are the values the wire actually reads. The composer side lives in the board's page, so there is no
 * module to import. Instead the block from the chip limit to the chip maker is read out of
 * `public/client/board.js` and run here, with the page's hint and repaint stood in: what is checked is
 * the real limit and the real display function the composer calls, not a copy of them, and a drift to
 * either side — a different cap, or a different prefix rule — fails here rather than in a user's message.
 *
 * What that leaves uncovered is the paint: the chips as they are drawn above the field. Those are
 * checked by eye, and this file says so rather than pretending otherwise. The daemon's refusal of a
 * sixth chip end to end is covered by the routes suite; this file pins the two caps to the same five
 * so that refusal cannot silently move.
 */

const BOARD = new URL("../public/client/board.js", import.meta.url);

type Hint = { text: string; error: boolean };
type Inst = { commands: string[] };
type Core = {
	CMD_CHIP_LIMIT: number;
	shownCommand: (name: unknown) => string;
	addCmdChip: (inst: Inst, name: string) => void;
};

/** The composer's chip block, as the page loads it, with its hint and repaint stood in. */
function loadClient(): { core: Core; hints: Hint[]; paints: string[][] } {
	const source = readFileSync(BOARD, "utf8");
	const start = source.indexOf("const CMD_CHIP_LIMIT =");
	const end = source.indexOf("function typedInCmdPick(");
	assert.ok(start >= 0 && end > start, "the command-chip block is marked off in public/client/board.js");
	const block = source.slice(start, end);
	assert.ok(block.includes("function shownCommand("), "the display function is in the chip block");
	assert.ok(block.includes("function addCmdChip("), "the chip maker is in the chip block");
	const hints: Hint[] = [];
	const paints: string[][] = [];
	const hintLine = (text: string, error = false) => hints.push({ text, error });
	const paintRefs = (inst: Inst) => paints.push([...inst.commands]);
	// One function, so the block keeps its own helpers and hands back the ones the composer calls. The
	// parameters are the seam: each is a global the page owns, stood in here.
	const core = new Function("hintLine", "paintRefs", `${block}\nreturn { CMD_CHIP_LIMIT, shownCommand, addCmdChip };`)(
		hintLine,
		paintRefs,
	) as Core;
	return { core, hints, paints };
}

// ------------------------------------------------------------------ the cap

test("the five-chip cap is exactly five on both sides of the wire", () => {
	const { core } = loadClient();
	assert.equal(MAX_CHIPS, 5, "the daemon lets five commands ride one message");
	assert.equal(core.CMD_CHIP_LIMIT, 5, "the composer lets five commands ride one message");
	assert.equal(core.CMD_CHIP_LIMIT, MAX_CHIPS, "the composer and the daemon caps drifted apart");
});

test("the composer lets five chips ride and refuses the sixth out loud", () => {
	const { core, hints, paints } = loadClient();
	const inst: Inst = { commands: [] };
	for (const name of ["one", "two", "three", "four", "five"]) core.addCmdChip(inst, name);
	assert.deepEqual(inst.commands, ["one", "two", "three", "four", "five"], "five chips did not ride");
	assert.deepEqual(hints, [], "a fifth chip was refused");
	assert.equal(paints.length, 5, "each taken chip was painted");

	core.addCmdChip(inst, "six");
	assert.deepEqual(inst.commands, ["one", "two", "three", "four", "five"], "a sixth chip was taken");
	assert.deepEqual(hints, [{ text: "only 5 commands ride one message", error: true }], "the sixth was not refused out loud");
	assert.equal(paints.length, 5, "a refused chip was painted");
});

test("the same chip twice is one chip and does not spend a slot", () => {
	const { core, hints } = loadClient();
	const inst: Inst = { commands: [] };
	core.addCmdChip(inst, "skill:probe");
	core.addCmdChip(inst, "skill:probe");
	assert.deepEqual(inst.commands, ["skill:probe"], "the same chip was taken twice");
	assert.deepEqual(hints, [], "a duplicate was refused as a sixth chip");
});

// ------------------------------------------------------- the display name

/** A name as the wire carries it, and the name the human reads: only a leading skill prefix comes off. */
const NAMES: [string, string][] = [
	["skill:probe", "probe"],
	["probe", "probe"],
	["skill:probe-extra_1.2", "probe-extra_1.2"],
	["skill:skill:probe", "skill:probe"],
	["skill:", ""],
	["", ""],
	["xskill:probe", "xskill:probe"],
	["Skill:probe", "Skill:probe"],
	["skill:Probe", "Probe"],
	["ext:cmd", "ext:cmd"],
	[" skill:probe", " skill:probe"],
];

test("skill-prefix display normalization agrees on both sides of the wire", () => {
	assert.equal(SKILL, "skill:", "the prefix pi names a skill with moved");
	const { core } = loadClient();
	for (const [given, expected] of NAMES) {
		assert.equal(shown(given), expected, `the daemon shows ${JSON.stringify(given)} as ${JSON.stringify(expected)}`);
		assert.equal(core.shownCommand(given), expected, `the composer shows ${JSON.stringify(given)} as ${JSON.stringify(expected)}`);
		assert.equal(core.shownCommand(given), shown(given), `the two sides disagree on ${JSON.stringify(given)}`);
	}
});

test("the composer shows a missing name as nothing", () => {
	const { core } = loadClient();
	assert.equal(core.shownCommand(null), "");
	assert.equal(core.shownCommand(undefined), "");
	assert.equal(core.shownCommand(""), "");
});
