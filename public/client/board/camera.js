/**
 * Hybrid viewport camera for the Classic board.
 *
 * Panning and active wheel zoom animate `#camera` with a GPU-composited `transform`,
 * keeping gesture frames free of layout reflows. Once motion settles (or on discrete
 * jumps such as fit, reset, and center), the scale commits to CSS `zoom` on `#world`
 * and `will-change: transform` is cleared so text, borders, and form controls rasterize
 * at native screen resolution.
 */

export const CAMERA_SETTLE_MS = 150;
const SCALE_EPSILON = 1e-6;

/**
 * @typedef {{ x: number, y: number, k: number }} CameraView
 * @typedef {{
 *   camera: HTMLElement,
 *   world: HTMLElement,
 *   zoomSupported?: boolean,
 *   settleMs?: number,
 *   setTimer?: (fn: () => void, ms: number) => any,
 *   clearTimer?: (handle: any) => void,
 * }} BoardCameraOptions
 */

/** @returns {boolean} */
export function supportsCssZoom() {
  return typeof CSS !== "undefined" && typeof CSS.supports === "function" && CSS.supports("zoom", "2");
}

/**
 * @param {BoardCameraOptions} options
 */
export function createBoardCamera({
  camera,
  world,
  zoomSupported = supportsCssZoom(),
  settleMs = CAMERA_SETTLE_MS,
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = (handle) => clearTimeout(handle),
}) {
  let settledK = 1;
  let moving = false;
  /** @type {any} */
  let settleTimer = null;
  /** @type {CameraView} */
  let lastView = { x: 0, y: 0, k: 1 };

  const targetZoom = (/** @type {number} */ k) => (zoomSupported ? Math.max(1, k) : 1);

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
    camera.classList.remove("moving");
    if (zoomSupported) {
      const nextK = targetZoom(view.k);
      const nextZoom = String(nextK);
      // Keep layout zoom at 100% or higher so zooming out (e.g. 50%) stays GPU-scaled from a
      // full-resolution layout without reflowing or lowering the backing scale, while zooms above
      // 100% still commit to native layout zoom for sharp text and controls.
      if (settledK !== nextK || world.style.zoom !== nextZoom) {
        settledK = nextK;
        world.style.zoom = nextZoom;
      }
    }
    const scale = zoomSupported ? view.k / settledK : view.k;
    camera.style.transform =
      Math.abs(scale - 1) < SCALE_EPSILON
        ? `translate(${view.x}px, ${view.y}px)`
        : `translate(${view.x}px, ${view.y}px) scale(${scale})`;
  };

  const settle = () => {
    cancelSettle();
    const nextK = targetZoom(lastView.k);
    if (!moving && (!zoomSupported || (settledK === nextK && world.style.zoom === String(nextK)))) {
      return;
    }
    commit(lastView);
  };

  /**
   * Apply the current view state.
   * Pass `{ gesture: true }` during continuous pan or wheel zoom to stay on the GPU compositor;
   * omit it (or pass `{ gesture: false }`) for discrete jumps that should rasterize immediately.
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
    camera.classList.add("moving");
    const scale = zoomSupported ? view.k / settledK : view.k;
    camera.style.transform =
      Math.abs(scale - 1) < SCALE_EPSILON
        ? `translate3d(${view.x}px, ${view.y}px, 0)`
        : `translate3d(${view.x}px, ${view.y}px, 0) scale(${scale})`;
    settleTimer = setTimer(() => {
      settleTimer = null;
      settle();
    }, settleMs);
  };

  return {
    apply,
    settle,
    dispose: cancelSettle,
    /** @returns {number} */
    settledZoom: () => settledK,
    /** @returns {boolean} */
    isMoving: () => moving,
  };
}
