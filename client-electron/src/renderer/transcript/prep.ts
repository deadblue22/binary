// Row preparation, run in the transcript worker (and for the streaming row
// on the main thread): Markdown to HTML (parsed once per row), one-line
// summaries, and a height estimate for rows not laid out yet. Heavy text
// (HTML, tool input and result, thinking) goes in `body`, which the worker
// packs into one transferable buffer per batch.

import MarkdownIt from 'markdown-it';
import { tr } from '../../shared/i18n.ts';
import type { Item } from './items.ts';
import { monoSummary, toolIcon, toolSummary, toolTint, toolTitle } from './tool-info.ts';

export const md = new MarkdownIt({ html: false, linkify: false, typographer: false });

/** Layout constants; they must match transcript.css. */
export const L = {
  textLine: 22, // 14.5 px body, 22 px line
  codeLine: 19, // 13 px monospace
  lineRow: 24, // collapsed tool / thinking / system / result line
  gapTight: 2, // between consecutive collapsed tool/thinking lines
  gap: 16,
  textCharW: 7.3, // average advance of the 14.5 px system font, Latin text
  cjkCharW: 14.5,
  codeCharW: 7.8,
  bubblePadY: 22, // 11 + 11
  bubblePadX: 32, // 15 + 15 + borders
  bubbleSpace: 48, // the bubble leaves at least this much on its left
  userTop: 4,
  userTime: 20, // 6 px spacing + 14 px line of the time under the bubble
  paraGap: 10,
};

export const KIND = { user: 0, assistant: 1, thinking: 2, tool: 3, system: 4, result: 5 } as const;
export type Kind = (typeof KIND)[keyof typeof KIND];

/** Tool row status. */
export const ST = { ok: 0, err: 1, pending: 2 } as const;

/** Everything about a row except its heavy text. */
export interface RowMeta {
  k: Kind;
  /** Stable id (entry uuid, or uuid-blockIndex). */
  id: string;
  est: number;
  /** One-line text of collapsed rows. */
  line?: string;
  /** Tools: title, icon, tint, status, mono summary. */
  name?: string;
  icon?: string;
  tint?: string;
  status?: number;
  mono?: boolean;
  /** System rows: a modifier class (error, dim, center, left). */
  cls?: string;
  /** Whether a collapsed line opens into a card. */
  open?: boolean;
  /** Assistant text: the API message it belongs to (ends a stream showing it). */
  msg?: string;
  /** User rows: time under the bubble, image count. */
  time?: string;
  images?: number;
  /** User rows: each image's server key (null when the server gave none), for its app://app/image/… URL. */
  imageKeys?: (string | null)[];
}

export interface PreparedRow {
  meta: RowMeta;
  body: string;
}

const ESC: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => ESC[c]);

const CJK_RE = /[\u2e80-\u9fff\uac00-\ud7af\uff00-\uffef\u3000-\u303f]/g;

function textWidth(s: string): number {
  const cjk = (s.match(CJK_RE) || []).length;
  return (s.length - cjk) * L.textCharW + cjk * L.cjkCharW;
}

function wrapLines(s: string, width: number): number {
  if (!s) return 1;
  let lines = 0;
  for (const part of s.split('\n')) lines += Math.max(1, Math.ceil(textWidth(part) / width));
  return lines;
}

type Token = ReturnType<typeof md.parse>[number];

/** Height estimate of rendered Markdown from markdown-it's block tokens. */
export function estimateMarkdown(tokens: Token[], width: number): number {
  let h = 0;
  let indent = 0;
  let blocks = 0;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    switch (t.type) {
      case 'bullet_list_open':
      case 'ordered_list_open':
        indent += 24;
        if (t.level === 0) blocks++;
        break;
      case 'bullet_list_close':
      case 'ordered_list_close':
        indent -= 24;
        break;
      case 'blockquote_open':
        indent += 14;
        if (t.level === 0) blocks++;
        break;
      case 'blockquote_close':
        indent -= 14;
        break;
      case 'heading_open': {
        const lvl = Number(t.tag.slice(1));
        const lh = lvl === 1 ? 30 : lvl === 2 ? 26 : 23;
        const scale = lvl === 1 ? 1.55 : lvl === 2 ? 1.32 : 1.15;
        const text = tokens[i + 1]?.content ?? '';
        h += Math.max(1, Math.ceil((textWidth(text) * scale) / Math.max(40, width - indent))) * lh + 6;
        blocks++;
        break;
      }
      case 'paragraph_open': {
        const text = tokens[i + 1]?.content ?? '';
        h += wrapLines(text, Math.max(40, width - indent)) * L.textLine;
        if (t.level === 0) blocks++;
        else h += 2;
        break;
      }
      case 'fence':
      case 'code_block': {
        const lines = t.content.replace(/\n$/, '').split('\n').length;
        h += lines * L.codeLine + 18;
        if (t.level === 0) blocks++;
        break;
      }
      case 'table_open': {
        let j = i + 1;
        let cols = 0;
        while (j < tokens.length && tokens[j].type !== 'tr_close') {
          if (tokens[j].type === 'th_open') cols++;
          j++;
        }
        const colW = (width - indent) / Math.max(1, cols) - 16;
        let rowLines = 0;
        for (; j < tokens.length && tokens[j].type !== 'table_close'; j++) {
          if (tokens[j].type === 'tr_open') rowLines = 1;
          else if (tokens[j].type === 'inline') rowLines = Math.max(rowLines, wrapLines(tokens[j].content, Math.max(20, colW)));
          else if (tokens[j].type === 'tr_close') h += rowLines * L.textLine + 9;
        }
        h += 10;
        i = j;
        blocks++;
        break;
      }
      case 'hr':
        h += 25;
        blocks++;
        break;
    }
  }
  return Math.round(h + Math.max(0, blocks - 1) * L.paraGap);
}

export function estimateUser(text: string, colWidth: number, hasTime: boolean, images = 0): number {
  const inner = colWidth - L.bubbleSpace - L.bubblePadX;
  // Image strip: 240 tall for one image, 150 for several, 6 above the bubble.
  const strip = images ? (images === 1 ? 240 : 150) + 6 : 0;
  return L.userTop + strip + (text ? wrapLines(text, inner) * L.textLine + L.bubblePadY : 0) + (hasTime ? L.userTime : 0);
}

function short(s: string, n = 240): string {
  const nl = s.indexOf('\n');
  if (nl >= 0) s = s.slice(0, nl) + ' …';
  return s.length > n ? s.slice(0, n) + '…' : s;
}

const squash = (s: string) => s.split(/\s+/).filter(Boolean).join(' ');

/** "14:05" today, "Oct 18, 14:05" otherwise (Format.clock). */
export function clock(wire: string | undefined, now = new Date()): string | undefined {
  if (!wire) return undefined;
  const d = new Date(wire);
  if (Number.isNaN(d.getTime())) return undefined;
  const hm = d.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: false });
  if (d.toDateString() === now.toDateString()) return hm;
  return `${d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}, ${hm}`;
}

/** "5.0s", "2m5s" (Format.duration). */
export function duration(ms: number | undefined): string | undefined {
  if (!ms || ms <= 0) return undefined;
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(1)}s`;
  return `${Math.floor(s / 60)}m${Math.floor(s) % 60}s`;
}

export function cost(usd: number | undefined): string | undefined {
  if (!usd || usd <= 0) return undefined;
  return usd < 0.01 ? `$${usd.toFixed(4)}` : `$${usd.toFixed(2)}`;
}

/** The tool's input as readable monospace text, per tool (ToolInputView). */
export function toolInputHtml(name: string, input: unknown): string {
  const o = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const s = (k: string) => (typeof o[k] === 'string' ? (o[k] as string) : '');
  const box = (text: string, cls = '') => `<pre class="box${cls ? ' ' + cls : ''}">${esc(text)}</pre>`;
  const diff = (oldS: string, newS: string) =>
    (oldS ? box(oldS.split('\n').map((l) => '- ' + l).join('\n'), 'del') : '') + box(newS.split('\n').map((l) => '+ ' + l).join('\n'), 'add');
  const path = (p: string) => `<div class="path">${esc(p)}</div>`;
  switch (name) {
    case 'Bash':
      return box('$ ' + s('command'));
    case 'Edit':
      return path(s('file_path')) + diff(s('old_string'), s('new_string'));
    case 'MultiEdit': {
      const edits = Array.isArray(o.edits) ? (o.edits as Record<string, string>[]) : [];
      return path(s('file_path')) + edits.map((e) => diff(e.old_string ?? '', e.new_string ?? '')).join('');
    }
    case 'Write':
      return path(s('file_path')) + box(s('content'), 'add');
    case 'Read':
      return path(s('file_path'));
    case 'TodoWrite': {
      const todos = Array.isArray(o.todos) ? (o.todos as { content?: string; status?: string }[]) : [];
      return `<ul class="todos">${todos
        .map((t) => `<li class="${esc(t.status ?? '')}">${t.status === 'completed' ? '☑' : t.status === 'in_progress' ? '◐' : '☐'} ${esc(t.content ?? '')}</li>`)
        .join('')}</ul>`;
    }
    case 'Task':
    case 'Agent':
      return (s('subagent_type') ? `<div class="label">${esc(tr('Subagent: {0}', s('subagent_type')))}</div>` : '') + `<div class="md">${md.render(s('prompt'))}</div>`;
    case 'ExitPlanMode':
      return `<div class="md">${md.render(s('plan'))}</div>`;
    default: {
      const lines: string[] = [];
      for (const [k, v] of Object.entries(o)) {
        if (typeof v === 'string') lines.push(v.includes('\n') ? `${k}:\n${v}` : `${k}: ${v}`);
        else lines.push(`${k}: ${JSON.stringify(v)}`);
      }
      return box(typeof input === 'string' ? input : lines.join('\n'));
    }
  }
}

const SYSTEM_ICON: Record<string, string> = {
  compact_boundary: 'compress',
  interrupted: 'stop',
  local_command: 'terminal',
  api_error: 'warn',
  task_notification: 'bell',
  app_event: 'app',
  binary_restart: 'restart',
  compact_summary: 'compress',
};

/** Prepares one item for the view. `cwd` and `home` shorten paths in summaries. */
export function prepareItem(it: Item, colWidth: number, ctx: { cwd?: string; home?: string } = {}): PreparedRow {
  switch (it.kind) {
    case 'user': {
      const time = clock(it.time);
      const text = it.text.trim();
      return {
        meta: {
          k: KIND.user, id: it.id, est: estimateUser(text, colWidth, !!time, it.images.length), time, images: it.images.length,
          ...(it.images.length && { imageKeys: it.images }),
        },
        body: esc(text),
      };
    }
    case 'assistant': {
      const tokens = md.parse(it.text, {});
      return { meta: { k: KIND.assistant, id: it.id, est: estimateMarkdown(tokens, colWidth), msg: it.messageId }, body: md.renderer.render(tokens, md.options, {}) };
    }
    case 'thinking':
      return { meta: { k: KIND.thinking, id: it.id, est: L.lineRow, line: short(squash(it.text), 200), open: true, msg: it.messageId }, body: esc(it.text.trim()) };
    case 'tool': {
      const name = it.use.name ?? '';
      const r = it.result;
      const status = r == null ? ST.pending : r.isError ? ST.err : ST.ok;
      const input = it.orphan ? '' : toolInputHtml(name, it.use.input);
      const result = r == null
        ? ''
        : `<div class="label${r.isError ? ' err' : ''}">${esc(r.isError ? tr('Error') : tr('Result'))}</div>` +
          `<pre class="box result${r.isError ? ' err' : ''}">${esc((r.text ?? '') + (r.truncated ? tr('\n… (truncated)') : ''))}</pre>`;
      return {
        meta: {
          k: KIND.tool, id: it.id, est: L.lineRow, name: toolTitle(name), icon: toolIcon(name), tint: toolTint(name), status,
          line: short(squash(toolSummary(name, it.use.input, ctx.cwd, ctx.home))), mono: monoSummary(name), open: true, msg: it.messageId,
        },
        body: input + '\u0000' + result,
      };
    }
    case 'system': {
      const t = it.text.trim();
      // Notifications: the first line is a summary, the rest (after a blank line) a Markdown body.
      const cut = t.indexOf('\n\n');
      const card = it.subtype === 'task_notification' || it.subtype === 'app_event' || it.subtype === 'binary_restart' || it.subtype === 'compact_summary';
      let line = cut >= 0 ? t.slice(0, cut) : t.split('\n')[0];
      let rest = cut >= 0 ? t.slice(cut + 2).trim() : t.split('\n').slice(1).join('\n').trim();
      if (it.subtype === 'compact_summary') {
        line = tr('Conversation summary (continued after compaction)');
        rest = t;
      }
      const cls = [it.isError ? 'error' : '', it.subtype === 'app_event' || it.subtype === 'binary_restart' ? 'dim' : '', !card && it.subtype !== 'local_command' ? 'center' : '', card ? 'card' : '']
        .filter(Boolean).join(' ');
      return {
        meta: { k: KIND.system, id: it.id, est: L.lineRow, line: squash(line), icon: it.isError ? 'error' : SYSTEM_ICON[it.subtype] ?? 'info', cls, open: !!rest },
        body: rest ? (card ? md.render(rest) : `<div class="plain">${esc(rest)}</div>`) : '',
      };
    }
    case 'result': {
      const e = it.entry;
      if (e.isError && e.text) return { meta: { k: KIND.result, id: it.id, est: L.lineRow, line: squash(e.text), cls: 'error', open: false }, body: '' };
      const c = cost(e.costUsd);
      const parts = [duration(e.durationMs), c ? tr('total ') + c : undefined].filter(Boolean);
      return { meta: { k: KIND.result, id: it.id, est: L.lineRow, line: parts.join(' · ') }, body: '' };
    }
  }
}
