import { tokensFor } from "../styles/resolve-tokens.js";
import { uiRect } from "../ui-coordinates.js";

export const GAP = 18;
export const STEP = 24;
export const NOTE_COLS = 120;
export const THREAD_STEP_Y = 34;
export const THREAD_ROWS = 8;

/** @typedef {{ x: number, y: number, w: number, h: number }} Rect */

/** @type {{ mono: number, prose: number } | null} */
let charWidths = null;

export function resetCharWidths() {
  charWidths = null;
}

export function measureCharWidths() {
  if (charWidths) return charWidths;
  /** @param {string} font @param {string} text */
  const probe = (font, text) => {
    const span = document.createElement("span");
    span.style.cssText = `position:absolute;left:-9999px;top:0;white-space:pre;font:${font}`;
    span.textContent = text;
    document.body.appendChild(span);
    const perChar = uiRect(span).width / text.length;
    span.remove();
    return perChar;
  };
  const prose = "the quick brown fox jumps over a lazy dog, then writes another long line of ordinary prose";
  charWidths = {
    // Measure the same mono role that board CSS uses to lay out cards.
    mono: probe(`13px ${tokensFor(document.body).font(["--mono", "--studio-font-mono"], 'ui-monospace, SFMono-Regular, "SF Mono", Menlo, monospace')}`, "M".repeat(100)),
    prose: probe(getComputedStyle(document.body).font || "13px system-ui, sans-serif", prose),
  };
  return charWidths;
}

/**
 * Default width: gutter, text padding and borders included, so the columns really fit. A note and
 * the question card that answers it share one width, so a thread reads as one column.
 */
export function defaultWidth(_kind = "") {
  const widths = measureCharWidths();
  return Math.round(24 + 2 + widths.prose * NOTE_COLS);
}

/** @param {Rect} a @param {Rect} b */
export const overlaps = (a, b) =>
  a.x < b.x + b.w + GAP && a.x + a.w + GAP > b.x && a.y < b.y + b.h + GAP && a.y + a.h + GAP > b.y;

/**
 * Closest free spot to an anchor, searched outward in rings. The board owns placement, never the agent.
 * @param {Rect[]} occupied
 * @param {number} w
 * @param {number} h
 * @param {{ x: number, y: number } | null | undefined} anchor
 * @returns {Rect}
 */
export function findFreeSpotInOccupied(occupied, w, h, anchor) {
  const ax = anchor ? anchor.x : 60;
  const ay = anchor ? anchor.y : 60;
  let best = null;
  let bestScore = Infinity;
  for (let ring = 0; ring < 60; ring++) {
    for (let dy = -ring; dy <= ring; dy++) {
      for (let dx = -ring; dx <= ring; dx++) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) !== ring) continue;
        const x = Math.round((ax + dx * STEP) / STEP) * STEP;
        const y = Math.round((ay + dy * STEP) / STEP) * STEP;
        if (x < 0 || y < 0) continue;
        const rect = { x, y, w, h };
        if (occupied.some((other) => overlaps(rect, other))) continue;
        const score = Math.hypot(x - ax, y - ay);
        if (score < bestScore) {
          bestScore = score;
          best = rect;
        }
      }
    }
    if (best) return best;
  }
  const right = occupied.reduce((far, spot) => Math.max(far, spot.x + spot.w), -Infinity);
  const top = occupied.reduce((high, spot) => Math.min(high, spot.y), Infinity);
  if (right === -Infinity || top === Infinity) return { x: ax, y: ay, w, h };
  return { x: right + GAP, y: top, w, h };
}

/** @param {HTMLElement[]} cards @param {string} thread */
export const threadMatesOf = (cards, thread) =>
  cards.filter((card) => card.dataset.threadRoot === thread);

/** @param {HTMLElement} card @returns {Rect} */
export const rectOf = (card) => JSON.parse(card.dataset.rect || "{}");

/**
 * One slot in a cascade: the column origin `right` the cascade opens from, the row it lands on,
 * and the card's size.
 * @param {Rect} origin
 * @param {number} right
 * @param {number} position
 * @param {number} width
 * @param {number} height
 * @returns {Rect}
 */
export function cascadeSpot(origin, right, position, width, height) {
  const column = Math.floor((position - 1) / THREAD_ROWS);
  const step = ((position - 1) % THREAD_ROWS) + 1;
  return {
    x: (column ? right + GAP : origin.x) + step * STEP,
    y: origin.y + step * THREAD_STEP_Y,
    w: width,
    h: height,
  };
}

/**
 * Find the next available cascade slot in a thread without colliding against unrelated cards.
 * @param {{ thread: string, width: number, height: number, byId: Map<string, any>, cards: HTMLElement[] }} opts
 * @returns {Rect | null}
 */
export function computeThreadSpot({ thread, width, height, byId, cards }) {
  const anchor = thread ? byId.get(thread) : null;
  const base = anchor && anchor.card.dataset.rect ? rectOf(anchor.card) : null;
  if (!base) return null;
  const mates = threadMatesOf(cards, thread);
  const placed = [base, ...mates.map(rectOf)];
  const mine = new Set([thread, ...mates.map((card) => card.dataset.id)]);
  const right = placed.reduce((far, rect) => Math.max(far, rect.x + rect.w), -Infinity);
  for (let position = 1; position <= cards.length + 1; position++) {
    const rect = cascadeSpot(base, right, position, width, height);
    if (cards.some((card) => !mine.has(card.dataset.id) && overlaps(rect, rectOf(card)))) return null;
    if (!placed.some((other) => other.x === rect.x && other.y === rect.y)) return rect;
  }
  return null;
}

/**
 * Restamp z-order within a single thread stack while keeping global relative ordering intact.
 * @param {{ thread: string, byId: Map<string, any>, cards: HTMLElement[], newestFirst: boolean, z: number }} opts
 * @returns {number}
 */
export function orderThreadStack({ thread, byId, cards, newestFirst, z }) {
  const anchor = byId.get(thread);
  const stack = anchor ? [anchor.card, ...threadMatesOf(cards, thread)] : threadMatesOf(cards, thread);
  if (!newestFirst) stack.reverse();
  let next = stack.reduce((low, card) => Math.min(low, Number(card.style.zIndex) || z), z);
  for (const card of stack) card.style.zIndex = String(next++);
  return Math.max(z, next);
}

/**
 * Compute world coordinates at the center of the viewport under the active pan/zoom state.
 * @param {HTMLElement} viewport
 * @param {{ x: number, y: number, k: number }} view
 */
export function viewportCenterOf(viewport, view) {
  return {
    x: (viewport.clientWidth / 2 - view.x) / view.k,
    y: (viewport.clientHeight / 2 - view.y) / view.k,
  };
}
