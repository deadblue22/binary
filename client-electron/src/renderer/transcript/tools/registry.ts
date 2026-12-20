// What an opened tool card shows (ToolCallView.swift: ToolDetail,
// ToolInputView). Plug-in point for the tool card package: register a
// renderer for a tool name with `registerToolInput`; it gets the call's input
// and returns the HTML of the input part of the card. The engine builds the
// card (header, separator, body padding, the result box) around it, on the
// main thread, when the row opens; nothing here runs for collapsed rows.
//
// The renderers below are the skeleton's first versions, kept so cards keep
// showing what they did until the per-tool package replaces them.

import { tr } from '../../../shared/i18n.ts';
import { path as formatPath } from '../../ui/format.ts';
import { esc } from '../../ui/html.ts';
import { prettyJSON } from '../items.ts';
import { renderMarkdown } from '../markdown.ts';
import type { ToolBody } from '../prep.ts';

export interface ToolInputContext {
  /** The tool's name as sent. */
  name: string;
  input: unknown;
  cwd?: string;
  /** The server's home folder (paths are shortened against it). */
  home?: string;
}

/** Returns the HTML of a call's input as the card shows it. */
export type ToolInputRenderer = (ctx: ToolInputContext) => string;

const renderers = new Map<string, ToolInputRenderer>();

export function registerToolInput(names: string | string[], render: ToolInputRenderer): void {
  for (const n of Array.isArray(names) ? names : [names]) renderers.set(n, render);
}

/** A monospaced box (MonoBox): `max` is the height cap at the default text size. */
export function monoBox(text: string, max = 260, tint?: 'danger' | 'success'): string {
  return `<pre class="box${tint ? ' ' + tint : ''}" style="max-height:${Math.round(max * 1.115)}px">${esc(text || ' ')}</pre>`;
}

export function detailLabel(text: string, danger = false): string {
  return `<div class="dlabel${danger ? ' err' : ''}">${esc(text)}</div>`;
}

const obj = (input: unknown) => (input && typeof input === 'object' ? (input as Record<string, unknown>) : {});
const str = (o: Record<string, unknown>, k: string) => (typeof o[k] === 'string' ? (o[k] as string) : '');
const prefixed = (s: string, p: string) => s.split('\n').map((l) => p + l).join('\n');

function pathLine(ctx: ToolInputContext): string {
  const p = str(obj(ctx.input), 'file_path');
  return `<div class="dpath"><span class="sym i-doc"></span><span>${esc(p ? formatPath(p, ctx.cwd, ctx.home) : '')}</span></div>`;
}

function diff(oldS: string, newS: string): string {
  return `<div class="diff">${oldS ? monoBox(prefixed(oldS, '- '), 180, 'danger') : ''}${monoBox(prefixed(newS, '+ '), 180, 'success')}</div>`;
}

/** The TodoWrite list (TodoList). */
export function todoListHtml(input: unknown): string {
  const todos = Array.isArray(obj(input).todos) ? (obj(input).todos as Record<string, unknown>[]) : [];
  return `<div class="todos">${todos
    .map((t) => {
      const status = typeof t.status === 'string' ? t.status : 'pending';
      const icon = status === 'completed' ? 'checkmark.circle.fill' : status === 'in_progress' ? 'circle.inset.filled' : 'circle';
      const text = status === 'in_progress' ? str(t, 'activeForm') || str(t, 'content') : str(t, 'content');
      return `<div class="todo ${esc(status)}"><span class="sym i-${icon.replace(/\./g, '-')}"></span><span>${esc(text)}</span></div>`;
    })
    .join('')}</div>`;
}

registerToolInput('Bash', (c) => monoBox('$ ' + str(obj(c.input), 'command'), 200));
registerToolInput('Edit', (c) => pathLine(c) + diff(str(obj(c.input), 'old_string'), str(obj(c.input), 'new_string')));
registerToolInput('MultiEdit', (c) => {
  const edits = Array.isArray(obj(c.input).edits) ? (obj(c.input).edits as Record<string, unknown>[]) : [];
  return pathLine(c) + edits.map((e) => diff(str(e, 'old_string'), str(e, 'new_string'))).join('');
});
registerToolInput('Write', (c) => pathLine(c) + monoBox(str(obj(c.input), 'content'), 240, 'success'));
registerToolInput('Read', (c) => pathLine(c));
registerToolInput('TodoWrite', (c) => todoListHtml(c.input));
registerToolInput(['Task', 'Agent'], (c) => {
  const t = str(obj(c.input), 'subagent_type');
  return (t ? detailLabel(tr('Subagent: {0}', t)) : '') + `<div class="md callout">${renderMarkdown(str(obj(c.input), 'prompt'))}</div>`;
});
registerToolInput('ExitPlanMode', (c) => `<div class="md">${renderMarkdown(str(obj(c.input), 'plan'))}</div>`);

/** The input part of a card: the registered renderer, else the input as pretty JSON. */
export function toolInputHtml(ctx: ToolInputContext): string {
  const r = renderers.get(ctx.name);
  if (r) return r(ctx);
  return monoBox(ctx.input === undefined ? '' : prettyJSON(ctx.input), 200);
}

/** The summary in an open card's header. */
export function toolHeaderSummary(line: string): string {
  return line;
}

export interface CardContext {
  expanded: boolean;
  cwd?: string;
  home?: string;
  /** A Task / Agent call has a subagent conversation to open. */
  subagent?: (input: unknown) => boolean;
}

/**
 * Everything below a card's header. Opened: "Open Subagent Conversation"
 * for Task / Agent calls with a known subagent, the input, then the RESULT or
 * ERROR box (at most 320 pt). TodoWrite closed: its list only.
 */
export function toolCardBodyHtml(name: string, tb: ToolBody, ctx: CardContext): string {
  if (!ctx.expanded) return `<div class="tool-input todo-only">${todoListHtml(tb.input)}</div>`;
  let html = '<div class="cbody">';
  if ((name === 'Task' || name === 'Agent') && ctx.subagent?.(tb.input)) {
    html += `<span class="btn secondary compact" data-act="subagent"><span class="sym i-person-2"></span><span>${esc(tr('Open Subagent Conversation'))}</span></span>`;
  }
  html += '<div class="detail tool-input">';
  if (tb.input !== undefined) html += toolInputHtml({ name, input: tb.input, cwd: ctx.cwd, home: ctx.home });
  const r = tb.result;
  if (r) {
    html += `<div class="dresult">${detailLabel(r.isError ? tr('Error') : tr('Result'), r.isError)}${monoBox(r.text + (r.truncated ? tr('\n… (truncated)') : ''), 320, r.isError ? 'danger' : undefined)}</div>`;
  }
  return html + '</div></div>';
}
