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
 *
 * Two disciplines keep this from moving a drawing by accident. First, a scope (`tokensFor`)
 * reads `getComputedStyle` at most once, lazily on its first use, and every role in that
 * invocation is read from that one style: chart plugins and the minimap used to pay a style
 * recalculation per colour per draw. A scope is only read while its element is attached to
 * the document — a detached element inherits nothing from the page, so reading it would answer
 * the fallback anyway while pretending to be scoped; callers snapshot from the attached holder
 * and hand the scope to the drawing (see `drawChart`). Second, paint, type and size are
 * separate questions: `paint` only answers a colour in a format the canvas, Chart.js and
 * Mermaid are known to accept (hex, or `rgb()`/`rgba()`), `font` only answers a font stack,
 * and `length` only answers a CSS length. A value in one shape is never handed to a library
 * expecting another, and a named colour, a bare word or a malformed expression falls through
 * to the next name in the chain or to the legacy literal instead of reaching the library.
 *
 * Where the approved value differs from the board's legacy one (muted text, the mono stacks),
 * the caller's chain puts the board's variable first, so the legacy value stands whether or
 * not the shared sheet or the board's compatibility aliases (worker 2 pins the studio token
 * to the legacy value on this surface) have landed. The separate convergence patch, not this
 * adapter, adopts the approved defaults everywhere.
 */

/** A hex colour: the only paint shape besides `rgb()` the tokens and the legacy literals use. */
const HEX_PAINT = /^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
const CHANNEL = /^(\d+(?:\.\d+)?)(%)?$/;
const ALPHA = /^(\d+(?:\.\d+)?|\.\d+)(%)?$/;

/** One `rgb()` channel as a 0–255 number, or null where the shape is not a channel. */
function channel(text) {
  const match = CHANNEL.exec(text);
  if (!match) return null;
  const value = Number(match[1]);
  if (match[2]) return value <= 100 ? Math.round((value * 255) / 100) : null;
  return value <= 255 ? Math.round(value) : null;
}

/** An alpha as a 0–1 number, or null where the shape is not an alpha. */
function alphaValue(text) {
  const match = ALPHA.exec(text);
  if (!match) return null;
  const value = Number(match[1]);
  if (match[2]) return value <= 100 ? value / 100 : null;
  return value <= 1 ? value : null;
}

/**
 * The three numbers behind a hex or an `rgb()`/`rgba()` colour, or null where there are none
 * to read. Both the comma and the space/slash spellings answer, each on its own terms: mixed
 * separators, a missing close, trailing junk and out-of-range channels are not colours, and
 * neither is a name. The alpha of a four- or eight-digit hex is ignored, as it is in `rgba()`.
 */
function parts(colour) {
  const text = typeof colour === "string" ? colour.trim() : "";
  const hex = /^#([0-9a-f]+)$/i.exec(text);
  if (hex && [3, 4, 6, 8].includes(hex[1].length)) {
    const full = hex[1].length <= 4 ? hex[1].split("").map((digit) => digit + digit).join("") : hex[1];
    return [0, 2, 4].map((at) => parseInt(full.slice(at, at + 2), 16));
  }
  const rgb = /^rgba?\(\s*([\s\S]*?)\s*\)$/i.exec(text);
  if (!rgb) return null;
  const inner = rgb[1];
  if (inner.includes(",")) {
    const pieces = inner.split(",").map((piece) => piece.trim());
    if (pieces.length !== 3 && pieces.length !== 4) return null;
    if (pieces.some((piece) => piece === "" || /[\s/]/.test(piece))) return null;
    if (pieces.length === 4 && alphaValue(pieces[3]) === null) return null;
    const rgbChannels = pieces.slice(0, 3).map(channel);
    return rgbChannels.some((value) => value === null) ? null : rgbChannels;
  }
  const [main, alphaPart] = inner.split("/");
  if (inner.split("/").length > 2) return null;
  if (alphaPart !== undefined && alphaValue(alphaPart.trim()) === null) return null;
  const pieces = main.trim().split(/\s+/).filter(Boolean);
  if (pieces.length !== 3) return null;
  const rgbChannels = pieces.map(channel);
  return rgbChannels.some((value) => value === null) ? null : rgbChannels;
}

/** One value, concrete paint enough to hand to a library: hex or `rgb()`/`rgba()`, nothing else. */
function isPaint(value) {
  const text = typeof value === "string" ? value.trim() : "";
  return HEX_PAINT.test(text) || parts(text) !== null;
}

/** A comma-separated list of family names, split outside quotes so `"SF Mono"` stays one name. */
function familyList(text) {
  const families = [];
  let current = "";
  let quote = "";
  for (const char of text) {
    if (quote) {
      current += char;
      if (char === quote) quote = "";
    } else if (char === '"' || char === "'") {
      quote = char;
      current += char;
    } else if (char === ",") {
      families.push(current);
      current = "";
    } else {
      current += char;
    }
  }
  if (quote) return null;
  families.push(current);
  return families.map((family) => family.trim());
}

/**
 * One value, concrete type enough to hand to a library: a font stack, and not paint, a size, a
 * keyword or an expression. A bare word answers here as a family name — that is what a single
 * name in a stack is — so the separation lives in the caller choosing `font` over `paint`.
 */
function isFontStack(value) {
  const text = typeof value === "string" ? value.trim() : "";
  if (text === "" || /[;{}()<>\\]/.test(text) || text.startsWith("#")) return false;
  if (/^(inherit|initial|unset|revert|revert-layer|default)$/i.test(text)) return false;
  if (/^\d+(?:\.\d+)?(?:px|pt|em|rem|%|vh|vw|ch|ex)?$/i.test(text)) return false;
  if (isPaint(text)) return false;
  const families = familyList(text);
  if (!families || families.some((family) => family === "")) return false;
  return families.every((family) => /^"[^"]+"$|^'[^']+'$|^[-\w]+(?:\s+[-\w]+)*$/.test(family));
}

/** One value, a CSS length with a unit (or a bare `0`): the shape a font size answers in. */
function isLength(value) {
  const text = typeof value === "string" ? value.trim() : "";
  return text === "0" || /^\d+(?:\.\d+)?(?:px|pt|em|rem|%|vh|vw|ch|ex)$/i.test(text);
}

/**
 * A scope over one element's computed style, read once. `paint`, `font` and `length` each
 * take a chain of names in the order the caller wants them tried and answer the first value in
 * their own shape, or the fallback when no name answers in that shape. A null element reads
 * the document root, which is where a renderer that paints for the whole page — the chart
 * defaults, the diagram theme — takes its values from. A detached element, no engine, no
 * element: the legacy literal stands, so the drawing is never left uncoloured by a stylesheet
 * it cannot see.
 */
export function tokensFor(element) {
  let style;
  let read = false;
  const computed = () => {
    if (read) return style;
    read = true;
    let el = element ?? null;
    if (!el) el = typeof document !== "undefined" ? (document.documentElement ?? null) : null;
    if (!el || el.isConnected === false || typeof getComputedStyle !== "function") return (style = null);
    try {
      style = getComputedStyle(el);
    } catch {
      return (style = null);
    }
    if (!style || typeof style.getPropertyValue !== "function") return (style = null);
    return style;
  };
  const first = (names, valid) => {
    const current = computed();
    if (!current) return undefined;
    for (const name of names) {
      let value = "";
      try {
        value = current.getPropertyValue(name)?.trim() ?? "";
      } catch {
        continue;
      }
      if (valid(value)) return value;
    }
    return undefined;
  };
  return {
    paint: (names, fallback) => first(names, isPaint) ?? fallback,
    font: (names, fallback) => first(names, isFontStack) ?? fallback,
    length: (names, fallback) => first(names, isLength) ?? fallback,
  };
}

/**
 * The same colour, thin fraction `alpha`: what a fill under a stroke and the minimap's window
 * tint are made of. A colour no parser reads — or an alpha that is not a fraction — answers
 * `fallback` rather than a broken string, so the caller keeps the tint it always drew.
 */
export function rgbaOf(colour, alpha, fallback) {
  if (typeof alpha !== "number" || !Number.isFinite(alpha) || alpha < 0 || alpha > 1) return fallback;
  const rgb = parts(colour);
  if (!rgb) return fallback;
  return `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${alpha})`;
}
