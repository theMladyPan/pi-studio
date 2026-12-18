/**
 * Pure-transform viewport camera for the Classic board.
 *
 * Keeps `#world` at 100% layout permanently so text never re-wraps and card contents
 * never shift. During active pan or wheel zoom gestures, `.moving` enables
 * `will-change: transform` with `translate3d(...)` for GPU compositing; once motion
 * settles (or on discrete jumps like fit, reset, and center), `.moving` is cleared
 * and the transform drops to 2D `translate(...) [scale(...)]` so browsers unlock
 * their raster scale and re-rasterize cards cleanly at the settled zoom level.
 */

export const CAMERA_SETTLE_MS = 150;
const SCALE_EPSILON = 1e-6;

/**
 * @typedef {{ x: number, y: number, k: number }} CameraView
 * @typedef {{
 *   world: HTMLElement,
 *   settleMs?: number,
 *   setTimer?: (fn: () => void, ms: number) => any,
 *   clearTimer?: (handle: any) => void,
 * }} BoardCameraOptions
 */

/**
 * @param {CameraView} view
 * @param {boolean} gpu
 * @returns {string}
 */
function formatTransform(view, gpu) {
  const translate = gpu
    ? `translate3d(${view.x}px, ${view.y}px, 0)`
    : `translate(${view.x}px, ${view.y}px)`;
  return Math.abs(view.k - 1) < SCALE_EPSILON ? translate : `${translate} scale(${view.k})`;
}

/**
 * @param {BoardCameraOptions} options
 */
export function createBoardCamera({
  world,
  settleMs = CAMERA_SETTLE_MS,
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = (handle) => clearTimeout(handle),
}) {
  let moving = false;
  /** @type {any} */
  let settleTimer = null;
  /** @type {CameraView} */
  let lastView = { x: 0, y: 0, k: 1 };

  const cancelSettle = () => {
    if (settleTimer !== null) {
      clearTimer(settleTimer);
      settleTimer = null;
    }
  };

  /** @param {CameraView} view */
  const commit = (view) => {
    cancelSettle();
    moving = false;
    world.classList.remove("moving");
    world.style.transform = formatTransform(view, false);
  };

  const settle = () => {
    cancelSettle();
    if (!moving) return;
    commit(lastView);
  };

  /**
   * Apply the current view state.
   * Pass `{ gesture: true }` during continuous pan or wheel zoom to stay on the GPU compositor;
   * omit it (or pass `{ gesture: false }`) for discrete jumps that should re-rasterize immediately.
   *
   * @param {CameraView} view
   * @param {{ gesture?: boolean }} [options]
   */
  const apply = (view, { gesture = false } = {}) => {
    lastView = { x: view.x, y: view.y, k: view.k };
    if (!gesture) {
      commit(lastView);
      return;
    }
    cancelSettle();
    moving = true;
    world.classList.add("moving");
    world.style.transform = formatTransform(lastView, true);
    settleTimer = setTimer(() => {
      settleTimer = null;
      settle();
    }, settleMs);
  };

  return {
    apply,
    settle,
    dispose: cancelSettle,
    /** @returns {boolean} */
    isMoving: () => moving,
  };
}
