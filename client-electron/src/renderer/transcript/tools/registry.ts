// What an opened tool card shows (ToolCallView.swift: ToolDetail,
// ToolInputView, DiffView, TodoList, QuestionSummaryView, DetailLabel;
// Format.swift MonoBox). Plug-in point: `registerToolInput(name, render)`
// gives a tool's input its own HTML; anything unregistered shows its input
// as pretty JSON with sorted keys. The engine builds the card (header,
// separator, body padding) around `toolCardBodyHtml`, on the main thread,
// when the row opens; nothing here runs for collapsed rows. The same input
// HTML goes into permission cards (prep.ts toolInputHtml).
//
// Per tool (as the Swift client, with the Codex and Antigravity decisions
// marked; tool-info.ts has the icons, tints and summaries):
//   Bash                     `$ command`, at most 200
//   Read                     the path line only
//   Write                    path, the content (success tint, at most 240)
//   Edit                     path, a "- " box (danger; left out when old_string
//                            is empty) and a "+ " box (success), each at most
//                            180: not a line-level diff
//   MultiEdit                path, one such pair per edit
//   Task / Agent             "Subagent: type", the prompt as Markdown (callout)
//   TodoWrite                the list
//   AskUserQuestion,         each question: the header chip, the question,
//   ask_question             its options (square: multi-select, circle:
//                            single) with descriptions, and the answer
//   ExitPlanMode,            the plan as Markdown (EnterPlanMode, which has
//   EnterPlanMode            no plan, falls back to JSON)
//   fileChange (Codex)       each change's path line and its diff, at most
//                            240 (Swift: JSON)
//   run_command (Antigravity) `$ CommandLine`, at most 200 (Swift: JSON)
//   anything else            pretty JSON, at most 200 (NotebookEdit, Grep,
//                            Glob, WebFetch, WebSearch, webSearch, Skill,
//                            mcp__*, BashOutput, KillShell, Codex MCP calls)

import { tr } from '../../../shared/i18n.ts';
import { path as formatPath } from '../../ui/format.ts';
import { esc } from '../../ui/html.ts';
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

/**
 * A monospaced box (MonoBox): small mono text on the code color, or on the
 * tint at 10% with a 25% stroke; scrolls past `max` pt (times the text
 * size's scale).
 */
export function monoBox(text: string, max = 260, tint?: 'danger' | 'success'): string {
  return `<pre class="box${tint ? ' ' + tint : ''}" style="max-height:calc(${max}px * var(--scale, 1.115))">${esc(text || ' ')}</pre>`;
}

/** DetailLabel: small, semibold, uppercase, faint (or danger). */
export function detailLabel(text: string, danger = false): string {
  return `<div class="dlabel${danger ? ' err' : ''}">${esc(text)}</div>`;
}

const sym = (name: string) => `<span class="sym i-${name.replace(/\./g, '-')}"></span>`;

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const str = (o: Record<string, unknown>, k: string): string | undefined => (typeof o[k] === 'string' ? (o[k] as string) : undefined);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/**
 * JSON as Foundation's JSONEncoder writes it with prettyPrinted, sortedKeys
 * and withoutEscapingSlashes (JSONValue.pretty): two-space indent, `"key" : value`.
 */
export function prettyInput(v: unknown, indent = ''): string {
  if (v === undefined) return '{}';
  if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? 'null';
  const inner = indent + '  ';
  if (Array.isArray(v)) {
    if (!v.length) return '[]';
    return '[\n' + v.map((x) => inner + prettyInput(x, inner)).join(',\n') + '\n' + indent + ']';
  }
  const keys = Object.keys(v).filter((k) => (v as Record<string, unknown>)[k] !== undefined).sort();
  if (!keys.length) return '{}';
  return '{\n' + keys.map((k) => `${inner}${JSON.stringify(k)} : ${prettyInput((v as Record<string, unknown>)[k], inner)}`).join(',\n') + '\n' + indent + '}';
}

/** Every line with a prefix ("- " / "+ "), empty lines included. */
const prefixed = (s: string, p: string) => s.split('\n').map((l) => p + l).join('\n');

/** The path line (ToolInputView.path): the doc icon and the path, shortened against the session's folder and home. */
function pathLine(p: string | undefined, ctx: ToolInputContext): string {
  return `<div class="dpath">${sym('doc')}<span>${esc(p ? formatPath(p, ctx.cwd, ctx.home) : '')}</span></div>`;
}

/** DiffView: old text as "- " lines (left out when empty), new text as "+ " lines. Not a line-level diff. */
export function diffHtml(oldS: string, newS: string): string {
  return `<div class="diff">${oldS ? monoBox(prefixed(oldS, '- '), 180, 'danger') : ''}${monoBox(prefixed(newS, '+ '), 180, 'success')}</div>`;
}

const stack = (html: string) => `<div class="dstack">${html}</div>`;

/** The TodoWrite list (TodoList). */
export function todoListHtml(input: unknown): string {
  return `<div class="todos">${arr(obj(input).todos)
    .map((x) => {
      const t = obj(x);
      const status = str(t, 'status') ?? 'pending';
      const icon = status === 'completed' ? 'checkmark.circle.fill' : status === 'in_progress' ? 'circle.inset.filled' : 'circle';
      const text = status === 'in_progress' ? str(t, 'activeForm') ?? str(t, 'content') ?? '' : str(t, 'content') ?? '';
      return `<div class="todo ${esc(status)}">${sym(icon)}<span>${esc(text)}</span></div>`;
    })
    .join('')}</div>`;
}

/** AskUserQuestion's questions, options and answers (QuestionSummaryView); JSON when it has none. */
export function questionSummaryHtml(input: unknown): string {
  const o = obj(input);
  const qs = arr(o.questions);
  if (!qs.length) return monoBox(prettyInput(input), 200);
  const answers = obj(o.answers);
  let html = '<div class="questions">';
  for (const x of qs) {
    const q = obj(x);
    const multi = (typeof q.multiSelect === 'boolean' ? q.multiSelect : typeof q.is_multi_select === 'boolean' ? q.is_multi_select : false) as boolean;
    const prompt = str(q, 'question') ?? '';
    const answer = str(answers, prompt);
    const header = str(q, 'header');
    html += '<div class="q">';
    html += `<div class="qhead">${header !== undefined ? `<span class="k-chip" style="--k-tint: var(--warning)"><span class="k-chip-text">${esc(header)}</span></span>` : ''}<span class="qtext">${esc(prompt)}</span></div>`;
    for (const y of arr(q.options)) {
      const opt = obj(y);
      const label = str(opt, 'label') ?? (typeof y === 'string' ? y : '');
      const desc = str(opt, 'description');
      html += `<div class="qopt">${sym(multi ? 'square' : 'circle')}<div class="qopt-text"><span class="qlabel">${esc(label)}</span>${desc ? `<span class="qdesc">${esc(desc)}</span>` : ''}</div></div>`;
    }
    if (answer) html += `<div class="qanswer">${esc(answer)}</div>`;
    html += '</div>';
  }
  return html + '</div>';
}

const markdown = (text: string, callout = false) => `<div class="md${callout ? ' callout' : ''}">${renderMarkdown(text)}</div>`;

registerToolInput('Bash', (c) => monoBox('$ ' + (str(obj(c.input), 'command') ?? ''), 200));
registerToolInput('Read', (c) => pathLine(str(obj(c.input), 'file_path'), c));
registerToolInput('Write', (c) => stack(pathLine(str(obj(c.input), 'file_path'), c) + monoBox(str(obj(c.input), 'content') ?? '', 240, 'success')));
registerToolInput('Edit', (c) => {
  const o = obj(c.input);
  return stack(pathLine(str(o, 'file_path'), c) + diffHtml(str(o, 'old_string') ?? '', str(o, 'new_string') ?? ''));
});
registerToolInput('MultiEdit', (c) => {
  const o = obj(c.input);
  return stack(pathLine(str(o, 'file_path'), c) + arr(o.edits).map((e) => diffHtml(str(obj(e), 'old_string') ?? '', str(obj(e), 'new_string') ?? '')).join(''));
});
registerToolInput('TodoWrite', (c) => todoListHtml(c.input));
registerToolInput(['Task', 'Agent'], (c) => {
  const o = obj(c.input);
  const t = str(o, 'subagent_type');
  return stack((t !== undefined ? detailLabel(tr('Subagent: {0}', t)) : '') + markdown(str(o, 'prompt') ?? '', true));
});
registerToolInput(['AskUserQuestion', 'ask_question'], (c) => questionSummaryHtml(c.input));
registerToolInput('ExitPlanMode', (c) => markdown(str(obj(c.input), 'plan') ?? ''));
registerToolInput('EnterPlanMode', (c) => {
  const plan = str(obj(c.input), 'plan');
  return plan !== undefined ? markdown(plan) : monoBox(prettyInput(c.input), 200);
});
// Codex: a fileChange's changes ({path, kind, diff}): each path and its unified diff.
registerToolInput('fileChange', (c) => {
  const changes = arr(obj(c.input).changes).map(obj).filter((x) => str(x, 'path') !== undefined);
  if (!changes.length) return monoBox(prettyInput(c.input), 200);
  return stack(changes.map((x) => pathLine(str(x, 'path'), c) + (str(x, 'diff') ? monoBox(str(x, 'diff')!, 240) : '')).join(''));
});
// Antigravity: run_command's command line, as Bash shows its command.
registerToolInput('run_command', (c) => {
  const o = obj(c.input);
  const cmd = str(o, 'CommandLine') ?? str(o, 'command');
  return cmd !== undefined ? monoBox('$ ' + cmd, 200) : monoBox(prettyInput(c.input), 200);
});

/** The input part of a card: the registered renderer, else the input as pretty JSON. */
export function toolInputHtml(ctx: ToolInputContext): string {
  const r = renderers.get(ctx.name);
  if (r) return r(ctx);
  return monoBox(prettyInput(ctx.input), 200);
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

// Only unwrap Codex MCP results made entirely of text. Preserve ordinary JSON,
// mixed content and structured responses verbatim.
function resultText(raw: string): string {
  if (!raw.trimStart().startsWith('{') || !raw.includes('"codex/')) return raw;
  let result: Record<string, unknown>;
  try {
    result = JSON.parse(raw);
  } catch {
    return raw;
  }
  const parts = result.content;
  if (!Object.keys(obj(result._meta)).some(k => k.startsWith('codex/')) ||
      result.structuredContent != null || !Array.isArray(parts) || !parts.length ||
      !parts.every(p => p?.type === 'text' && typeof p.text === 'string')) return raw;
  const text = parts.map(p => p.text).join('\n');
  return text.trim() ? text : raw;
}

/**
 * Everything below a card's header. Opened: "Open Subagent Conversation"
 * for Task / Agent calls with a known subagent, the input, then the RESULT or
 * ERROR box (at most 320 pt, "… (truncated)" when the server cut it).
 * TodoWrite closed: its list only.
 */
export function toolCardBodyHtml(name: string, tb: ToolBody, ctx: CardContext): string {
  if (!ctx.expanded) return `<div class="tool-input todo-only">${todoListHtml(tb.input)}</div>`;
  let html = '<div class="cbody">';
  if ((name === 'Task' || name === 'Agent') && ctx.subagent?.(tb.input ?? {})) {
    html += `<span class="btn secondary compact" data-act="subagent">${sym('person.2')}<span>${esc(tr('Open Subagent Conversation'))}</span></span>`;
  }
  html += '<div class="detail tool-input">';
  // A result whose call is not loaded shows its input as Swift's empty object would.
  html += toolInputHtml({ name, input: tb.input ?? {}, cwd: ctx.cwd, home: ctx.home });
  const r = tb.result;
  if (r) {
    html += `<div class="dresult">${detailLabel(r.isError ? tr('Error') : tr('Result'), r.isError)}${monoBox(resultText(r.text) + (r.truncated ? tr('\n… (truncated)') : ''), 320, r.isError ? 'danger' : undefined)}</div>`;
  }
  return html + '</div></div>';
}
