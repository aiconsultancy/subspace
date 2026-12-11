// Fleet task summaries and progress can contain pasted Markdown. Render the
// text structure locally, escaping every fragment before it enters the panel.
import { esc } from "./html.js";

const PREVIEW_LENGTH = 140;
const HOVER_LENGTH = 360;
const HOVER_LINES = 8;
const INLINE = /`([^`\n]+)`|\*\*([^*\n]+)\*\*|(?<![\p{L}\p{M}\p{N}_])__([^_\n]+)__(?![\p{L}\p{M}\p{N}_])|\*([^*\n]+)\*/gu;
const FENCE = /^ {0,3}(`{3,}|~{3,})[^\n]*\n/gm;
const LIST_ITEM = /^([ \t]*)(?:(\d{1,9})[.)]|[-+*])\s+(.+)$/;

function inline(text) {
  let html = "";
  let offset = 0;
  for (const match of text.matchAll(INLINE)) {
    const [token, code, stars, underscores, emphasis] = match;
    html += esc(text.slice(offset, match.index));
    if (code !== undefined) html += `<code>${esc(code)}</code>`;
    else if (emphasis !== undefined) html += `<em>${esc(emphasis)}</em>`;
    else html += `<strong>${esc(stars ?? underscores)}</strong>`;
    offset = match.index + token.length;
  }
  return html + esc(text.slice(offset));
}

function prose(text) {
  const blocks = [];
  let lines = [];
  const lists = [];
  const closeList = () => blocks.push(`</li></${lists.pop().tag}>`);
  const flush = () => {
    while (lists.length) closeList();
    if (lines.length) blocks.push(`<p>${lines.join("<br>")}</p>`);
    lines = [];
  };
  for (const line of text.split("\n")) {
    const item = LIST_ITEM.exec(line);
    const heading = /^ {0,3}#{1,6}\s+(.+)$/.exec(line);
    if (!line.trim() || heading) {
      flush();
      if (heading) blocks.push(`<p class="task-heading"><strong>${inline(heading[1])}</strong></p>`);
    } else if (item) {
      if (lines.length) flush();
      const [, whitespace, number, content] = item;
      const indent = whitespace.replace(/\t/g, "    ").length;
      const tag = number ? "ol" : "ul";
      while (lists.at(-1)?.indent > indent) closeList();
      if (lists.at(-1)?.indent === indent && lists.at(-1).tag !== tag) closeList();
      if (lists.at(-1)?.indent === indent) {
        blocks.push("</li><li>");
      } else {
        const start = number && number !== "1" ? ` start="${number}"` : "";
        lists.push({ indent, tag });
        blocks.push(`<${tag}${start}><li>`);
      }
      blocks.push(inline(content));
    } else {
      if (lists.length) flush();
      lines.push(inline(line));
    }
  }
  flush();
  return blocks.join("");
}

function formatted(text) {
  let html = "";
  let offset = 0;
  const openings = new RegExp(FENCE);
  for (let match = openings.exec(text); match; match = openings.exec(text)) {
    html += prose(text.slice(offset, match.index));
    const marker = match[1];
    const closing = new RegExp(`^ {0,3}${marker[0]}{${marker.length},}[ \t]*(?=\n|$)`, "gm");
    closing.lastIndex = openings.lastIndex;
    const end = closing.exec(text);
    const code = text.slice(openings.lastIndex, end?.index ?? text.length).replace(/\n$/, "");
    html += `<pre><code>${esc(code)}</code></pre>`;
    offset = end ? closing.lastIndex : text.length;
    openings.lastIndex = offset;
  }
  return html + prose(text.slice(offset));
}

const normalise = (text) => text.replace(/\r\n?/g, "\n").trim();

export function taskTooltip(value) {
  const text = normalise(value ?? "");
  if (!text) return "";
  const lines = text.split("\n", HOVER_LINES + 1);
  const excerpt = lines.slice(0, HOVER_LINES).join("\n");
  const shortened = lines.length > HOVER_LINES || excerpt.length > HOVER_LENGTH;
  const body = excerpt.length > HOVER_LENGTH
    ? excerpt.slice(0, HOVER_LENGTH).replace(/[\uD800-\uDBFF]$/, "").trimEnd()
    : excerpt;
  return `<div class="task-prose">${formatted(body)}</div>${shortened ? `<small class="tip-more">Full task in the agent's details</small>` : ""}`;
}

export function taskText(value, key) {
  const text = normalise(value);
  const taskKey = esc(key);
  if (!text) return `<span hidden data-task-text="${taskKey}"></span>`;
  if (text.length <= PREVIEW_LENGTH && !text.includes("\n")) return `<div class="task-prose" data-task-text="${taskKey}">${prose(text)}</div>`;
  const plain = text
    .replace(INLINE, (_, code, stars, underscores, emphasis) => code ?? stars ?? underscores ?? emphasis)
    .replace(/^[\s#]+/, "")
    .replace(/\s+/g, " ");
  const preview = plain.length > PREVIEW_LENGTH ? `${[...plain].slice(0, PREVIEW_LENGTH).join("").trimEnd()}…` : plain;
  return `<details class="task-disclosure" data-task-text="${taskKey}">
    <summary data-task-text="${taskKey}"><span class="task-preview">${esc(preview)}</span><span class="task-expand">Show full text</span><span class="task-collapse">Collapse text</span></summary>
    <div class="task-prose">${formatted(text)}</div>
  </details>`;
}
