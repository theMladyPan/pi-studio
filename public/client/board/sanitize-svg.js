const ALLOWED_SVG_TAGS = new Set([
  "svg",
  "g",
  "defs",
  "symbol",
  "use",
  "title",
  "desc",
  "metadata",
  "clippath",
  "mask",
  "pattern",
  "marker",
  "lineargradient",
  "radialgradient",
  "stop",
  "filter",
  "fegaussianblur",
  "feoffset",
  "feblend",
  "fecolormatrix",
  "fedropshadow",
  "femerge",
  "femergenode",
  "rect",
  "circle",
  "ellipse",
  "line",
  "polyline",
  "polygon",
  "path",
  "text",
  "tspan",
  "textpath",
  "style",
  "switch",
]);

const DROP_SUBTREE_TAGS = new Set([
  "script",
  "foreignobject",
  "iframe",
  "object",
  "embed",
  "audio",
  "video",
  "canvas",
  "link",
  "meta",
  "base",
  "form",
  "input",
  "button",
  "textarea",
  "select",
  "animate",
  "animatemotion",
  "animatetransform",
  "set",
]);

const FRAGMENT_ONLY_ATTRS = new Set(["href", "xlink:href"]);
const URL_ATTRS = new Set(["href", "xlink:href", "src", "formaction", "action", "poster", "data"]);
const UNSAFE_CSS_VALUE = /(?:expression\s*\(|javascript:|vbscript:|data:text\/html|@import)/i;
const UNSAFE_CSS_URL = /url\(\s*(['"]?)(?!#)/i;

function isSafeFragment(value) {
  return /^#[\w:-]+$/.test(String(value ?? "").trim());
}

function sanitizeStyleText(css) {
  return String(css ?? "")
    .replace(/@import[^;]*;?/gi, "")
    .replace(/expression\s*\([^)]*\)/gi, "")
    .replace(/url\(\s*(['"]?)(?!#)[^)]*\)/gi, "none")
    .replace(/(?:javascript|vbscript):/gi, "");
}

function isUnsafeAttrValue(name, value) {
  const lowerName = name.toLowerCase();
  const raw = String(value ?? "");
  const trimmed = raw.trim();
  if (lowerName.startsWith("on")) return true;
  if (FRAGMENT_ONLY_ATTRS.has(lowerName)) return !isSafeFragment(trimmed);
  if (URL_ATTRS.has(lowerName)) return !isSafeFragment(trimmed);
  if (lowerName === "style") {
    return UNSAFE_CSS_VALUE.test(raw) || UNSAFE_CSS_URL.test(raw);
  }
  const compact = trimmed.replace(/[\u0000-\u0020]+/g, "").toLowerCase();
  if (compact.includes("javascript:") || compact.includes("vbscript:") || compact.includes("data:text/html")) {
    return true;
  }
  if (UNSAFE_CSS_URL.test(raw) && /^url\(/i.test(trimmed)) return true;
  return false;
}

function sanitizeElementTree(node, XMLSerializerCtor) {
  if (!node || !node.tagName) return "";
  const rootName = node.tagName.toLowerCase();
  if (rootName !== "svg") return "";

  const cleanNode = (el) => {
    const tag = el.tagName?.toLowerCase() ?? "";
    if (!ALLOWED_SVG_TAGS.has(tag)) {
      if (DROP_SUBTREE_TAGS.has(tag)) {
        el.remove();
        return;
      }
      // Unwrap unknown non-dangerous wrapper tags or drop them completely to stay strict.
      el.remove();
      return;
    }

    const attrs = el.attributes ? [...el.attributes] : [];
    for (const attr of attrs) {
      const name = attr.name;
      if (isUnsafeAttrValue(name, attr.value)) {
        el.removeAttribute(name);
      } else if (name.toLowerCase() === "style") {
        el.setAttribute("style", sanitizeStyleText(attr.value));
      }
    }

    if (tag === "style") {
      el.textContent = sanitizeStyleText(el.textContent);
      return;
    }

    for (const child of [...(el.children ?? [])]) {
      cleanNode(child);
    }
  };

  cleanNode(node);

  if (typeof node.outerHTML === "string") return node.outerHTML;
  if (typeof XMLSerializerCtor === "function") return new XMLSerializerCtor().serializeToString(node);
  return "";
}

function sanitizeSvgFallback(raw) {
  let out = String(raw ?? "");
  for (const tag of DROP_SUBTREE_TAGS) {
    const pair = new RegExp(`<\\s*${tag}\\b[\\s\\S]*?<\\s*/\\s*${tag}\\s*>`, "gi");
    const single = new RegExp(`<\\s*${tag}\\b[^>]*\\/?>`, "gi");
    out = out.replace(pair, "").replace(single, "");
  }
  out = out
    .replace(/\s+on\w+\s*=\s*("[^"]*"|'[^']*'|[^\s/>]+)(?=\s|\/?>)/gi, "")
    .replace(/\s+((?:xlink:)?href)\s*=\s*("[^"]*"|'[^']*'|[^\s/>]+)(?=\s|\/?>)/gi, (full, _attr, rawVal) => {
      const unquoted = rawVal.replace(/^["']|["']$/g, "").trim();
      return isSafeFragment(unquoted) ? full : "";
    })
    .replace(/\s+src\s*=\s*("[^"]*"|'[^']*'|[^\s/>]+)(?=\s|\/?>)/gi, "")
    .replace(/(?:javascript|vbscript):/gi, "")
    .replace(/data:text\/html/gi, "");
  // Strip any remaining non-allowlisted tags while leaving their attributes harmlessly gone.
  out = out.replace(/<\s*(\/?)\s*([a-zA-Z][\w:-]*)([^>]*)>/g, (_full, slash, name, attrs) => {
    const lower = name.toLowerCase();
    if (!ALLOWED_SVG_TAGS.has(lower)) return "";
    if (slash) return `</${name}>`;
    const selfClose = attrs.trimEnd().endsWith("/") ? "/" : "";
    const stripped = selfClose ? attrs.replace(/\s*\/\s*$/, "") : attrs;
    const cleanAttrs = stripped
      .replace(/expression\s*\([^)]*\)/gi, "")
      .replace(/@import/gi, "");
    return `<${name}${cleanAttrs}${selfClose}>`;
  });
  return /^\s*<svg\b/i.test(out) ? out.trim() : "";
}

export function sanitizeSvg(svg) {
  const input = String(svg ?? "").trim();
  if (!input) return "";
  if (typeof globalThis.DOMParser === "function") {
    try {
      const parser = new globalThis.DOMParser();
      const doc = parser.parseFromString(input, "image/svg+xml");
      const parserError = doc?.getElementsByTagName?.("parsererror");
      if (!parserError || parserError.length === 0) {
        const root = doc?.documentElement;
        if (root && root.tagName?.toLowerCase() === "svg") {
          return sanitizeElementTree(root, globalThis.XMLSerializer);
        }
        return "";
      }
    } catch {}
  }
  return sanitizeSvgFallback(input);
}
