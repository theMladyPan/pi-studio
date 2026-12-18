import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

type CameraView = { x: number; y: number; k: number };
type FakeElement = {
	style: {
		transform: string;
		zoom: string;
	};
	classList: {
		add(name: string): void;
		remove(name: string): void;
		contains(name: string): boolean;
	};
	zoomWrites: string[];
};

const { CAMERA_SETTLE_MS, createBoardCamera } = (await import(
	new URL("../public/client/board/camera.js", import.meta.url).href
)) as {
	CAMERA_SETTLE_MS: number;
	createBoardCamera: (options: {
		world: FakeElement;
		settleMs?: number;
		setTimer?: (fn: () => void, ms: number) => number;
		clearTimer?: (handle: number) => void;
	}) => {
		apply(view: CameraView, options?: { gesture?: boolean }): void;
		settle(): void;
		dispose(): void;
		isMoving(): boolean;
	};
};

function makeFakeElement(): FakeElement {
	const classes = new Set<string>();
	const zoomWrites: string[] = [];
	let zoomValue = "";
	const style = {
		transform: "",
		get zoom() {
			return zoomValue;
		},
		set zoom(value: string) {
			zoomValue = String(value);
			zoomWrites.push(zoomValue);
		},
	};
	return {
		style,
		zoomWrites,
		classList: {
			add: (name: string) => {
				classes.add(name);
			},
			remove: (name: string) => {
				classes.delete(name);
			},
			contains: (name: string) => classes.has(name),
		},
	};
}

function makeFakeTimers() {
	let nextId = 1;
	const pending = new Map<number, { fn: () => void; ms: number }>();
	const cleared: number[] = [];
	return {
		pending,
		cleared,
		setTimer: (fn: () => void, ms: number) => {
			const id = nextId++;
			pending.set(id, { fn, ms });
			return id;
		},
		clearTimer: (id: number) => {
			if (pending.delete(id)) cleared.push(id);
		},
		flushAll: () => {
			const entries = [...pending.entries()];
			pending.clear();
			for (const [, entry] of entries) entry.fn();
		},
	};
}

test("discrete view updates write 2D transform immediately without moving or CSS zoom", () => {
	const world = makeFakeElement();
	const timers = makeFakeTimers();
	const ctrl = createBoardCamera({ world, ...timers });

	ctrl.apply({ x: 120, y: -40, k: 1.5 });
	assert.equal(world.style.transform, "translate(120px, -40px) scale(1.5)");
	assert.equal(world.classList.contains("moving"), false);
	assert.equal(ctrl.isMoving(), false);
	assert.deepEqual(world.zoomWrites, []);
	assert.equal(timers.pending.size, 0);

	ctrl.apply({ x: 12, y: 24, k: 1 });
	assert.equal(world.style.transform, "translate(12px, 24px)");
	assert.deepEqual(world.zoomWrites, []);
});

test("wheel zoom uses GPU translate3d + moving during gesture and settles to 2D transform", () => {
	const world = makeFakeElement();
	const timers = makeFakeTimers();
	const ctrl = createBoardCamera({ world, settleMs: 140, ...timers });

	ctrl.apply({ x: -50, y: -25, k: 1.25 }, { gesture: true });
	assert.equal(world.classList.contains("moving"), true);
	assert.equal(ctrl.isMoving(), true);
	assert.equal(world.style.transform, "translate3d(-50px, -25px, 0) scale(1.25)");
	assert.deepEqual(world.zoomWrites, []);
	assert.equal(timers.pending.size, 1);
	assert.equal([...timers.pending.values()][0]?.ms, 140);

	// Subsequent wheel tick debounces the settle timer.
	ctrl.apply({ x: -100, y: -50, k: 2 }, { gesture: true });
	assert.equal(timers.cleared.length, 1);
	assert.equal(timers.pending.size, 1);
	assert.equal(world.style.transform, "translate3d(-100px, -50px, 0) scale(2)");
	assert.deepEqual(world.zoomWrites, []);

	// Settling drops `.moving` and switches to 2D transform so browsers re-rasterize cleanly.
	timers.flushAll();
	assert.equal(world.classList.contains("moving"), false);
	assert.equal(ctrl.isMoving(), false);
	assert.equal(world.style.transform, "translate(-100px, -50px) scale(2)");
	assert.deepEqual(world.zoomWrites, []);
});

test("panning at 100% omits scale and explicit settle clears moving immediately", () => {
	const world = makeFakeElement();
	const timers = makeFakeTimers();
	const ctrl = createBoardCamera({ world, ...timers });

	ctrl.apply({ x: 30, y: 15, k: 1 }, { gesture: true });
	assert.equal(world.classList.contains("moving"), true);
	assert.equal(world.style.transform, "translate3d(30px, 15px, 0)");

	ctrl.settle();
	assert.equal(world.classList.contains("moving"), false);
	assert.equal(world.style.transform, "translate(30px, 15px)");
	assert.equal(timers.pending.size, 0);
	assert.deepEqual(world.zoomWrites, []);

	// Redundant settle is a no-op.
	world.style.transform = "untouched";
	ctrl.settle();
	assert.equal(world.style.transform, "untouched");
});

test("discrete jump cancels an in-flight gesture settle timer and settles immediately", () => {
	const world = makeFakeElement();
	const timers = makeFakeTimers();
	const ctrl = createBoardCamera({ world, ...timers });

	ctrl.apply({ x: -20, y: -10, k: 0.5 }, { gesture: true });
	assert.equal(timers.pending.size, 1);
	assert.equal(world.style.transform, "translate3d(-20px, -10px, 0) scale(0.5)");

	ctrl.apply({ x: 0, y: 0, k: 1 });
	assert.equal(timers.pending.size, 0);
	assert.equal(timers.cleared.length, 1);
	assert.equal(world.classList.contains("moving"), false);
	assert.equal(world.style.transform, "translate(0px, 0px)");
	assert.deepEqual(world.zoomWrites, []);
});

test("board markup and stylesheet toggle will-change: transform on #world.moving only", () => {
	const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
	const css = readFileSync(new URL("../public/client/styles/board.css", import.meta.url), "utf8");

	assert.match(html, /<div id="viewport">\s*<div id="world"><\/div>/);
	assert.doesNotMatch(html, /id="camera"/);
	assert.match(css, /#world\s*\{[^}]*transform-origin:\s*0 0;/);
	assert.doesNotMatch(css, /#world\s*\{[^}]*will-change:\s*transform/);
	assert.match(css, /#world\.moving\s*\{\s*will-change:\s*transform;\s*\}/);
	assert.ok(CAMERA_SETTLE_MS >= 100 && CAMERA_SETTLE_MS <= 300);
});
