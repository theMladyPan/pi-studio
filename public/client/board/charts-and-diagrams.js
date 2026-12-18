import { rgbaOf, tokensFor } from "../styles/resolve-tokens.js";
import { sanitizeSvg } from "./sanitize-svg.js";

/** @param {string} tag @param {string} [cls] */
const el = (tag, cls) => {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  return node;
};

// ---------- mermaid -------------------------------------------------------
// The bundle is 3.5 MB and most cards hold no diagram, so it is fetched the first time a card asks
// for one and never before that. A board that only shows markdown never pays for it.
/** @type {Promise<any> | null} */
let mermaidReady = null;

export function configureMermaidTheme() {
  if (!window.mermaid) return;
  // The board's own palette, so a diagram lands looking like the card around it instead of
  // like mermaid's default purple.
  // The roles are the board's, read off the page root: the theme is set once for every
  // diagram on it, so it cannot answer for one card at a time.
  const page = tokensFor(document.documentElement);
  const pageInk = page.paint(["--studio-color-page", "--bg"], "#0d1117");
  const inkText = page.paint(["--studio-color-text", "--text"], "#e6edf3");
  window.mermaid.initialize({
    startOnLoad: false,
    securityLevel: "strict",
    theme: "base",
    flowchart: { htmlLabels: false },
    themeVariables: {
      darkMode: document.documentElement.dataset.theme !== "light",
      background: pageInk,
      primaryColor: page.paint(["--studio-color-raised", "--card-head"], "#1c2128"),
      primaryTextColor: inkText,
      primaryBorderColor: page.paint(["--studio-color-divider", "--border"], "#30363d"),
      secondaryColor: page.paint(["--studio-color-panel", "--card"], "#161b22"),
      tertiaryColor: page.paint(["--studio-color-surface-hover"], "#21262d"),
      lineColor: page.paint(["--muted", "--studio-color-text-muted"], "#7d8590"),
      textColor: inkText,
      edgeLabelBackground: pageInk,
      fontFamily: page.font(["--studio-font-ui"], "system-ui, -apple-system, 'Segoe UI', sans-serif"),
      fontSize: page.length(["--studio-type-ui"], "14px"),
    },
  });
}

export function loadMermaid() {
  if (window.mermaid) return Promise.resolve(window.mermaid);
  if (!mermaidReady) {
    mermaidReady = new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = "/client/mermaid-min.js";
      script.onload = () => {
        configureMermaidTheme();
        resolve(window.mermaid);
      };
      // A missing bundle leaves the next card free to try again rather than failing for the session.
      script.onerror = () => {
        mermaidReady = null;
        reject(new Error("mermaid-min.js did not load"));
      };
      document.head.appendChild(script);
    });
  }
  return mermaidReady;
}

// ---------- chart.js ------------------------------------------------------
// The same bargain as mermaid: a card that holds no chart never pays for a charting library. Chart.js
// arrives as a lazy global, and its defaults take the board's palette once so a config draws in the
// card's own colours without naming them.
/** @type {Promise<any> | null} */
let chartReady = null;

/**
 * The board's own series colours, so a config that names none still draws as part of this page.
 * Read off the card the chart lives in, so a colour scoped to that card answers for it. The
 * last two hues have no approved role — the fourth is a generic series colour, not the
 * needs-answer role, so it is not read through one — and both stand as the literals they
 * always were, recorded here rather than remapped.
 * @param {ReturnType<typeof tokensFor>} scope
 */
function seriesColours(scope) {
  return [
    scope.paint(["--studio-color-accent", "--accent"], "#58a6ff"),
    scope.paint(["--studio-color-warning", "--amber"], "#d29922"),
    scope.paint(["--studio-color-success", "--green"], "#3fb950"),
    "#db61a2",
    "#a371f7",
  ];
}
/**
 * The 10px type a value label and a goal rule are drawn in, and the two colours the card already uses.
 * The size is the drawing's own — no approved size holds 10 — so only the family is a role.
 * @param {ReturnType<typeof tokensFor>} scope
 */
function chartLabelFont(scope) {
  return `10px ${scope.font(["--studio-font-ui"], "system-ui, -apple-system, 'Segoe UI', sans-serif")}`;
}
/** @param {ReturnType<typeof tokensFor>} scope */
function chartLabelColour(scope) {
  return scope.paint(["--muted", "--studio-color-text-muted"], "#7d8590");
}
/** @param {ReturnType<typeof tokensFor>} scope */
function chartGoalColour(scope) {
  return scope.paint(["--studio-color-warning", "--amber"], "#d29922");
}
/** A card holds a dozen marks before a number on every one of them reads as grit instead of values. */
const MAX_VALUE_MARKS = 12;
const MAX_VALUE_SERIES = 2;

const between = (value, low, high) => Math.min(Math.max(value, low), Math.max(low, high));

/**
 * A tick number the eye can take on a 400px card: `1250000` is `1.25M`, `1800` is `1.8k`, and `0.45`
 * is left alone. This is the reason the board sets the tick callback itself: a config is JSON, and JSON
 * cannot carry a function.
 * @param {unknown} value
 */
function compactNumber(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return String(value);
  // Only a fraction has zeros worth dropping: `340.0` is `340k`, and `340` stays `340`.
  const trim = (text) => (text.includes(".") ? text.replace(/0+$/, "").replace(/\.$/, "") : text);
  const size = Math.abs(value);
  if (size >= 1e6) return `${trim((value / 1e6).toFixed(2))}M`;
  if (size >= 1e3) return `${trim((value / 1e3).toFixed(1))}k`;
  if (Number.isInteger(value)) return String(value);
  return String(Number(value.toPrecision(3)));
}

/** The same colour, thin enough to sit under a line without reading as a block. */
function faded(colour, alpha = 0.22) {
  return rgbaOf(colour, alpha, colour);
}

/** An option the board itself reads, taken from the object the config was written with. */
function boardOption(chart, name) {
  const written = chart.config?.options ?? chart.options ?? {};
  return written[name];
}

/** `indexAxis: "y"` turns a bar on its side, which is the one thing that moves a value label. */
function sideways(chart) {
  return chart.options?.indexAxis === "y";
}

/**
 * The palette is filled before the draw: Chart.js otherwise opens with its own red and teal, which are
 * not this board's, and the model rarely names a colour. A colour the config did name is kept.
 * @param {any} config
 * @param {ReturnType<typeof tokensFor>} scope
 */
function fillPalette(config, scope) {
  const colours = seriesColours(scope);
  const sets = Array.isArray(config.data?.datasets) ? config.data.datasets : [];
  sets.forEach((dataset, index) => {
    if (!dataset || typeof dataset !== "object") return;
    const colour = colours[index % colours.length];
    const kind = dataset.type || config.type;
    if (dataset.backgroundColor === undefined) {
      // A line or a radar is a shape, so its fill goes under the stroke rather than over the plot.
      dataset.backgroundColor = kind === "line" || kind === "radar" ? faded(colour) : colour;
    }
    if (dataset.borderColor === undefined) dataset.borderColor = colour;
  });
}

/**
 * Each datum's value, written just past the end of its mark. Registered once on the bundle, so every
 * chart on the board gets it and no config has to ask; `options.valueLabels: false` is the way out.
 */
const boardValues = {
  id: "boardValues",
  afterDatasetsDraw(chart) {
    if (boardOption(chart, "valueLabels") === false) return;
    const sets = chart.data?.datasets ?? [];
    const marks = sets.reduce((total, set) => total + (Array.isArray(set?.data) ? set.data.length : 0), 0);
    if (!marks || marks > MAX_VALUE_MARKS || sets.length > MAX_VALUE_SERIES) return;
    const area = chart.chartArea;
    if (!area) return;
    const { ctx } = chart;
    // One scope for the whole draw: the font and the colour are read off one computed style,
    // not a recalculation each. The scope was snapshotted from the attached holder when the
    // chart was made (see drawChart) — this canvas is never in the document.
    const scope = chart.canvas._studioTokens ?? tokensFor(chart.canvas);
    ctx.save();
    ctx.font = chartLabelFont(scope);
    ctx.fillStyle = chartLabelColour(scope);
    ctx.textBaseline = "top";
    ctx.textAlign = "left";
    sets.forEach((set, index) => {
      const meta = chart.getDatasetMeta(index);
      // A slice or a radar blade has no end to sit a number past, so only a bar and a line take one.
      if (meta?.type !== "bar" && meta?.type !== "line") return;
      const bar = meta.type === "bar";
      (set.data ?? []).forEach((value, at) => {
        // A mark of zero draws no length, and a nought beside it is a number nobody set out to read.
        if (typeof value !== "number" || !Number.isFinite(value) || value === 0) return;
        const mark = meta.data?.[at];
        if (!mark) return;
        const text = compactNumber(value);
        const width = ctx.measureText(text).width;
        // Above a vertical bar, and right of the bar's end or of the point, whichever this is.
        const right = !bar || sideways(chart);
        const left = right ? mark.x + 4 : mark.x - width / 2;
        const top = right ? mark.y - 5 : mark.y - 13;
        // A label that runs off the canvas is worth nothing, so it is held inside the plot area.
        ctx.fillText(text, between(left, area.left, area.right - width), between(top, area.top, area.bottom - 10));
      });
    });
    ctx.restore();
  },
};

/**
 * A rule at the one value that matters, drawn by the board: `options: { goal: 250 }` is a plain number,
 * so it survives JSON, and the model never has to find a way to draw a line itself.
 */
const boardGoal = {
  id: "boardGoal",
  afterDatasetsDraw(chart) {
    const goal = boardOption(chart, "goal");
    if (typeof goal !== "number" || !Number.isFinite(goal)) return;
    const area = chart.chartArea;
    if (!area) return;
    const upright = sideways(chart);
    const at = chart.scales?.[upright ? "x" : "y"]?.getPixelForValue(goal);
    if (!Number.isFinite(at)) return;
    const { ctx } = chart;
    const text = `goal ${compactNumber(goal)}`;
    const scope = chart.canvas._studioTokens ?? tokensFor(chart.canvas);
    const goalColour = chartGoalColour(scope);
    ctx.save();
    ctx.font = chartLabelFont(scope);
    ctx.fillStyle = goalColour;
    ctx.strokeStyle = goalColour;
    ctx.lineWidth = 1;
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    if (upright) {
      ctx.moveTo(at, area.top);
      ctx.lineTo(at, area.bottom);
    } else {
      ctx.moveTo(area.left, at);
      ctx.lineTo(area.right, at);
    }
    ctx.stroke();
    ctx.setLineDash([]);
    // The label sits at the end of the rule, held inside the plot so it cannot be clipped away.
    if (upright) {
      ctx.textAlign = "left";
      ctx.textBaseline = "top";
      ctx.fillText(text, between(at + 4, area.left, area.right - ctx.measureText(text).width), area.top + 2);
    } else {
      ctx.textAlign = "right";
      ctx.textBaseline = "bottom";
      ctx.fillText(text, area.right - 2, between(at - 2, area.top + 10, area.bottom));
    }
    ctx.restore();
  },
};

export function applyChartTheme() {
  if (!window.Chart) return;
  const page = tokensFor(document.documentElement);
  window.Chart.defaults.color =
    document.documentElement.dataset.theme === "light"
      ? page.paint(["--studio-color-text"], "#14283b")
      : "#c9d1d9";
  window.Chart.defaults.borderColor = page.paint(["--studio-color-divider", "--border"], "#30363d");
  window.Chart.defaults.font.family = page.font(["--studio-font-ui"], "system-ui, -apple-system, 'Segoe UI', sans-serif");
}

export function loadChartJs() {
  if (window.Chart) return Promise.resolve(window.Chart);
  if (!chartReady) {
    chartReady = new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = "/client/chart-umd-min.js";
      script.onload = () => {
        // Not --text: the chart's ink is the dimmer prose colour in dark mode, so dark keeps the literal
        // while light mode picks readable dark ink from tokens.
        applyChartTheme();
        // 11 has no approved size role, so it stays the drawing's own number.
        window.Chart.defaults.font.size = 11;
        window.Chart.defaults.animation = false;
        // A number on a tick is how a chart is read, and no config can carry the formatter that writes
        // one, so the two scales that hold values take it here, once, for every chart on the board.
        for (const scale of [window.Chart.defaults.scales.linear, window.Chart.defaults.scales.logarithmic]) {
          if (scale?.ticks) scale.ticks.callback = (value) => compactNumber(value);
        }
        // The goal rule is drawn first so a value label sits over it rather than under a dash.
        window.Chart.register(boardGoal, boardValues);
        resolve(window.Chart);
      };
      // A missing bundle leaves the next card free to try again rather than failing for the session.
      script.onerror = () => {
        chartReady = null;
        reject(new Error("chart-umd-min.js did not load"));
      };
      document.head.appendChild(script);
    });
  }
  return chartReady;
}

/** Drawn diagrams by source: a card re-renders on every tick of the board, and parsing is not free. */
export const diagrams = new Map();
/**
 * Charts by fence body, holding a PNG data URL: a card re-renders on every tick of the board, and a
 * redraw that has not changed must not pay for Chart.js at all.
 */
export const charts = new Map();
let diagramSeq = 0;

/**
 * Mermaid fits its drawing to the width on offer by putting `width="100%"` and a matching
 * `max-width` on the svg. A card is about 430px wide, so a sequence diagram that way becomes 6px
 * text. The drawing keeps its own size here and the wrapper scrolls instead.
 * @param {string} svg
 */
function naturalSize(svg) {
  const view = svg.match(/viewBox="[-\d.]+ [-\d.]+ ([\d.]+) ([\d.]+)"/);
  if (!view) return svg;
  return svg.replace(/<svg\b([^>]*)>/, (_m, attrs) => {
    const kept = attrs
      .replace(/\sstyle="[^"]*max-width[^"]*"/i, "")
      .replace(/\swidth="100%"/, "");
    return `<svg${kept} width="${Math.ceil(Number(view[1]))}" height="${Math.ceil(Number(view[2]))}">`;
  });
}

/**
 * A mermaid fence draws itself once the bundle arrives. The holder is in place first, so the card
 * keeps its place while the drawing is on its way, and a diagram that will not parse shows its own
 * source with one line saying why, instead of an empty box.
 * @param {HTMLElement} holder
 * @param {string} source
 */
export function drawDiagram(holder, source) {
  const drawn = diagrams.get(source);
  if (drawn) {
    holder.innerHTML = drawn;
    return;
  }
  const id = `diagram-${(diagramSeq += 1)}`;
  loadMermaid()
    .then((mermaid) => mermaid.render(id, source))
    .then(({ svg }) => {
      const clean = sanitizeSvg(naturalSize(svg));
      diagrams.set(source, clean);
      holder.innerHTML = clean;
    })
    .catch((error) => {
      // A failed render leaves mermaid's own error drawing behind in the document; drop it.
      for (const left of [id, `d${id}`]) document.getElementById(left)?.remove();
      const pre = el("pre");
      const code = el("code");
      code.textContent = source;
      pre.appendChild(code);
      const why = el("p", "diagram-error");
      why.textContent = `mermaid could not draw this: ${String(error.message || error).split("\n")[0]}`;
      holder.replaceChildren(pre, why);
    });
}

/** The size a chart is drawn at, in CSS pixels. A card is about 430px wide, so the card's CSS scales it. */
export const CHART_WIDTH = 400;
export const CHART_HEIGHT = 240;
/** Past this the body is too large to draw, and the card says so instead of parsing it. */
export const CHART_BODY_LIMIT = 20000;

/** @param {string} png */
function chartImage(png) {
  const img = document.createElement("img");
  img.src = png;
  // The picture carries several times the pixels the card shows, so it is held to the card's own
  // width here: a wide card must not stretch a chart, and the CSS shrinks the extra pixels away.
  img.style.width = `${CHART_WIDTH}px`;
  // The drawing says nothing a screen reader could not take from the sentence above it.
  img.alt = "";
  return img;
}

/**
 * A chart fence that will not parse shows why, and the one line that says what the block is meant to
 * be. The model wrote the block, so the error is addressed to the model: never a blank box.
 * @param {string} why
 */
function chartProblem(why) {
  const pre = el("pre");
  const code = el("code");
  code.textContent = why;
  pre.appendChild(code);
  const hint = el("p");
  hint.textContent = "a chart block is a Chart.js config as JSON, see prompts/skills/chart.md";
  return [pre, hint];
}

/**
 * A chart fence is a Chart.js config written as JSON, and it reaches the card as a PNG. A card body is
 * rebuilt on every tick of the board, so no Chart instance may outlive the paint: the drawing is
 * snapshotted and destroyed in the same turn, and the data URL is what the next tick reuses.
 * @param {HTMLElement} holder
 * @param {string} body
 */
export function drawChart(holder, body) {
  const drawn = charts.get(body);
  if (drawn) {
    holder.appendChild(chartImage(drawn));
    return;
  }
  let config;
  // Checked before the parse, so an oversized body names the number instead of failing inside the parser.
  if (body.length > CHART_BODY_LIMIT) {
    holder.replaceChildren(...chartProblem(`a chart block holds at most ${CHART_BODY_LIMIT} characters, and this one is ${body.length}`));
    return;
  }
  try {
    // The body is data, so it is parsed and never evaluated: a config cannot run, by construction.
    config = JSON.parse(body);
  } catch (error) {
    holder.replaceChildren(...chartProblem(String(error.message || error)));
    return;
  }
  if (!config || typeof config !== "object" || !config.type || !config.data) {
    holder.replaceChildren(...chartProblem("a chart config needs a `type` and a `data` object"));
    return;
  }
  loadChartJs()
    .then((Chart) => {
      // The board zooms to 400% and a picture is only as sharp as the pixels it was painted with, so
      // the snapshot carries four times the screen's own density. The cap keeps a dense screen from
      // paying for detail no zoom can show.
      const density = Math.min(8, 4 * (window.devicePixelRatio || 1));
      const canvas = document.createElement("canvas");
      // Chart.js reads these as the CSS size and multiplies by `devicePixelRatio` into the backing
      // store, so the layout stays CHART_WIDTH whatever the density is, and the card scales the
      // extra pixels back into that width.
      canvas.width = CHART_WIDTH;
      canvas.height = CHART_HEIGHT;
      // The colours are the board's unless the config named its own, so this runs before the draw.
      // One scope per chart, snapshotted from the holder — the canvas itself is never attached,
      // so reading it in a plugin would inherit nothing and answer the fallback. The plugins
      // draw from this same scope, so a chart pays one style read, not one per colour per draw.
      const scope = tokensFor(holder);
      canvas._studioTokens = scope;
      fillPalette(config, scope);
      const chart = new Chart(canvas, {
        ...config,
        options: {
          ...config.options,
          // A card cannot be a live canvas, so the options that would tie the drawing to one are the
          // board's to set, and the config may style every other thing it likes.
          responsive: false,
          maintainAspectRatio: false,
          animation: false,
          devicePixelRatio: density,
        },
      });
      let png;
      try {
        // A canvas outside the document is never laid out by the browser, so Chart.js leaves the
        // first paint to the caller. One update lays it out and draws it.
        chart.update();
        png = canvas.toDataURL("image/png");
      } finally {
        chart.destroy();
      }
      charts.set(body, png);
      holder.replaceChildren(chartImage(png));
    })
    .catch((error) => holder.replaceChildren(...chartProblem(String(error.message || error))));
}
