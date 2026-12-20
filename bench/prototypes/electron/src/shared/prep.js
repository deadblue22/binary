// Row preparation shared by the loader worker and the streaming row: Markdown
// to HTML (parsed once per row), one-line summaries of tool calls and a height
// estimate for rows that have not been laid out yet.

import MarkdownIt from "markdown-it";

export const md = new MarkdownIt({ html: false, linkify: false, typographer: false });

// Layout constants; they must match style.css.
export const L = {
  textLine: 21, // 14 px * 1.5
  codeLine: 18, // 12.5 px monospace
  lineRow: 24, // collapsed tool / thinking / system / result line
  gapTight: 2, // between consecutive collapsed tool/thinking lines
  gap: 16,
  textCharW: 7.1, // average advance of the 14 px system font, Latin text
  cjkCharW: 14,
  codeCharW: 7.53,
  bubblePadY: 16,
  bubblePadX: 28,
  bubbleMaxFrac: 0.78,
  paraGap: 10,
};

export const KIND = { user: 0, assistant: 1, thinking: 2, tool: 3, system: 4, result: 5 };

const ESC = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ESC[c]);

const CJK_RE = /[\u2e80-\u9fff\uac00-\ud7af\uff00-\uffef\u3000-\u303f]/g;

// Visual width in px of a run of text in the 14 px system font.
function textWidth(s) {
  const cjk = (s.match(CJK_RE) || []).length;
  return (s.length - cjk) * L.textCharW + cjk * L.cjkCharW;
}

function wrapLines(s, width) {
  if (!s) return 1;
  let lines = 0;
  for (const part of s.split("\n")) lines += Math.max(1, Math.ceil(textWidth(part) / width));
  return lines;
}

// Height estimate of rendered Markdown, walking markdown-it's block tokens.
export function estimateMarkdown(tokens, width) {
  let h = 0;
  let indent = 0;
  let blocks = 0;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    switch (t.type) {
      case "bullet_list_open":
      case "ordered_list_open":
        indent += 24;
        if (t.level === 0) blocks++;
        break;
      case "bullet_list_close":
      case "ordered_list_close":
        indent -= 24;
        break;
      case "blockquote_open":
        indent += 14;
        if (t.level === 0) blocks++;
        break;
      case "blockquote_close":
        indent -= 14;
        break;
      case "heading_open": {
        const lvl = Number(t.tag.slice(1));
        const lh = lvl === 1 ? 28 : lvl === 2 ? 25 : 22;
        const scale = lvl === 1 ? 1.45 : lvl === 2 ? 1.22 : 1.08;
        const text = tokens[i + 1].content;
        h += Math.max(1, Math.ceil((textWidth(text) * scale) / (width - indent))) * lh + 6;
        blocks++;
        break;
      }
      case "paragraph_open": {
        const text = tokens[i + 1].content;
        h += wrapLines(text, width - indent) * L.textLine;
        if (t.level === 0) blocks++;
        else h += 2;
        break;
      }
      case "fence":
      case "code_block": {
        const lines = t.content.replace(/\n$/, "").split("\n").length;
        // 12 px padding + a horizontal scroll bar does not take space (overlay).
        h += lines * L.codeLine + 16;
        if (t.level === 0) blocks++;
        break;
      }
      case "table_open": {
        // Count rows and estimate the widest cell wrap per row.
        let j = i + 1;
        let cols = 0;
        while (tokens[j].type !== "tr_close") {
          if (tokens[j].type === "th_open") cols++;
          j++;
        }
        const colW = (width - indent) / Math.max(1, cols) - 16;
        let rowLines = 0;
        for (; tokens[j].type !== "table_close"; j++) {
          if (tokens[j].type === "tr_open") rowLines = 1;
          else if (tokens[j].type === "inline") rowLines = Math.max(rowLines, wrapLines(tokens[j].content, colW));
          else if (tokens[j].type === "tr_close") h += rowLines * L.textLine + 9;
        }
        h += 10;
        i = j;
        blocks++;
        break;
      }
      case "hr":
        h += 25;
        blocks++;
        break;
    }
  }
  return Math.round(h + Math.max(0, blocks - 1) * L.paraGap);
}

export function estimateUser(text, colWidth) {
  const inner = colWidth * L.bubbleMaxFrac - L.bubblePadX;
  return wrapLines(text, inner) * L.textLine + L.bubblePadY;
}

function short(s, n = 240) {
  s = String(s ?? "");
  const nl = s.indexOf("\n");
  if (nl >= 0) s = s.slice(0, nl) + " …";
  return s.length > n ? s.slice(0, n) + "…" : s;
}

export function toolSummary(name, input) {
  if (!input || typeof input !== "object") return short(input);
  const pick = input.command ?? input.file_path ?? input.url ?? input.description ?? input.pattern;
  if (name === "Grep") return short(`${input.pattern}${input.path ? "  in " + input.path : ""}`);
  if (pick != null) return short(String(pick).replace(/^\/work\/repo\//, ""));
  return short(JSON.stringify(input));
}

// The tool's input as monospace text: string fields verbatim, others as JSON.
export function toolInputText(input) {
  if (!input || typeof input !== "object") return String(input ?? "");
  const out = [];
  for (const [k, v] of Object.entries(input)) {
    if (typeof v === "string") out.push(v.includes("\n") ? `${k}:\n${v}` : `${k}: ${v}`);
    else out.push(`${k}: ${JSON.stringify(v)}`);
  }
  return out.join("\n");
}

export function formatDuration(ms) {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

// Prepares one fixture row for the renderer. Heavy text (HTML of Markdown,
// tool input/result, thinking text) goes into `blob` as a string the caller
// packs into one transferable buffer; everything else is small.
export function prepareRow(r, colWidth) {
  switch (r.kind) {
    case "user":
      return { k: KIND.user, est: estimateUser(r.text, colWidth), body: esc(r.text) };
    case "assistant": {
      const tokens = md.parse(r.text, {});
      return { k: KIND.assistant, est: estimateMarkdown(tokens, colWidth), body: md.renderer.render(tokens, md.options, {}) };
    }
    case "thinking":
      return { k: KIND.thinking, est: L.lineRow, line: short(r.text, 200), body: esc(r.text) };
    case "tool": {
      const status = r.result == null ? 2 : r.result.isError ? 1 : 0;
      const body = esc(toolInputText(r.input)) + "\u0000" + (r.result == null ? "" : esc(r.result.text));
      return { k: KIND.tool, est: L.lineRow, name: r.name, line: toolSummary(r.name, r.input), status, body };
    }
    case "system":
      return { k: KIND.system, est: L.lineRow, line: r.text ?? r.subtype ?? "" };
    case "result":
      return { k: KIND.result, est: L.lineRow, line: `Done in ${formatDuration(r.durationMs)} · $${Number(r.costUsd).toFixed(2)}` };
    default:
      return { k: KIND.system, est: L.lineRow, line: `[${r.kind}]` };
  }
}
