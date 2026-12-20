// Row preparation, run in the transcript worker: Markdown to HTML (parsed
// once per row), one-line summaries, and a height estimate for rows not laid
// out yet. Heavy text goes in `body`, which the worker packs into one
// transferable buffer per batch:
//   user       the trimmed message text (set as textContent, never HTML)
//   assistant  rendered Markdown
//   thinking   the trimmed text
//   tool       JSON {input, result}: the card body is built from it on the
//              main thread when the row opens (tools/registry.ts)
//   system     rendered Markdown of a notification's body, or a pill's text
//   result     nothing

import { tr } from '../../shared/i18n.ts';
import { cost, duration } from '../ui/format.ts';
import { esc } from '../ui/html.ts';
import type { Item } from './items.ts';
import { parseMarkdown, renderMarkdown, renderTokens, type MarkdownToken } from './markdown.ts';
import { toolInputHtml as renderToolInput } from './tools/registry.ts';
import { lineSummary, monoSummary, toolIcon, toolSummary, toolTint, toolTitle } from './tool-info.ts';

export { esc };
export { md } from './markdown.ts';

/**
 * A call's input as a tool card shows it (tools/registry.ts), for views
 * outside the transcript (permission cards): put it in an element with the
 * class `tool-input`, which brings its styles.
 */
export function toolInputHtml(name: string, input: unknown, cwd?: string, home?: string): string {
  return renderToolInput({ name, input, cwd, home });
}

/** Layout constants of the estimates; the real heights come from layout (transcript.css). */
export const L = {
  textLine: 22, // 14.5 px body on 22 px lines (Theme lineSpacing 0.8)
  codeLine: 19, // 13 px monospace
  lineRow: 21, // a collapsed tool / thinking line (NativeLine.height at 14.5 pt)
  textCharW: 7.3, // average advance of the 14.5 px system font, Latin text
  cjkCharW: 14.5,
  bubblePadY: 24, // 11 + 11 + borders
  bubblePadX: 32, // 15 + 15 + borders
  bubbleSpace: 48, // the bubble leaves at least this much on its left
  userTop: 4,
  userTime: 19, // 6 px spacing + 13 px line of the time under the bubble
  paraGap: 10,
};

/** A user message longer than this shows its start and "Show all" (UserMessageView). */
export const LONG_TEXT = 1600;

export const KIND = { user: 0, assistant: 1, thinking: 2, tool: 3, system: 4, result: 5 } as const;
export type Kind = (typeof KIND)[keyof typeof KIND];

/** Tool row status. */
export const ST = { ok: 0, err: 1, pending: 2 } as const;

/** System row variants (SystemRow). */
export type SystemVariant = 'task' | 'event' | 'restart' | 'summary' | 'pill';

/** Everything about a row except its heavy text. */
export interface RowMeta {
  k: Kind;
  /** Stable id (entry uuid, or uuid-blockIndex). */
  id: string;
  est: number;
  /** Tools: the summary; system: a notification's summary; result: the text. */
  line?: string;
  /** Tools: the tool's name as sent (the card registry's key), title, icon (SF Symbol name), tint, status. */
  tool?: string;
  name?: string;
  icon?: string;
  tint?: string;
  status?: number;
  mono?: boolean;
  /** TodoWrite: never collapsed, always a card with its list. */
  card?: boolean;
  /** Whether the row opens (a card, a notification body, a summary). */
  open?: boolean;
  /** Assistant text, thinking, tool calls: the API message (ends a stream showing it). */
  msg?: string;
  /** User rows: the wire time, image keys, a text longer than LONG_TEXT. */
  time?: string;
  images?: (string | null)[];
  long?: boolean;
  /** System rows. */
  v?: SystemVariant;
  err?: boolean;
  /** task_notification: the task whose output "View output" opens. */
  task?: string;
  /** local_command pills sit on the left. */
  left?: boolean;
  /** Result rows: nothing to draw (no duration, no cost). */
  empty?: boolean;
}

export interface PreparedRow {
  meta: RowMeta;
  body: string;
}

/** A tool row's body as prepared below. */
export interface ToolBody {
  input?: unknown;
  result: { text: string; isError: boolean; truncated: boolean } | null;
}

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

/** Height estimate of rendered Markdown from markdown-it's block tokens. */
export function estimateMarkdown(tokens: MarkdownToken[], width: number): number {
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

/** Height estimate of a user row (UserMessageView), collapsed. */
export function estimateUser(text: string, colWidth: number, hasTime: boolean, images = 0): number {
  const inner = colWidth - L.bubbleSpace - L.bubblePadX;
  const long = text.length > LONG_TEXT;
  const shown = long ? text.slice(0, LONG_TEXT) : text;
  let h = L.userTop;
  if (images) h += (images === 1 ? 240 : 150) + 6;
  if (text) h += wrapLines(shown, inner) * L.textLine + L.bubblePadY + (long ? 8 + 22 : 0);
  if (hasTime) h += (text || images ? 6 : 0) + 13;
  return Math.round(h);
}

function firstLines(s: string, width: number, max: number): number {
  return Math.min(max, wrapLines(s, width));
}

/** Splits a notification into its summary and body (TaskNotificationRow.parts). */
export function notificationParts(text: string): { summary: string; body: string } {
  const t = text.trim();
  const cut = t.indexOf('\n\n');
  if (cut < 0) {
    const nl = t.indexOf('\n');
    return nl < 0 ? { summary: t, body: '' } : { summary: t.slice(0, nl), body: t.slice(nl + 1) };
  }
  return { summary: t.slice(0, cut), body: t.slice(cut + 2).trim() };
}

/** The icon of an app_event row, by its event (SystemRow.eventIcon). */
export function eventIcon(event: string | undefined): string {
  switch (event) {
    case 'side-sessions-event': return 'rectangle.stack';
    case 'cross-session-message': return 'bubble.left.and.text.bubble.right';
    case 'ci-monitor-event': return 'checkmark.seal';
    case 'scheduled-task': return 'clock';
    default: return 'app.badge';
  }
}

/** The icon of a system pill, by its subtype. */
export function pillIcon(subtype: string): string {
  switch (subtype) {
    case 'compact_boundary': return 'arrow.down.right.and.arrow.up.left';
    case 'interrupted': return 'stop.circle';
    case 'local_command': return 'terminal';
    case 'api_error': return 'exclamationmark.triangle';
    default: return 'info.circle';
  }
}

/** Prepares one item for the view. `cwd` and `home` shorten paths in summaries. */
export function prepareItem(it: Item, colWidth: number, ctx: { cwd?: string; home?: string } = {}): PreparedRow {
  switch (it.kind) {
    case 'user': {
      const text = it.text.trim();
      return {
        meta: {
          k: KIND.user, id: it.id, est: estimateUser(text, colWidth, !!it.time, it.images.length),
          time: it.time, images: it.images.length ? it.images : undefined, long: text.length > LONG_TEXT || undefined,
        },
        body: text,
      };
    }
    case 'assistant': {
      const tokens = parseMarkdown(it.text);
      return { meta: { k: KIND.assistant, id: it.id, est: estimateMarkdown(tokens, colWidth), msg: it.messageId }, body: renderTokens(tokens) };
    }
    case 'thinking':
      return { meta: { k: KIND.thinking, id: it.id, est: L.lineRow, open: true, msg: it.messageId }, body: it.text.trim() };
    case 'tool': {
      const name = it.use.name ?? tr('Tool');
      const r = it.result;
      const status = r == null ? ST.pending : r.isError ? ST.err : ST.ok;
      const card = name === 'TodoWrite';
      const body: ToolBody = {
        input: it.orphan ? undefined : it.use.input,
        result: r == null ? null : { text: r.text ?? '', isError: !!r.isError, truncated: !!r.truncated },
      };
      const todos = card ? ((it.use.input as { todos?: unknown[] } | undefined)?.todos?.length ?? 0) : 0;
      return {
        meta: {
          k: KIND.tool, id: it.id, est: card ? 44 + todos * 26 : L.lineRow, tool: name, name: toolTitle(name), icon: toolIcon(name),
          tint: toolTint(name), status, line: lineSummary(toolSummary(name, it.use.input, ctx.cwd, ctx.home)),
          mono: monoSummary(name) || undefined, open: true, card: card || undefined, msg: it.messageId,
        },
        body: JSON.stringify(body),
      };
    }
    case 'system': {
      const text = it.text;
      const width = Math.max(100, colWidth - 60);
      switch (it.subtype) {
        case 'task_notification':
        case 'app_event':
        case 'binary_restart': {
          const v: SystemVariant = it.subtype === 'task_notification' ? 'task' : it.subtype === 'app_event' ? 'event' : 'restart';
          const err = v !== 'restart' && it.isError;
          const p = notificationParts(text);
          const icon = err ? 'exclamationmark.octagon' : v === 'task' ? 'bell' : v === 'event' ? eventIcon(it.event) : 'arrow.clockwise.circle';
          const lines = firstLines(p.summary, width, p.body ? 1 : 2);
          return {
            meta: {
              k: KIND.system, id: it.id, est: Math.round(Math.max(24.5, lines * 18) + 16), v, line: p.summary, icon,
              err: err || undefined, open: !!p.body || undefined, task: v === 'task' ? it.outputTaskId : undefined,
            },
            body: p.body ? renderMarkdown(p.body) : '',
          };
        }
        case 'compact_summary':
          return { meta: { k: KIND.system, id: it.id, est: 24, v: 'summary', icon: 'rectangle.compress.vertical', open: true }, body: renderMarkdown(text) };
        default:
          return {
            meta: {
              k: KIND.system, id: it.id, est: 10 + firstLines(text, width, 4) * 15, v: 'pill', icon: pillIcon(it.subtype),
              err: it.isError || undefined, left: it.subtype === 'local_command' || undefined,
            },
            body: text,
          };
      }
    }
    case 'result': {
      const e = it.entry;
      if (e.isError && e.text) {
        return { meta: { k: KIND.result, id: it.id, est: firstLines(e.text, colWidth - 20, 50) * 15, line: e.text, err: true }, body: '' };
      }
      const c = cost(e.costUsd);
      const parts = [duration(e.durationMs), c ? tr('total ') + c : undefined].filter(Boolean);
      if (!parts.length) return { meta: { k: KIND.result, id: it.id, est: 0, empty: true }, body: '' };
      return { meta: { k: KIND.result, id: it.id, est: 14, line: tr('Turn finished · ') + parts.join(' · ') }, body: '' };
    }
  }
}
