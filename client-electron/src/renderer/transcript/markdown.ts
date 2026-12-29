// Markdown as the Swift client draws it (Views/MarkdownParser.swift,
// Views/MarkdownView.swift MarkdownBlockView, MarkdownTable, CodeBlockView;
// Views/FlowText.swift MarkdownAttributed). Runs in the transcript worker
// (message rows are parsed once there) and on the main thread (the
// streaming row, card bodies, permission cards).
//
// Blocks come from a port of the Swift line parser, not from markdown-it's
// CommonMark block rules, so the same text gives the same structure:
//   fences (``` or ~~~, with a language; closed by a line starting with the
//   same three characters, else running to the end), blank lines, ATX
//   headings 1–6 with a space after the #s (h4–h6 drawn at the h4 size),
//   rules (3 or more of one of -*_ with spaces, checked before lists),
//   quotes (consecutive > lines, inline formatting only), pipe tables (a |
//   line followed by a separator line; alignment ignored), lists (indent / 2
//   is the level; markers -*+ or 1–3 digits with . or ); task items [ ] /
//   [x]; continuation lines start with 2 spaces or a tab), and paragraphs,
//   whose every newline is a line break.
// Not supported, as in the Swift client: setext headings, indented code,
// HTML, images (their alt text shows), footnotes, math.
//
// Inline formatting (bold, italic, strikethrough, `code`, links, <url>
// autolinks) goes through markdown-it's inline parser, as Foundation's
// inline-only Markdown parser does for the Swift client; whitespace and
// newlines are kept (white-space: pre-wrap). Links stay plain `<a href>`:
// clicks go through the transcript's link hook (link-router.ts), never
// navigate the page.
//
// Paragraphs, headings and lists form flow runs (one `.flow` element, as the
// Swift client's FlowText); code blocks, quotes, tables and rules stand on
// their own. Styles: styles/transcript.css "Markdown".

import MarkdownIt from 'markdown-it';
import { tr } from '../../shared/i18n.ts';

export const md = new MarkdownIt({ html: false, linkify: true, typographer: false, breaks: false });
// Avoid treating filenames, protocol-relative paths and arbitrary schemes as web links.
md.linkify.set({ fuzzyLink: false, fuzzyEmail: false }).add('//', null).add('ftp:', null);
md.linkify.add('www.', {
  validate(text, pos, parser) {
    const prefix = 'https://www.';
    const match = parser.matchAtStart(prefix + text.slice(pos));
    return match ? match.raw.length - prefix.length : 0;
  },
  normalize(match) { match.url = 'https://' + match.raw; },
});

// User bubbles preserve literal text, including Markdown syntax. Start matching at
// the scheme so a preceding Chinese word doesn't need a space.
export function* webLinks(text: string) {
  const start = /(?<![a-z0-9_@])(?:https?:\/\/|www\.)/gi;
  const source = text.replaceAll("`", " ");
  let match;
  while ((match = start.exec(source))) {
    const link = md.linkify.matchAtStart(source.slice(match.index));
    if (!link) continue;
    start.lastIndex = match.index + link.raw.length;
    yield { start: match.index, end: start.lastIndex, href: md.normalizeLink(link.url) };
  }
}

// Only a standalone URL in backticks is actionable. Keep commands and link labels literal.
const renderCode = md.renderer.rules.code_inline!;
md.renderer.rules.code_inline = (tokens, i, options, env, self) => {
  const html = renderCode(tokens, i, options, env, self);
  const { content, level } = tokens[i];
  if (level || !/^(?:https?:\/\/|www\.)/i.test(content)) return html;
  const link = md.linkify.matchAtStart(content);
  return link?.raw === content ? '<a href="' + md.utils.escapeHtml(md.normalizeLink(link.url)) + '">' + html + '</a>' : html;
};

// Foundation keeps newlines and spaces as they are (inlineOnlyPreservingWhitespace): no <br> doubling under pre-wrap.
md.renderer.rules.softbreak = () => '\n';
md.renderer.rules.hardbreak = () => '\n';
// Images are not drawn: their alt text shows, as a plain run.
md.renderer.rules.image = (tokens, idx, options, env, self) => self.renderInlineAsText(tokens[idx].children ?? [], options, env);
// file: links open the in-app preview; only script and data URLs are refused.
md.validateLink = (url: string) => !/^\s*(javascript|vbscript|data):/i.test(url);

export interface MDListItem {
  /** Leading spaces / tabs divided by 2. */
  indent: number;
  /** "•", or the digits and "." ("3." for "3)"). */
  marker: string;
  text: string;
  checked?: boolean;
}

export type MDBlock =
  | { t: 'p'; text: string }
  | { t: 'h'; level: number; text: string }
  | { t: 'code'; lang: string; text: string }
  | { t: 'list'; items: MDListItem[] }
  | { t: 'quote'; text: string }
  | { t: 'browser'; title: string }
  | { t: 'table'; rows: string[][] }
  | { t: 'hr' };

/** A block and the index of its first line in the source. */
export type MDParsed = MDBlock & { line: number };

// Swift's CharacterSet.whitespaces: spaces and tabs (Unicode Zs and tab), no newlines.
const WS = '[\\t \\u00a0\\u1680\\u2000-\\u200a\\u202f\\u205f\\u3000]';
const TRIM = new RegExp(`^${WS}+|${WS}+$`, 'g');
const trim = (s: string) => s.replace(TRIM, '');

function heading(t: string): { level: number; text: string } | null {
  let level = 0;
  while (level < t.length && t[level] === '#') level++;
  if (level < 1 || level > 6 || t[level] !== ' ') return null;
  return { level, text: trim(t.slice(level)) };
}

function isRule(t: string): boolean {
  const chars = t.replace(/ /g, '');
  if (chars.length < 3 || !'-*_'.includes(chars[0])) return false;
  for (const c of chars) if (c !== chars[0]) return false;
  return true;
}

function isTableSeparator(line: string): boolean {
  const t = trim(line);
  return t.includes('-') && /^[|\-: ]*$/.test(t);
}

function cells(line: string): string[] {
  let t = trim(line);
  if (t.startsWith('|')) t = t.slice(1);
  if (t.endsWith('|')) t = t.slice(0, -1);
  return t.split('|').map(trim);
}

const isFence = (t: string) => t.startsWith('```') || t.startsWith('~~~');

const DIGITS = /^\p{N}+/u;

/** A list item line (MarkdownParser.listItem), or null. */
export function listItem(line: string): MDListItem | null {
  let indent = 0;
  while (indent < line.length && (line[indent] === ' ' || line[indent] === '\t')) indent++;
  const t = line.slice(indent);
  let marker: string;
  let rest: string;
  if (t.length > 1 && '-*+'.includes(t[0]) && t[1] === ' ') {
    marker = '•';
    rest = t.slice(2);
  } else {
    const digits = DIGITS.exec(t)?.[0] ?? '';
    // Characters, as Swift counts them.
    const count = [...digits].length;
    if (!count || count >= 4) return null;
    const after = t.slice(digits.length);
    if ((after[0] !== '.' && after[0] !== ')') || after[1] !== ' ') return null;
    marker = digits + '.';
    rest = after.slice(2);
  }
  let checked: boolean | undefined;
  if (rest.startsWith('[ ] ')) {
    checked = false;
    rest = rest.slice(4);
  } else if (rest.startsWith('[x] ') || rest.startsWith('[X] ')) {
    checked = true;
    rest = rest.slice(4);
  }
  const item: MDListItem = { indent: Math.floor(indent / 2), marker, text: rest };
  if (checked !== undefined) item.checked = checked;
  return item;
}

// Codex emits a standalone browser activity marker. Keep examples, partial
// markers and unknown attributes literal. The decoded title is plain text.
function browserTitle(line: string): string | undefined {
  if (!line.startsWith('::browser-complete{')) return;
  const match = /^::browser-complete\{\s*title\s*=\s*(".*")\s*\}$/.exec(line);
  if (!match) return;
  try {
    const title: string = JSON.parse(match[1]);
    return title.trim() || undefined;
  } catch {
    return;
  }
}

/** The blocks of a Markdown text, in order, each with its first line (MarkdownParser.parse). */
export function parseBlocks(text: string): MDParsed[] {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const blocks: MDParsed[] = [];
  let para: string[] = [];
  let paraLine = 0;
  const flush = () => {
    if (para.length) blocks.push({ t: 'p', text: para.join('\n'), line: paraLine });
    para = [];
  };
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const t = trim(line);
    const start = i;
    if (isFence(t)) {
      flush();
      const fence = t.slice(0, 3);
      const lang = trim(t.slice(3));
      // Strip the list prefix, never the command's own indentation or trailing spaces.
      const prefix = blocks.at(-1)?.t === 'list' ? line.slice(0, line.indexOf(fence)) : '';
      const code: string[] = [];
      i++;
      while (i < lines.length && !trim(lines[i]).startsWith(fence)) {
        const body = lines[i++];
        code.push(prefix && body.startsWith(prefix) ? body.slice(prefix.length) : body);
      }
      i++;
      blocks.push({ t: 'code', lang, text: code.join('\n'), line: start });
      continue;
    }
    if (!t) {
      flush();
      i++;
      continue;
    }
    const title = browserTitle(t);
    if (title) {
      flush();
      blocks.push({ t: 'browser', title, line: start });
      i++;
      continue;
    }
    const h = heading(t);
    if (h) {
      flush();
      blocks.push({ t: 'h', level: h.level, text: h.text, line: start });
      i++;
      continue;
    }
    if (isRule(t)) {
      flush();
      blocks.push({ t: 'hr', line: start });
      i++;
      continue;
    }
    if (t.startsWith('>')) {
      flush();
      const q: string[] = [];
      while (i < lines.length) {
        const l = trim(lines[i]);
        if (!l.startsWith('>')) break;
        q.push(trim(l.slice(1)));
        i++;
      }
      blocks.push({ t: 'quote', text: q.join('\n'), line: start });
      continue;
    }
    if (t.startsWith('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      flush();
      const rows = [cells(t)];
      i += 2;
      while (i < lines.length) {
        const l = trim(lines[i]);
        if (!l.startsWith('|')) break;
        rows.push(cells(l));
        i++;
      }
      blocks.push({ t: 'table', rows, line: start });
      continue;
    }
    if (listItem(line)) {
      flush();
      const items: MDListItem[] = [];
      while (i < lines.length) {
        const item = listItem(lines[i]);
        if (item) {
          items.push(item);
          i++;
        } else {
          const next = trim(lines[i]);
          // Let the block parser consume the entire fence, including blank lines.
          if (!next || isFence(next) || !(lines[i].startsWith('  ') || lines[i].startsWith('\t'))) break;
          items[items.length - 1].text += '\n' + next;
          i++;
        }
      }
      blocks.push({ t: 'list', items, line: start });
      continue;
    }
    if (!para.length) paraLine = i;
    para.push(line);
    i++;
  }
  flush();
  return blocks;
}

/**
 * Where the still-open part of a streaming text starts (a character offset):
 * every block before it is final whatever text follows. The last line may be
 * incomplete, and a table's header looks one line ahead, so a block starting
 * on either of the last two lines can still change kind and be absorbed by
 * the block before it: that one stays open too.
 */
export function stableCut(text: string): number {
  return splitOpen(text).cut;
}

/**
 * One parse of a streaming text, split at `stableCut`: the final blocks
 * before the cut, and the open ones after it (the same blocks a parse of
 * the text after the cut gives).
 */
export function splitOpen(text: string): { cut: number; done: MDParsed[]; open: MDParsed[] } {
  const blocks = parseBlocks(text);
  if (blocks.length < 2) return { cut: 0, done: [], open: blocks };
  const lines = text.split('\n');
  const last = lines.length - 1;
  let k = blocks.length - 1;
  for (let j = 0; j < blocks.length; j++) {
    if (blocks[j].line >= last - 1) {
      k = j - 1;
      break;
    }
  }
  // Re-parsing a list's indented fence without its list would change the copied code.
  if (k > 0 && blocks[k].t === 'code' && blocks[k - 1].t === 'list' && /^\s/.test(lines[blocks[k].line])) k--;
  if (k <= 0) return { cut: 0, done: [], open: blocks };
  const line = blocks[k].line;
  let off = 0;
  for (let n = 0; n < line; n++) off += lines[n].length + 1;
  return { cut: off, done: blocks.slice(0, k), open: blocks.slice(k) };
}

// ---- HTML -------------------------------------------------------------------------------

const ESC: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ESC[c]);

/** Inline Markdown (bold, italic, strikethrough, code, links) as HTML. */
export function inlineHtml(s: string): string {
  if (!s) return '';
  // Remembered (as the Swift client's inline cache): a streaming message renders its open blocks again for every chunk.
  const hit = inlineCache.get(s);
  if (hit !== undefined) return hit;
  const html = md.renderInline(s);
  if (s.length < 20_000) {
    if (inlineCache.size >= 2000) inlineCache.clear();
    inlineCache.set(s, html);
  }
  return html;
}

const inlineCache = new Map<string, string>();

const sym = (name: string) => `<span class="sym i-${name.replace(/\./g, '-')}"></span>`;

function listHtml(items: MDListItem[]): string {
  let html = '<div class="list">';
  for (const it of items) {
    const wide = it.marker.length > 1 || it.checked !== undefined;
    const marker = it.checked === undefined ? it.marker : it.checked ? '☑' : '☐';
    html += `<div class="li${wide ? ' wide' : ''}${it.checked ? ' done' : ''}" style="--lvl:${it.indent}"><span class="mk">${esc(marker)}</span><span class="lt">${inlineHtml(it.text)}</span></div>`;
  }
  return html + '</div>';
}

function tableHtml(rows: string[][]): string {
  const cols = rows.reduce((n, r) => Math.max(n, r.length), 0);
  let html = '<div class="tbl"><table>';
  rows.forEach((r, ri) => {
    html += `<tr class="${ri === 0 ? 'th' : ri % 2 === 0 ? 'tr-alt' : 'tr-row'}">`;
    for (let c = 0; c < cols; c++) html += `<td>${inlineHtml(r[c] ?? '')}</td>`;
    html += '</tr>';
  });
  return html + '</table></div>';
}

/** A code block (CodeBlockView): header with the language and Copy, then the code, scrolling sideways. */
export function codeHtml(lang: string, code: string): string {
  return `<div class="code"><div class="code-hdr">${sym('chevron.left.forwardslash.chevron.right')}<span class="lang">${esc(lang || 'code')}</span>` +
    `<span class="sp"></span><span class="md-copy" data-act="copy" title="${esc(tr('Copy code'))}">${sym('doc.on.doc')}<span class="cl">${esc(tr('Copy'))}</span></span></div>` +
    `<pre>${esc(code)}</pre></div>`;
}

function blockHtml(b: MDBlock): string {
  switch (b.t) {
    case 'p': return `<p>${inlineHtml(b.text)}</p>`;
    case 'h': {
      const l = Math.min(b.level, 4);
      return `<h${b.level} class="h${l}">${inlineHtml(b.text)}</h${b.level}>`;
    }
    case 'list': return listHtml(b.items);
    case 'code': return codeHtml(b.lang, b.text);
    case 'browser': return `<div class="browser-complete">${sym('globe')}<span>${esc(b.title)}</span></div>`;
    case 'quote': return `<blockquote>${inlineHtml(b.text)}</blockquote>`;
    case 'table': return tableHtml(b.rows);
    case 'hr': return '<hr>';
  }
}

const isFlow = (b: MDBlock) => b.t === 'p' || b.t === 'h' || b.t === 'list';

/** Blocks as HTML: consecutive paragraphs, headings and lists in one `.flow` run. */
export function renderBlocks(blocks: readonly MDBlock[]): string {
  let html = '';
  let inFlow = false;
  for (const b of blocks) {
    const f = isFlow(b);
    if (f && !inFlow) html += '<div class="flow">';
    else if (!f && inFlow) html += '</div>';
    inFlow = f;
    html += blockHtml(b);
  }
  if (inFlow) html += '</div>';
  return html;
}

export function renderMarkdown(src: string): string {
  return renderBlocks(parseBlocks(src));
}

/** Parsed once (the worker), rendered and estimated from the same blocks. */
export function parseMarkdown(src: string): MDParsed[] {
  return parseBlocks(src);
}

export const renderTokens = renderBlocks;

// ---- height estimate -----------------------------------------------------------------------

/** Text metrics of the estimate (the default text size; real heights come from layout). */
const E = { line: 22, charW: 7.3, cjkW: 14.5, code: 19, callout: 13.5 / 14.5 };
const CJK_RE = /[\u2e80-\u9fff\uac00-\ud7af\uff00-\uffef\u3000-\u303f]/g;

function textWidth(s: string): number {
  const cjk = (s.match(CJK_RE) || []).length;
  return (s.length - cjk) * E.charW + cjk * E.cjkW;
}

function lines(s: string, width: number, scale = 1): number {
  let n = 0;
  for (const part of s.split('\n')) n += Math.max(1, Math.ceil((textWidth(part) * scale) / Math.max(40, width)));
  return n;
}

/** Height estimate of rendered blocks at a column width, before the row is laid out. */
export function estimateBlocks(blocks: readonly MDBlock[], width: number): number {
  const size = 14.5;
  let h = 0;
  let prevFlow = false;
  blocks.forEach((b, i) => {
    if (i > 0) h += size * 0.75;
    switch (b.t) {
      case 'p':
        h += lines(b.text, width) * E.line;
        break;
      case 'h': {
        const scale = b.level === 1 ? 1.55 : b.level === 2 ? 1.32 : b.level === 3 ? 1.15 : 1.03;
        h += lines(b.text, width, scale) * Math.round(E.line * scale) + (prevFlow ? size * (b.level <= 2 ? 0.6 : 0.3) : 0) - size * 0.3;
        break;
      }
      case 'list':
        for (const it of b.items) h += lines(it.text, width - it.indent * 20 - 24) * E.line + size * 0.4;
        h -= size * 0.4;
        break;
      case 'code':
        h += 29 + b.text.split('\n').length * E.code + 22;
        break;
      case 'browser':
        h += lines(b.title, width - 22) * E.line;
        break;
      case 'quote':
        h += lines(b.text, width - 28) * E.line + 18;
        break;
      case 'table': {
        const cols = Math.max(1, b.rows.reduce((n, r) => Math.max(n, r.length), 0));
        const colW = width / cols - 24;
        for (const r of b.rows) h += Math.max(1, ...r.map((c) => lines(c, colW, E.callout))) * 19 + 15;
        break;
      }
      case 'hr':
        h += 1 + size * 0.8;
        break;
    }
    prevFlow = isFlow(b);
  });
  return Math.round(h);
}
