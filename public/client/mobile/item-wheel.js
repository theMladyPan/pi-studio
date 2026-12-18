const ROW = "[data-item-wheel]";
const TRIGGER = "button[data-wheel-for]";
const CHOICE = ".mobile-item-wheel-choice";
const HOLD_MS = 420;
export const ITEM_WHEEL_SLOP = 10;
const RADIUS = 92;
const EDGE = 8;

function siblingFor(element, selector, attribute, value) {
	return Array.from(element.parentElement?.children ?? []).find((sibling) =>
		sibling !== element && sibling.matches(selector) && sibling.getAttribute(attribute) === value);
}

function place(layer, choices, x, y, viewport, radius) {
	const bounds = layer.getBoundingClientRect();
	const style = layer.ownerDocument.defaultView.getComputedStyle(layer);
	const zoom = layer.currentCSSZoom || (Number(style.getPropertyValue("--mobile-ui-scale")) || Number(style.getPropertyValue("--board-ui-scale")) || 1) * (Number(style.zoom) || 1);
	const width = (viewport?.width ?? bounds.width) / zoom;
	const height = (viewport?.height ?? bounds.height) / zoom;
	const left = ((viewport?.offsetLeft ?? 0) - bounds.left) / zoom;
	const top = ((viewport?.offsetTop ?? 0) - bounds.top) / zoom;
	const sizes = choices.map((choice) => choice.getBoundingClientRect());
	const halfWidth = Math.max(...sizes.map((size) => size.width)) / (2 * zoom);
	const halfHeight = Math.max(...sizes.map((size) => size.height)) / (2 * zoom);
	const layout = (point, start, extent, half) => {
		const inset = Math.min(extent / 2, half + EDGE);
		const reach = Math.max(0, Math.min(radius, extent / 2 - inset));
		return [Math.max(start + inset + reach, Math.min(point, start + extent - inset - reach)), reach];
	};
	const [cx, rx] = layout((x - bounds.left) / zoom, left, width, halfWidth);
	const [cy, ry] = layout((y - bounds.top) / zoom, top, height, halfHeight);
	layer.style.setProperty("--item-wheel-x", `${cx}px`);
	layer.style.setProperty("--item-wheel-y", `${cy}px`);
	layer.style.setProperty("--item-wheel-width", `${2 * rx}px`);
	layer.style.setProperty("--item-wheel-height", `${2 * ry}px`);
	choices.forEach((choice, index) => {
		const angle = index * 2 * Math.PI / choices.length - (choices.length === 2 ? 0 : Math.PI / 2);
		choice.style.left = `${cx + Math.cos(angle) * rx}px`;
		choice.style.top = `${cy + Math.sin(angle) * ry}px`;
	});
}

export function mountItemWheel({ root, actionsFor, notify, allowHold = () => true, onOpen, doneLabel, radius = RADIUS }) {
	const doc = root.ownerDocument;
	const view = doc.defaultView;
	const listeners = new AbortController();
	const { signal } = listeners;
	const capture = { signal, capture: true };
	let press;
	let menu;
	let suppressClick = false;

	function rowFor(target) {
		const row = target?.closest?.(ROW);
		return row && root.contains(row) ? row : null;
	}

	function clearPress() {
		if (!press) return;
		const { timer, target, id, captured } = press;
		press = undefined;
		clearTimeout(timer);
		if (captured && target.hasPointerCapture(id)) target.releasePointerCapture(id);
	}

	function dismiss() {
		clearPress();
		if (!menu) return;
		const { layer, opener, row, previousFocus } = menu;
		menu = undefined;
		row.classList?.remove?.("is-wheel-source");
		layer.remove();
		if (opener.isConnected) opener.focus?.({ preventScroll: true });
		if (doc.activeElement === opener) return;
		const sibling = opener === row && siblingFor(row, TRIGGER, "data-wheel-for", row.getAttribute("data-item-wheel"));
		(sibling || previousFocus)?.focus?.({ preventScroll: true });
	}

	function failure(error) {
		notify?.(error?.message || "Could not open or run the item action.");
	}

	function refresh() {
		if (!menu?.done) return;
		let count = 0;
		menu.choices.forEach((choice, index) => {
			const pressed = menu.actions[index].pressed?.() === true;
			choice.setAttribute("aria-pressed", String(pressed));
			if (pressed) count++;
		});
		menu.done.textContent = `${doneLabel} · ${count}/${menu.choices.length}`;
	}

	async function choose(index, keepOpen = false) {
		const { actions, row } = menu;
		if (!keepOpen) dismiss();
		if (!root.contains(row)) return;
		try {
			const result = actions[index].run();
			refresh();
			await result;
		} catch (error) {
			failure(error);
		} finally {
			refresh();
		}
	}

	function open(row, opener, x, y) {
		let actions;
		try {
			actions = actionsFor(row);
		} catch (error) {
			failure(error);
			return false;
		}
		if (!actions.length || !root.contains(row)) return false;
		const layer = doc.createElement("div");
		layer.className = "mobile-item-wheel";
		layer.setAttribute("role", "group");
		layer.setAttribute("aria-label", doneLabel ? "Card stickers" : "Item actions");
		const choices = actions.map(({ label, glyph }) => {
			const choice = doc.createElement("button");
			choice.type = "button";
			choice.className = CHOICE.slice(1);
			choice.textContent = label;
			if (glyph) choice.insertAdjacentHTML("afterbegin", glyph);
			return choice;
		});
		const host = row.closest("dialog") ?? doc.body;
		const done = doneLabel ? doc.createElement("button") : null;
		menu = { layer, row, opener, previousFocus: doc.activeElement, host, actions, choices, done, armed: -1 };
		row.classList?.add?.("is-wheel-source");
		layer.append(...choices);
		if (done) {
			done.type = "button";
			done.className = "mobile-item-wheel-done";
			layer.classList.add("mobile-item-wheel-multiple");
			layer.append(done);
			refresh();
		}
		host.append(layer);
		place(layer, choices, x, y, view.visualViewport, radius);
		onOpen?.(row);
		layer.addEventListener("click", (event) => {
			if (menu?.layer !== layer || press) return;
			const index = choices.indexOf(event.target?.closest?.(CHOICE));
			if (index >= 0) void choose(index, Boolean(done));
			else dismiss();
		});
		return true;
	}

	function point(event) {
		const { clientX: x, clientY: y } = event;
		const moved = Math.hypot(x - press.x, y - press.y) > ITEM_WHEEL_SLOP;
		press.moved ||= moved;
		const hit = moved && doc.elementFromPoint(x, y)?.closest(CHOICE);
		const index = menu.choices.indexOf(hit);
		if (index === menu.armed) return;
		menu.choices[menu.armed]?.classList.remove("is-target");
		menu.armed = index;
		menu.choices[index]?.classList.add("is-target");
	}

	root.addEventListener("pointerdown", (event) => {
		if (!event.isPrimary || event.button !== 0 || menu || press || event.target?.closest?.(TRIGGER)) return;
		const row = rowFor(event.target);
		if (!row || !allowHold(event, row)) return;
		const pending = press = { row, target: event.target, id: event.pointerId, x: event.clientX, y: event.clientY, moved: false };
		pending.timer = setTimeout(() => {
			if (!root.contains(row) || !open(row, row, pending.x, pending.y)) {
				clearPress();
				return;
			}
			suppressClick = true;
			// Use the original target so touch's implicit capture does not transfer to a different node.
			if (pending.target.setPointerCapture) {
				pending.target.setPointerCapture(pending.id);
				pending.captured = true;
			}
		}, HOLD_MS);
	}, { signal });

	doc.addEventListener("pointerdown", (event) => {
		if (event.isPrimary) suppressClick = false;
		else if (press) dismiss();
	}, capture);
	doc.addEventListener("pointermove", (event) => {
		if (press?.id !== event.pointerId) return;
		if (menu) point(event);
		else if (Math.hypot(event.clientX - press.x, event.clientY - press.y) > ITEM_WHEEL_SLOP) clearPress();
	}, capture);
	doc.addEventListener("pointerup", (event) => {
		if (press?.id !== event.pointerId) return;
		if (menu) point(event);
		const { moved } = press;
		clearPress();
		if (!menu) return;
		if (menu.armed >= 0) void choose(menu.armed);
		else if (moved) dismiss();
		else menu.choices[0].focus({ preventScroll: true });
	}, capture);
	for (const name of ["pointercancel", "lostpointercapture"]) {
		doc.addEventListener(name, (event) => { if (press?.id === event.pointerId) dismiss(); }, capture);
	}
	// Touch events keep their initial target. Block native panning within the root only after a hold.
	root.addEventListener("touchmove", (event) => {
		if (press && menu && event.cancelable) event.preventDefault();
	}, { ...capture, passive: false });
	// The compatibility mousedown after a touch hold would otherwise steal focus from the wheel.
	doc.addEventListener("mousedown", (event) => { if (suppressClick) event.preventDefault(); }, capture);
	doc.addEventListener("click", (event) => {
		if (!suppressClick || (event.detail === 0 && !(event.pointerId >= 0))) return;
		suppressClick = false;
		event.preventDefault();
		event.stopImmediatePropagation();
	}, capture);
	root.addEventListener("click", (event) => {
		const button = event.target?.closest?.(TRIGGER);
		if (!button || button.disabled || !root.contains(button)) return;
		const row = siblingFor(button, ROW, "data-item-wheel", button.getAttribute("data-wheel-for"));
		if (!row || !root.contains(row)) return;
		event.preventDefault();
		event.stopPropagation();
		dismiss();
		const { left, top, width, height } = button.getBoundingClientRect();
		if (open(row, button, left + width / 2, top + height / 2)) menu.choices[0].focus({ preventScroll: true });
	}, capture);
	root.addEventListener("contextmenu", (event) => {
		const row = rowFor(event.target);
		if (row && allowHold(event, row)) event.preventDefault();
	}, capture);
	doc.addEventListener("keydown", (event) => {
		if (event.key === "Escape") {
			if (menu) {
				event.preventDefault();
				event.stopPropagation();
			}
			dismiss();
		} else if (menu && event.key === "Tab") {
			const choices = menu.done ? [...menu.choices, menu.done] : menu.choices;
			const index = choices.indexOf(doc.activeElement);
			const next = index === -1 ? (event.shiftKey ? choices.length - 1 : 0)
				: (index + (event.shiftKey ? -1 : 1) + choices.length) % choices.length;
			event.preventDefault();
			choices[next].focus({ preventScroll: true });
		}
	}, capture);
	doc.addEventListener("close", (event) => {
		if (menu?.host === event.target || press?.row.closest("dialog") === event.target) dismiss();
	}, capture);
	doc.addEventListener("visibilitychange", () => { if (doc.hidden) dismiss(); }, { signal });
	view.addEventListener("blur", dismiss, { signal });
	view.addEventListener("resize", dismiss, { signal });
	view.addEventListener("mobile-ui-scale-change", dismiss, { signal });
	view.addEventListener("desktop-ui-scale-change", dismiss, { signal });
	view.visualViewport?.addEventListener("resize", dismiss, { signal });

	return {
		dismiss,
		dismissFor(row) {
			if (menu?.row === row || press?.row === row) dismiss();
		},
		refresh,
		openFor(row, opener = row) {
			if (!root.contains(row)) return;
			dismiss();
			const { left, top, width, height } = opener.getBoundingClientRect();
			if (open(row, opener, left + width / 2, top + height / 2)) menu.choices[0].focus({ preventScroll: true });
		},
		destroy() {
			dismiss();
			listeners.abort();
		},
	};
}
