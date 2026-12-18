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
		camera: FakeElement;
		world: FakeElement;
		zoomSupported?: boolean;
		settleMs?: number;
		setTimer?: (fn: () => void, ms: number) => number;
		clearTimer?: (handle: number) => void;
	}) => {
		apply(view: CameraView, options?: { gesture?: boolean }): void;
		settle(): void;
		dispose(): void;
		settledZoom(): number;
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

test("discrete view updates commit CSS zoom immediately without leaving moving set", () => {
	const camera = makeFakeElement();
	const world = makeFakeElement();
	const timers = makeFakeTimers();
	const ctrl = createBoardCamera({ camera, world, zoomSupported: true, ...timers });

	ctrl.apply({ x: 120, y: -40, k: 1.5 });

	assert.equal(world.style.zoom, "1.5");
	assert.equal(camera.style.transform, "translate(120px, -40px)");
	assert.equal(camera.classList.contains("moving"), false);
	assert.equal(ctrl.settledZoom(), 1.5);
	assert.equal(ctrl.isMoving(), false);
	assert.equal(timers.pending.size, 0);
});

test("wheel zoom stays GPU-composited during gesture and commits sharp CSS zoom after settle", () => {
	const camera = makeFakeElement();
	const world = makeFakeElement();
	const timers = makeFakeTimers();
	const ctrl = createBoardCamera({ camera, world, zoomSupported: true, settleMs: 140, ...timers });

	ctrl.apply({ x: 0, y: 0, k: 1 });
	world.zoomWrites.length = 0;

	ctrl.apply({ x: -50, y: -25, k: 1.25 }, { gesture: true });
	assert.equal(camera.classList.contains("moving"), true);
	assert.equal(camera.style.transform, "translate3d(-50px, -25px, 0) scale(1.25)");
	assert.deepEqual(world.zoomWrites, []);
	assert.equal(ctrl.settledZoom(), 1);
	assert.equal(timers.pending.size, 1);
	assert.equal([...timers.pending.values()][0]?.ms, 140);

	// Subsequent wheel tick debounces the settle timer and scales relative to settledK.
	ctrl.apply({ x: -100, y: -50, k: 2 }, { gesture: true });
	assert.equal(timers.cleared.length, 1);
	assert.equal(timers.pending.size, 1);
	assert.equal(camera.style.transform, "translate3d(-100px, -50px, 0) scale(2)");
	assert.deepEqual(world.zoomWrites, []);

	// Settling commits layout zoom once and clears GPU layer pinning.
	timers.flushAll();
	assert.equal(world.style.zoom, "2");
	assert.deepEqual(world.zoomWrites, ["2"]);
	assert.equal(camera.style.transform, "translate(-100px, -50px)");
	assert.equal(camera.classList.contains("moving"), false);
	assert.equal(ctrl.settledZoom(), 2);
	assert.equal(ctrl.isMoving(), false);

	// A second wheel gesture scales relative to the new settledK = 2.
	ctrl.apply({ x: -80, y: -40, k: 1.5 }, { gesture: true });
	assert.equal(camera.style.transform, "translate3d(-80px, -40px, 0) scale(0.75)");
	assert.equal(world.style.zoom, "2");
});

test("zooming out below 100% never drops world.style.zoom below 1", () => {
	const camera = makeFakeElement();
	const world = makeFakeElement();
	const timers = makeFakeTimers();
	const ctrl = createBoardCamera({ camera, world, zoomSupported: true, ...timers });

	ctrl.apply({ x: 0, y: 0, k: 1 });
	world.zoomWrites.length = 0;

	// Wheel zoom out to 50%: GPU transform scales down, settle keeps layout zoom at 1 with zero reflow.
	ctrl.apply({ x: 40, y: 20, k: 0.5 }, { gesture: true });
	assert.equal(camera.classList.contains("moving"), true);
	assert.equal(camera.style.transform, "translate3d(40px, 20px, 0) scale(0.5)");
	assert.deepEqual(world.zoomWrites, []);

	timers.flushAll();
	assert.equal(world.style.zoom, "1");
	assert.deepEqual(world.zoomWrites, []);
	assert.equal(ctrl.settledZoom(), 1);
	assert.equal(camera.classList.contains("moving"), false);
	assert.equal(camera.style.transform, "translate(40px, 20px) scale(0.5)");

	// Discrete fitAll at 50% from 200% resets layout zoom to 1, never to 0.5.
	ctrl.apply({ x: 0, y: 0, k: 2 });
	assert.equal(world.style.zoom, "2");
	world.zoomWrites.length = 0;

	ctrl.apply({ x: 10, y: 5, k: 0.5 });
	assert.equal(world.style.zoom, "1");
	assert.deepEqual(world.zoomWrites, ["1"]);
	assert.equal(ctrl.settledZoom(), 1);
	assert.equal(camera.style.transform, "translate(10px, 5px) scale(0.5)");
	assert.equal(camera.classList.contains("moving"), false);
});

test("pure pan gesture uses GPU translate3d and never touches world.style.zoom on settle", () => {
	const camera = makeFakeElement();
	const world = makeFakeElement();
	const timers = makeFakeTimers();
	const ctrl = createBoardCamera({ camera, world, zoomSupported: true, ...timers });

	ctrl.apply({ x: 0, y: 0, k: 1.25 });
	world.zoomWrites.length = 0;

	ctrl.apply({ x: 30, y: 15, k: 1.25 }, { gesture: true });
	assert.equal(camera.classList.contains("moving"), true);
	assert.equal(camera.style.transform, "translate3d(30px, 15px, 0)");
	assert.deepEqual(world.zoomWrites, []);

	ctrl.settle();
	assert.equal(camera.classList.contains("moving"), false);
	assert.equal(camera.style.transform, "translate(30px, 15px)");
	assert.deepEqual(world.zoomWrites, []);
	assert.equal(timers.pending.size, 0);
});

test("discrete jump cancels an in-flight gesture settle timer and commits immediately", () => {
	const camera = makeFakeElement();
	const world = makeFakeElement();
	const timers = makeFakeTimers();
	const ctrl = createBoardCamera({ camera, world, zoomSupported: true, ...timers });

	ctrl.apply({ x: -20, y: -10, k: 1.8 }, { gesture: true });
	assert.equal(timers.pending.size, 1);

	ctrl.apply({ x: 0, y: 0, k: 1 });
	assert.equal(timers.pending.size, 0);
	assert.equal(timers.cleared.length, 1);
	assert.equal(camera.classList.contains("moving"), false);
	assert.equal(world.style.zoom, "1");
	assert.equal(camera.style.transform, "translate(0px, 0px)");
});

test("fallback without CSS zoom toggles moving and settles to 2D transform", () => {
	const camera = makeFakeElement();
	const world = makeFakeElement();
	const timers = makeFakeTimers();
	const ctrl = createBoardCamera({ camera, world, zoomSupported: false, ...timers });

	ctrl.apply({ x: 12, y: 24, k: 1.5 }, { gesture: true });
	assert.equal(camera.classList.contains("moving"), true);
	assert.equal(camera.style.transform, "translate3d(12px, 24px, 0) scale(1.5)");
	assert.deepEqual(world.zoomWrites, []);

	timers.flushAll();
	assert.equal(camera.classList.contains("moving"), false);
	assert.equal(camera.style.transform, "translate(12px, 24px) scale(1.5)");
	assert.deepEqual(world.zoomWrites, []);

	ctrl.apply({ x: 12, y: 24, k: 1 });
	assert.equal(camera.style.transform, "translate(12px, 24px)");
});

test("board markup and stylesheet split #camera transform from settled #world zoom", () => {
	const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
	const css = readFileSync(new URL("../public/client/styles/board.css", import.meta.url), "utf8");

	assert.match(html, /<div id="viewport">\s*<div id="camera">\s*<div id="world"><\/div>\s*<\/div>/);
	assert.match(css, /#camera\s*\{[^}]*transform-origin:\s*0 0;/);
	assert.match(css, /#camera\.moving\s*\{\s*will-change:\s*transform;\s*\}/);
	assert.doesNotMatch(css, /#world\s*\{[^}]*will-change:\s*transform/);
	assert.ok(CAMERA_SETTLE_MS >= 100 && CAMERA_SETTLE_MS <= 300);
});
