/**
 * The renderer token adapter: how a canvas, SVG or terminal default reads a scoped CSS role.
 *
 * Diagrams, charts, the minimap and the terminal take their paint and their type through
 * JavaScript options, where a stylesheet cannot reach. Each of them needs a concrete colour or
 * font stack — a `var()` or a `color-mix()` the browser resolves for CSS is just a string a
 * canvas refuses. So a renderer names a role, and asks here: the browser's own computed value
 * on the element the drawing lives in, first from the shared `--studio-*` token, then from the
 * page's own variable, and failing both, the literal the renderer always drew with.
 *
 * Reading from the element matters: a value scoped to a card answers for that card, which is
 * how a surface-local compatibility alias reaches a renderer even though the card's own CSS
 * does not paint it. The fallbacks are the legacy literals, so a page that defines neither
 * token draws exactly as it drew before. Runtime geometry (`--zoom`, `--term`, sizes the
 * drawing is painted at) is never a role and is not named here.
 */

/** An expression a canvas never accepts: indirection or a computed colour the browser keeps. */
const UNRESOLVED = /(^|[\s,(])(?:var|env)\s*\(|^color(?:-mix)?\s*\(/i;

/** One value, concrete enough to hand to a library: written down, and not an expression. */
function isConcrete(value) {
  return typeof value === "string" && value.trim() !== "" && !UNRESOLVED.test(value.trim());
}

/**
 * The first concrete value among `names`, read off `element`, or `fallback` when none answers.
 *
 * `names` carries the role's chain in the order the board defines it: the shared token first,
 * then the page's own variable where the page still owns one. A null element reads the document
 * root, which is where a renderer that paints for the whole page — the chart defaults, the
 * diagram theme — takes its values from. No engine, no element, no defined name: the legacy
 * literal stands, so the drawing is never left uncoloured by a stylesheet it cannot see.
 */
export function resolveConcrete(element, names, fallback) {
  let el = element ?? null;
  if (!el) el = typeof document !== "undefined" ? (document.documentElement ?? null) : null;
  if (!el || typeof getComputedStyle !== "function") return fallback;
  let style;
  try {
    style = getComputedStyle(el);
  } catch {
    return fallback;
  }
  if (!style || typeof style.getPropertyValue !== "function") return fallback;
  for (const name of names) {
    let value = "";
    try {
      value = style.getPropertyValue(name)?.trim() ?? "";
    } catch {
      continue;
    }
    if (isConcrete(value)) return value;
  }
  return fallback;
}

/** The three numbers behind a hex or an rgb() colour, or null where there are none to read. */
function parts(colour) {
  const text = typeof colour === "string" ? colour.trim() : "";
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(text);
  if (hex) {
    const full = hex[1].length === 3 ? hex[1].split("").map((digit) => digit + digit).join("") : hex[1];
    return [0, 2, 4].map((at) => parseInt(full.slice(at, at + 2), 16));
  }
  const rgb = /^rgba?\(\s*(\d{1,3})[\s,]+(\d{1,3})[\s,]+(\d{1,3})/.exec(text);
  if (rgb) return rgb.slice(1, 4).map(Number);
  return null;
}

/**
 * The same colour, thinned to `alpha`: what a fill under a stroke and the minimap's window
 * tint are made of. A colour no parser reads answers `fallback` rather than a broken string —
 * the caller keeps the tint it always drew.
 */
export function rgbaOf(colour, alpha, fallback) {
  const rgb = parts(colour);
  if (!rgb || rgb.some((channel) => !Number.isFinite(channel))) return fallback;
  return `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${alpha})`;
}
