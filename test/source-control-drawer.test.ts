import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
// @ts-expect-error The served JavaScript module has no Node type declarations.
import { sourcePicks, sourceRows } from "../public/client/source-control-model.js";

type SourceRow = { depth: number; file?: { path: string }; folder?: { path: string } };
const files = [{ path: "b/run.parquet", kind: "M" }, { path: "a/run.parquet", kind: "R", oldPath: "a/old.parquet" }, { path: "root.txt", kind: "U" }, { path: "a/nested/end.txt", kind: "D" }];

test("flat preserves incoming order and tree groups exact repository paths without reading other files", () => {
	const flat: SourceRow[] = sourceRows(files, "flat", new Set(["a"]));
	assert.deepEqual(flat.map((row) => row.file), files);
	const describe = (rows: SourceRow[]) => rows.map(({ file, folder, depth }) => [file?.path ?? folder?.path, depth]);
	assert.deepEqual(describe(sourceRows(files, "tree", new Set())), [
		["a", 0], ["a/nested", 1], ["a/nested/end.txt", 2], ["a/run.parquet", 1], ["b", 0], ["b/run.parquet", 1], ["root.txt", 0],
	]);
	assert.deepEqual(describe(sourceRows(files, "tree", new Set(["a"]))), [["a", 0], ["b", 0], ["b/run.parquet", 1], ["root.txt", 0]]);
});

test("the two selected action lists stay separate while discard deduplicates by path", () => {
	const picked = sourcePicks({ staged: { paths: new Set(["a/run.parquet", "only-staged"]) }, changes: { paths: new Set(["a/run.parquet", "b/run.parquet"]) } });
	assert.deepEqual(picked, { staged: ["a/run.parquet", "only-staged"], changes: ["a/run.parquet", "b/run.parquet"], paths: ["a/run.parquet", "only-staged", "b/run.parquet"], count: 4 });
});

test("the board serves separate view, selection, all, and logs controls", () => {
	const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
	for (const id of ["scFlat", "scTree", "scSelectAll", "scClear", "scStageSelected", "scUnstageSelected", "scDiscardSelected", "scStageAll", "scUnstageAll", "scDiscardAll", "scLogs"]) {
		assert.ok(html.includes(`id="${id}"`), id);
	}
});
