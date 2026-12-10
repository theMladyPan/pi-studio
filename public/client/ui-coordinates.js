// DOM hit testing uses viewport pixels. CSS positions and layout use unscaled UI pixels.
let scale = 1;
export const setCoordinateScale = value => { scale = value; };
export const uiPx = value => value / scale;
export const uiWidth = () => uiPx(window.innerWidth);
export const uiHeight = () => uiPx(window.innerHeight);
export function uiRect(element) {
  const { left, top, right, bottom, width, height } = element.getBoundingClientRect();
  return { left: uiPx(left), top: uiPx(top), right: uiPx(right), bottom: uiPx(bottom), width: uiPx(width), height: uiPx(height) };
}
