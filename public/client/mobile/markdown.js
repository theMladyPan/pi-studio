const INLINE = new RegExp([
  /(?<escape>\\[!"#$%&'()*+,\-./:;<=>?@[\]\\^_`{|}~])/.source,
  /(?<!`)(?<ticks>`+)(?!`)(?<code>[^\n]+?)(?<!`)\k<ticks>(?!`)/.source,
  /(?<image>!)?\[(?<label>[^\[\]\n]*)\]\((?<destination><[^<>\n]*>|(?:[^\s()<>\\]|\([^()\s<>\\]*\))*)(?:[ \t]+(?:"[^"\n]*"|'[^'\n]*'))?\)/.source,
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
const ITEM = /^( {0,3})([-*+]|\d{1,9}[.)])[ \t]+(.*)$/;
const MAX_NESTING = 12;
const painted = new WeakMap();

function element(host, tag, value) {
  const node = host.ownerDocument.createElement(tag);
  if (value) node.textContent = value;
  host.append(node);
  return node;
}

function linkDestination(destination, workspace, hostname) {
  const source = destination.startsWith("<") ? destination.slice(1, -1) : destination;
  if (source.startsWith("file:")) {
    let path;
    try { path = decodeURIComponent(source.slice(5)); } catch { return null; }
    if (!path || /^(?:\/|[A-Za-z]:)|[\\\p{Cc}]/u.test(path) || path.split("/").some(part => part === ".." || part === ".git")) return null;
    // Use the existing guarded attachment route. Workspace files must never open as active pages.
    return { href: `/files/raw?${new URLSearchParams({ workspace, path, download: "1" })}`, download: true };
  }
  // Allow external web pages only. Relative and same-host URLs could be Studio actions.
  if (!/^https?:\/\/[^/]/i.test(source) || /[\\\s\p{Cc}]/u.test(source)) return null;
  let url;
  try { url = new URL(source); } catch { return null; }
  if (url.username || url.password || url.hostname.replace(/\.$/, "") === hostname.replace(/\.$/, "")) return null;
  return { href: url.href };
}

function inline(host, source, scope, links = true, depth = 0) {
  if (depth >= MAX_NESTING) { host.append(source); return; }
  let offset = 0;
  for (const match of source.matchAll(INLINE)) {
    if (match.index > offset) host.append(source.slice(offset, match.index));
    const { escape, code, label, image, destination, html, stars, bars, starText, barText, strike } = match.groups;
    if (escape) host.append(escape.slice(1));
    else if (code) element(host, "code", /^ .+ $/.test(code) && code.trim() ? code.slice(1, -1) : code);
    else if (html) host.append(html);
    else if (label !== undefined) {
      const target = !image && links && linkDestination(destination, scope.workspace, scope.hostname);
      if (target) {
        const anchor = element(host, "a");
        anchor.setAttribute("href", target.href);
        anchor.setAttribute("target", "_blank");
        anchor.setAttribute("rel", "noopener noreferrer");
        anchor.setAttribute("referrerpolicy", "no-referrer");
        if (target.download) anchor.title = "Download workspace file";
        inline(anchor, label || destination, scope, false, depth + 1);
      } else if (image) host.append(label || "Image");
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
    if (rule?.endsWith(":")) cell.className = rule.startsWith(":") ? "mc-md-center" : "mc-md-right";
    inline(cell, cells[column] ?? "", scope);
  }
}

function blocks(host, lines, scope, depth = 0) {
  if (depth >= MAX_NESTING) { element(host, "p", lines.join("\n")); return; }
  let paragraph = [];
  function flush() {
    if (paragraph.length) inline(element(host, "p"), paragraph.join("\n"), scope);
    paragraph = [];
  }

  for (let index = 0; index < lines.length;) {
    const line = lines[index++];
    if (!line.trim()) { flush(); continue; }
    const fence = FENCE.exec(line);
    const heading = HEADING.exec(line);
    const quote = QUOTE.exec(line);
    const item = ITEM.exec(line);
    const table = tableOf(line, lines[index]);
    if (fence) {
      flush();
      const marker = fence[1] ?? fence[3];
      const code = [];
      while (index < lines.length) {
        const line = lines[index++];
        const end = FENCE_END.exec(line)?.[1];
        if (end?.[0] === marker[0] && end.length >= marker.length) break;
        code.push(line);
      }
      element(element(host, "pre"), "code", code.join("\n"));
    } else if (heading) {
      flush();
      inline(element(host, `h${heading[1].length}`), heading[2].replace(/[ \t]+#+[ \t]*$/, ""), scope);
    } else if (RULE.test(line)) {
      flush();
      element(host, "hr");
    } else if (quote) {
      flush();
      const quoted = [quote[1]];
      for (let next; (next = QUOTE.exec(lines[index] ?? "")); index += 1) quoted.push(next[1]);
      blocks(element(host, "blockquote"), quoted, scope, depth + 1);
    } else if (table) {
      flush();
      index += 1;
      const wrap = element(host, "div");
      wrap.className = "mc-md-table";
      const grid = element(wrap, "table");
      tableRow(element(grid, "thead"), table.header, table.rules, "th", scope);
      const body = element(grid, "tbody");
      while (index < lines.length && lines[index].includes("|") && !FENCE.test(lines[index])) {
        tableRow(body, tableCells(lines[index++]), table.rules, "td", scope);
      }
    } else if (item) {
      flush();
      const ordered = /^\d/.test(item[2]);
      const list = element(host, ordered ? "ol" : "ul");
      if (ordered) list.start = parseInt(item[2], 10);
      let current = item;
      do {
        const entry = element(list, "li");
        const task = !ordered && /^\[([ xX])\][ \t]+(.*)$/.exec(current[3]);
        inline(entry, task ? `${task[1] === " " ? "☐" : "☑"} ${task[2]}` : current[3], scope);
        const nested = [];
        const indent = current[1].length + 2;
        while (lines[index]?.startsWith(" ".repeat(indent))) nested.push(lines[index++].slice(indent));
        if (nested.length) blocks(entry, nested, scope, depth + 1);
        current = ITEM.exec(lines[index] ?? "");
        if (!current || /^\d/.test(current[2]) !== ordered || RULE.test(lines[index])) break;
        index += 1;
      } while (true);
    } else paragraph.push(line);
  }
  flush();
}

/** Passive Markdown for the Mobile board. Leave the live DOM alone until its source changes. */
export function paintMarkdown(host, source, workspace, hostname) {
  const value = String(source ?? "");
  if (painted.get(host) === value) return;
  const fragment = host.ownerDocument.createDocumentFragment();
  blocks(fragment, value.replace(/\r\n?/g, "\n").split("\n"), { workspace, hostname });
  host.replaceChildren(fragment);
  painted.set(host, value);
}
