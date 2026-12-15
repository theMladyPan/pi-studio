const INLINE = new RegExp([
  /(?<escape>\\[!"#$%&'()*+,\-./:;<=>?@[\]\\^_`{|}~])/.source,
  /(?<!`)(?<ticks>`+)(?!`)(?<code>[^\n]+?)(?<!`)\k<ticks>(?!`)/.source,
  /\[\[(?<card>[^\[\]|\n]+)(?:\|(?<cardLabel>[^\[\]\n]+))?\]\]/.source,
  /(?<image>!)?\[(?<label>[^\[\]\n]*)\]\((?<destination><[^<>\n]*>|(?:[^\s()<>\\]|\([^()\s<>\\]*\))*)(?:[ \t]+(?:"[^"\n]*"|'[^'\n]*'))?\)/.source,
  /\[\^(?<note>[^\]\s]+)\]/.source,
  /(?<html><!--(?:[^<]|<(?![!]))*?-->|<[!?/A-Za-z](?:[^<>"']|"[^"]*"|'[^']*')*>)/.source,
  /(?<!\*)(?<stars>\*{1,3})(?![\s*])(?<starText>[^*\n]+?)(?<!\s)\k<stars>(?!\*)/.source,
  /(?<![\w_])(?<bars>_{1,3})(?![\s_])(?<barText>[^_\n]+?)(?<!\s)\k<bars>(?![\w_])/.source,
  /(?<!~)~~(?![\s~])(?<strike>[^~\n]+?)(?<!\s)~~(?!~)/.source,
].join("|"), "g");
const FENCE = /^ {0,3}(`{3,})([^`]*)$|^ {0,3}(~{3,})(.*)$/;
const FENCE_END = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
const HEADING = /^ {0,3}(#{1,6})[ \t]+(.*)$/;
const RULE = /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const QUOTE = /^ {0,3}>[ \t]?(.*)$/;
const ITEM = /^( {0,3})([-*+]|\d{1,9}[.)])([ \t]+)(.*)$/;
const TASK = /^\[([ xX])\][ \t]*(.*)$/;
const DEFINITION = /^\[\^([^\]\s]+)\]:[ \t]*(.*)$/;
const IMAGE_LINE = /^ {0,3}!\[([^\[\]]*)\]\((.*)\)[ \t]*$/;
const MAX_NESTING = 12;

function element(host, tag, value) {
  const node = host.ownerDocument.createElement(tag);
  if (value) node.textContent = value;
  host.append(node);
  return node;
}

function linkDestination(destination, scope) {
  const source = destination.startsWith("<") ? destination.slice(1, -1) : destination;
  const explicit = source.startsWith("file:");
  if (explicit || (scope.resolveRelativeFile && !/^[a-z][a-z\d+.-]*:/i.test(source))) {
    let path;
    try { path = decodeURIComponent(explicit ? source.slice(5) : source.split(/[?#]/, 1)[0]); } catch { return null; }
    if (!path || /^(?:\/|[A-Za-z]:)|[\\\p{Cc}]/u.test(path) || path.split("/").includes(".git")) return null;
    if (!explicit) path = scope.resolveRelativeFile(path);
    if (!path || path.split("/").includes("..")) return null;
    return scope.fileLink?.(path);
  }
  // Relative and same-host URLs could be Studio actions.
  if (!/^https?:\/\/[^/]/i.test(source) || /[\\\s\p{Cc}]/u.test(source)) return null;
  let url;
  try { url = new URL(source); } catch { return null; }
  if (url.username || url.password || url.hostname.replace(/\.$/, "") === scope.hostname?.replace(/\.$/, "")) return null;
  return { href: url.href, target: "_blank", rel: "noopener noreferrer", referrerpolicy: "no-referrer" };
}

function anchor(host, attributes) {
  const link = element(host, "a");
  for (const [key, value] of Object.entries(attributes)) link.setAttribute(key, value);
  return link;
}

function inline(host, source, scope, links = true, depth = 0) {
  if (depth >= MAX_NESTING) { host.append(source); return; }
  let offset = 0;
  for (const match of source.matchAll(INLINE)) {
    if (match.index > offset) host.append(source.slice(offset, match.index));
    const { escape, code, card, cardLabel, note, label, image, destination, html, stars, bars, starText, barText, strike } = match.groups;
    if (escape) host.append(escape.slice(1));
    else if (code) element(host, "code", /^ .+ $/.test(code) && code.trim() ? code.slice(1, -1) : code);
    else if (html) host.append(html);
    else if (card !== undefined) {
      const key = card.trim();
      const target = key && links && scope.cardLink?.(key);
      if (target) anchor(host, target).textContent = cardLabel?.trim() || key;
      else host.append(match[0]);
    } else if (note !== undefined) {
      if (scope.defs?.has(note)) {
        if (!scope.notes.has(note)) scope.notes.set(note, scope.notes.size + 1);
        element(host, "sup", String(scope.notes.get(note))).className = "fn";
      } else host.append(match[0]);
    } else if (label !== undefined) {
      const target = !image && links && linkDestination(destination, scope);
      if (target) inline(anchor(host, target), label || destination, scope, false, depth + 1);
      else if (image) host.append(label || "Image");
      else host.append(match[0]);
    } else {
      const length = (stars || bars)?.length;
      const styled = element(host, strike ? "del" : length === 1 ? "em" : "strong");
      inline(length === 3 ? element(styled, "em") : styled, strike ?? starText ?? barText, scope, links, depth + 1);
    }
    offset = match.index + match[0].length;
  }
  if (offset < source.length) host.append(source.slice(offset));
}

function tableCells(line) {
  return line.trim().replace(/^\|/, "").replace(/(?<!\\)\|$/, "").split(/(?<!\\)\|/).map(cell => cell.trim());
}

function tableOf(headerLine, ruleLine) {
  if (!headerLine.includes("|") || !ruleLine?.includes("|")) return null;
  const header = tableCells(headerLine);
  const rules = tableCells(ruleLine);
  return header.length === rules.length && rules.every(rule => /^:?-+:?$/.test(rule)) ? { header, rules } : null;
}

function tableRow(host, cells, rules, tag, scope) {
  const row = element(host, "tr");
  for (let column = 0; column < Math.max(cells.length, rules.length); column += 1) {
    const cell = element(row, tag);
    const rule = rules[column];
    if (rule?.endsWith(":")) cell.style.textAlign = rule.startsWith(":") ? "center" : "right";
    else if (rule?.startsWith(":")) cell.style.textAlign = "left";
    inline(cell, cells[column] ?? "", scope);
  }
}

function fenceCloses(line, marker) {
  const end = FENCE_END.exec(line)?.[1];
  return end?.[0] === marker[0] && end.length >= marker.length;
}

function noteDefinitions(lines) {
  const defs = new Map();
  let marker = "";
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (marker) {
      if (fenceCloses(line.text, marker)) marker = "";
      continue;
    }
    const fence = FENCE.exec(line.text);
    if (fence) { marker = fence[1] ?? fence[3]; continue; }
    const note = DEFINITION.exec(line.text);
    if (!note) continue;
    let value = note[2];
    // Keep a blank boundary between the blocks the definition used to separate.
    line.text = "";
    while (/^(?: {2,}|\t)\S/.test(lines[index + 1]?.text ?? "")) {
      const continuation = lines[++index];
      value += ` ${continuation.text.trim()}`;
      continuation.text = "";
    }
    defs.set(note[1], value);
  }
  return defs;
}

function blocks(host, lines, scope, depth = 0) {
  if (depth >= MAX_NESTING) { element(host, "p", lines.map(line => line.text).join("\n")); return; }
  let paragraph = [];
  function flush() {
    if (paragraph.length) inline(element(host, "p"), paragraph.join("\n"), scope);
    paragraph = [];
  }

  for (let index = 0; index < lines.length;) {
    const source = lines[index++];
    const line = source.text;
    if (!line.trim()) { flush(); continue; }
    const fence = FENCE.exec(line);
    const heading = HEADING.exec(line);
    const quote = QUOTE.exec(line);
    const item = ITEM.exec(line);
    const table = tableOf(line, lines[index]?.text);
    const image = scope.renderImage && IMAGE_LINE.exec(line);
    if (fence) {
      flush();
      const marker = fence[1] ?? fence[3];
      const language = (fence[2] ?? fence[4]).trim().toLowerCase();
      const code = [];
      while (index < lines.length && !fenceCloses(lines[index].text, marker)) code.push(lines[index++].text);
      const closed = index < lines.length;
      if (closed) index += 1;
      const body = code.join("\n");
      const custom = scope.renderFence?.({ language, body, marker, closed, nested: depth > 0 });
      if (custom) host.append(custom);
      else element(element(host, "pre"), "code", body);
    } else if (heading) {
      flush();
      inline(element(host, `h${heading[1].length}`), heading[2].replace(/[ \t]+#+[ \t]*$/, ""), scope);
    } else if (RULE.test(line)) {
      flush();
      element(host, "hr");
    } else if (quote) {
      flush();
      const quoted = [suffix(source, quote[1])];
      for (let next; (next = QUOTE.exec(lines[index]?.text ?? "")); index += 1) quoted.push(suffix(lines[index], next[1]));
      blocks(element(host, "blockquote"), quoted, scope, depth + 1);
    } else if (table) {
      flush();
      index += 1;
      const wrap = element(host, "div");
      wrap.className = "table-wrap";
      const grid = element(wrap, "table");
      tableRow(element(grid, "thead"), table.header, table.rules, "th", scope);
      const body = element(grid, "tbody");
      while (lines[index]?.text.includes("|") && !FENCE.test(lines[index].text)) {
        tableRow(body, tableCells(lines[index++].text), table.rules, "td", scope);
      }
    } else if (item) {
      flush();
      const ordered = /^\d/.test(item[2]);
      const list = element(host, ordered ? "ol" : "ul");
      if (ordered) list.start = parseInt(item[2], 10);
      let current = item;
      let itemLine = source;
      do {
        const entry = element(list, "li");
        const task = !ordered && TASK.exec(current[4]);
        if (task) {
          entry.className = "task-item";
          const box = element(entry, "span", task[1] === " " ? "☐" : "☑");
          scope.decorateTask?.(box, suffix(itemLine, current[4]).offset + 1);
          if (task[2]) entry.append(" ");
        }
        inline(entry, task ? task[2] : current[4], scope);
        const nested = [];
        const indent = current[1].length + current[2].length + current[3].length;
        while (lines[index]?.text.startsWith(" ".repeat(indent))) {
          const next = lines[index++];
          nested.push(suffix(next, next.text.slice(indent)));
        }
        if (nested.length) blocks(entry, nested, scope, depth + 1);
        itemLine = lines[index];
        current = ITEM.exec(itemLine?.text ?? "");
        if (!current || /^\d/.test(current[2]) !== ordered || RULE.test(itemLine.text)) break;
        index += 1;
      } while (true);
    } else if (image) {
      flush();
      host.append(scope.renderImage(image[1], image[2].trim()));
    } else paragraph.push(line);
  }
  flush();
}

// Retain the source offset through nested lists and quotes so an editable task can be flipped in place.
function suffix(line, text) {
  return { text, offset: line.offset + line.text.length - text.length };
}

/** Render card prose using text and DOM nodes. Views supply link destinations and optional block controls. */
export function renderMarkdown(host, source, options = {}) {
  const lines = [];
  let offset = 0;
  const parts = String(source ?? "").split(/(\r\n?|\n)/);
  for (let index = 0; index < parts.length; index += 2) {
    const text = parts[index];
    lines.push({ text, offset });
    offset += text.length + (parts[index + 1]?.length ?? 0);
  }
  const scope = { ...options, defs: noteDefinitions(lines), notes: new Map() };
  blocks(host, lines, scope);
  if (scope.notes.size) {
    const list = element(host, "ol");
    list.className = "fn-list";
    for (const label of scope.notes.keys()) inline(element(list, "li"), scope.defs.get(label), scope);
  }
  return host;
}
