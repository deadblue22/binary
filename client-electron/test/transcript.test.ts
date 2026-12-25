// Transcript pieces that need no DOM: find (TranscriptSearch), prepared rows
// (system variants, TodoWrite, result, long user messages, tool lines), the
// slot tree that keeps positions across history pages, and status labels.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TranscriptModel, prettyJSON } from '../src/renderer/transcript/items.ts';
import { groupCommands, type CommandGroup } from '../src/renderer/transcript/commands.ts';
import { prepareItem, KIND, LONG_TEXT, notificationParts, ST, type RowMeta } from '../src/renderer/transcript/prep.ts';
import { lineSummary, toolIcon, toolSummary } from '../src/renderer/transcript/tool-info.ts';
import { SlotTree } from '../src/renderer/transcript/fenwick.ts';
import { dotKind, dotTitle, pillLabel } from '../src/renderer/ui/status.ts';
import { initialTail } from '../src/shared/protocol.ts';
import type { Entry } from '../src/shared/wire.ts';

let seq = 0;
const e = (o: Partial<Entry> & Pick<Entry, 'kind'>): Entry => ({ seq: ++seq, uuid: 'u' + seq, ...o });

test('find: one match per row, newest first, case-insensitive; tools and thinking only when asked', () => {
  seq = 0;
  const m = new TranscriptModel();
  m.reset([
    e({ kind: 'user', blocks: [{ type: 'text', text: 'Find the NEEDLE' }] }),
    e({ kind: 'assistant', blocks: [{ type: 'thinking', text: 'a needle in thought' }, { type: 'text', text: 'needle and needle' }, { type: 'tool_use', id: 't', name: 'Grep', input: { pattern: 'needle' } }] }),
    e({ kind: 'user', blocks: [{ type: 'tool_result', toolUseId: 't', text: 'x' }] }),
    e({ kind: 'system', subtype: 'informational', text: 'no match' }),
    e({ kind: 'system', subtype: 'needle_kind', text: 'subtype counts' }),
    e({ kind: 'result', text: 'Needle in result' }),
  ], false);
  assert.deepEqual(m.find('needle', { tools: false, thinking: false }), ['u6', 'u5', 'u2-1', 'u1']);
  assert.deepEqual(m.find('needle', { tools: true, thinking: true }), ['u6', 'u5', 'u2-2', 'u2-1', 'u2-0', 'u1']);
  assert.deepEqual(m.find('"pattern"', { tools: true, thinking: false }), ['u2-2'], 'tool input as pretty JSON');
  assert.deepEqual(m.find('', { tools: true, thinking: true }), []);
  // Older rows found after a page arrives, still newest first.
  m.prepend([e({ kind: 'user', seq: 0, uuid: 'old', blocks: [{ type: 'text', text: 'old needle' }] })], false);
  assert.equal(m.find('needle', { tools: false, thinking: false }).at(-1), 'old');
});

test('prettyJSON sorts keys at every level', () => {
  assert.equal(prettyJSON({ b: 1, a: { d: 2, c: [3] } }), '{\n  "a": {\n    "c": [\n      3\n    ],\n    "d": 2\n  },\n  "b": 1\n}');
  assert.equal(prettyJSON(undefined), '');
});

test('tool lines: SF Symbol icons, summaries, the middle cut of long ones', () => {
  assert.equal(toolIcon('Read'), 'doc.text');
  assert.equal(toolIcon('mcp__srv__get'), 'puzzlepiece.extension');
  assert.equal(toolIcon('whatever'), 'wrench.and.screwdriver');
  assert.equal(toolSummary('Write', { file_path: '/w/p/a.ts' }, '/w/p'), 'a.ts');
  assert.equal(toolSummary('X', { z: 'last', a: '', b: 'first' }), 'first', 'first non-empty string in key order');
  assert.equal(toolSummary('AskUserQuestion', { questions: [{ question: 'Q1' }, { question: 'Q2' }] }), 'Q1 (+1)');
  const long = 'a'.repeat(300) + 'MID' + 'b'.repeat(300);
  const cut = lineSummary(long);
  assert.equal(cut.length, 401);
  assert.ok(cut.startsWith('a'.repeat(200) + '…') && cut.endsWith('b'.repeat(200)));
  assert.equal(lineSummary('one\ntwo'), 'one two');
});

test('prepared rows: user, TodoWrite card, system variants, result', () => {
  const u = prepareItem({ kind: 'user', id: 'u', pos: 0, text: '  ' + 'x'.repeat(LONG_TEXT + 1) + '  ', images: ['k1', null], time: '2026-01-01T00:00:00Z' }, 800);
  assert.equal(u.meta.k, KIND.user);
  assert.ok(u.meta.long && u.body.length === LONG_TEXT + 1, 'trimmed, marked long');
  assert.deepEqual(u.meta.images, ['k1', null]);
  const todo = prepareItem({ kind: 'tool', id: 't', pos: 0, use: { type: 'tool_use', name: 'TodoWrite', input: { todos: [{}, {}] } }, result: null }, 800);
  assert.ok(todo.meta.card && todo.meta.line === '2 items', 'TodoWrite is never collapsed');
  const note = prepareItem({ kind: 'system', id: 's', pos: 0, subtype: 'task_notification', text: 'Done\n\n**ok**', isError: true, outputTaskId: 'b1' }, 800);
  assert.deepEqual([note.meta.v, note.meta.icon, note.meta.err, note.meta.task, note.meta.open], ['task', 'exclamationmark.octagon', true, 'b1', true]);
  const ev = prepareItem({ kind: 'system', id: 's', pos: 0, subtype: 'app_event', event: 'ci-monitor-event', text: 'CI', isError: false }, 800);
  assert.deepEqual([ev.meta.v, ev.meta.icon, ev.meta.open], ['event', 'checkmark.seal', undefined]);
  const rs = prepareItem({ kind: 'system', id: 's', pos: 0, subtype: 'binary_restart', text: 'Resumed\nbody', isError: true }, 800);
  assert.deepEqual([rs.meta.v, rs.meta.icon, rs.meta.err], ['restart', 'arrow.clockwise.circle', undefined]);
  const sum = prepareItem({ kind: 'system', id: 's', pos: 0, subtype: 'compact_summary', text: '# S', isError: false }, 800);
  assert.ok(sum.meta.v === 'summary' && sum.body.includes('<h1 class="h1">'));
  const pill = prepareItem({ kind: 'system', id: 's', pos: 0, subtype: 'local_command', text: 'out', isError: true }, 800);
  assert.deepEqual([pill.meta.v, pill.meta.icon, pill.meta.left, pill.meta.err, pill.body], ['pill', 'terminal', true, true, 'out']);
  assert.equal(prepareItem({ kind: 'system', id: 's', pos: 0, subtype: 'interrupted', text: 'Interrupted', isError: false }, 800).meta.icon, 'stop.circle');
  const err = prepareItem({ kind: 'result', id: 'r', pos: 0, entry: { seq: 1, uuid: 'r', kind: 'result', isError: true, text: 'boom' } }, 800);
  assert.ok(err.meta.err && err.meta.line === 'boom');
  const none = prepareItem({ kind: 'result', id: 'r', pos: 0, entry: { seq: 1, uuid: 'r', kind: 'result' } }, 800);
  assert.ok(none.meta.empty && none.meta.est === 0, 'nothing drawn without duration and cost');
  assert.deepEqual(notificationParts('one\ntwo\nthree'), { summary: 'one', body: 'two\nthree' });
  assert.deepEqual(notificationParts('one\n\n two '), { summary: 'one', body: 'two' });
});

test('slot tree: positions grow down and up without renumbering; offsets and lookups stay right', () => {
  const t = new SlotTree();
  t.reset(0, 3);
  for (let p = 0; p < 3; p++) t.set(p, 10);
  // A page of 1000 older rows: room at the front grows, nothing moves.
  t.ensure(-1000, 3);
  for (let p = -1000; p < 0; p++) t.set(p, 1);
  assert.equal(t.total(), 1030);
  assert.equal(t.prefix(0), 1000);
  assert.equal(t.prefix(2), 1020);
  assert.equal(t.find(1015), 1);
  assert.equal(t.find(0), -1000);
  // Live rows at the end.
  t.ensure(-1000, 600);
  for (let p = 3; p < 600; p++) t.set(p, 2);
  assert.equal(t.total(), 1030 + 597 * 2);
  assert.equal(t.get(2), 10);
  // A removed row takes no space and is skipped by lookups.
  t.set(1, 0);
  assert.equal(t.find(1010), 2);
});

test('status dot and pill labels', () => {
  assert.equal(dotKind('starting', false), 'running');
  assert.equal(dotKind('idle', true), 'live');
  assert.equal(dotKind('idle', true, true), 'background');
  assert.equal(dotTitle('idle', true), 'Idle · process running');
  assert.equal(dotTitle('idle', false, true), 'Idle · background tasks running');
  assert.equal(pillLabel({ state: 'external', live: true, holder: 'tmux' }), 'Working in tmux');
  assert.equal(pillLabel({ state: 'idle', live: true }), 'Idle · process running');
  assert.equal(pillLabel({ state: 'running', live: true, text: '2 subagents running' }), '2 subagents running');
});

test('command groups join across pages and live results, keeping failures and other rows separate', () => {
  const rows = new Map<number, { meta: RowMeta; expanded: boolean; group?: CommandGroup }>();
  const put = (p: number, tool: string, status: number = ST.ok) =>
    rows.set(p, { meta: { k: KIND.tool, id: String(p), est: 21, tool, name: tool, status }, expanded: false });
  const scan = (a: number, b: number) => groupCommands(a, b, p => rows.get(p), (p, g) => { rows.get(p)!.group = g; });
  const group = (p: number) => rows.get(p)!.group;
  put(0, 'Bash');
  put(1, 'run_command');
  put(2, 'Bash', ST.pending);
  put(3, 'Bash');
  put(4, 'Bash', ST.err);
  put(5, 'Bash');
  put(6, 'Read');
  put(7, 'Bash');
  scan(0, 8);
  assert.deepEqual(group(0), { first: 0, last: 1, commands: 2, open: false });
  assert.equal(group(0), group(1));
  for (let p = 2; p < 8; p++) assert.equal(group(p), undefined);
  group(0)!.open = true;
  put(-2, 'Bash');
  put(-1, 'set_thread_title');
  scan(-2, 0);
  assert.deepEqual(group(-2), { first: -2, last: 1, commands: 3, open: true });
  rows.get(2)!.meta.status = ST.ok;
  scan(2, 3);
  assert.deepEqual(group(3), { first: -2, last: 3, commands: 5, open: true });
  assert.equal(group(3), group(-2));
  rows.get(2)!.meta.status = ST.err;
  scan(2, 3);
  assert.equal(group(2), undefined);
  assert.equal(group(3), undefined);
  assert.equal(group(1)?.commands, 3);
});

test('Antigravity retains a full swarm tail and strips only the assistant terminal footer', () => {
  const hint = 'Run /swarm board (default shortcut alt+s) to open the live board.';
  const line = (text: string) => e({ kind: 'assistant', blocks: [{ type: 'text', text }] });
  const row = line('done\n\n' + hint);
  const t = new TranscriptModel(true);
  t.reset([row], true);
  t.prepend([line('before\r\n\r\n' + hint)], false);
  t.append([line(hint), line('quoted: ' + hint), e({ kind: 'user', blocks: [{ type: 'text', text: hint }] })]);
  assert.deepEqual(t.items.map(i => 'text' in i && i.text), ['before', 'done', 'quoted: ' + hint, hint]);
  const other = new TranscriptModel();
  other.reset([row], false);
  assert.equal(other.find(hint, { thinking: false, tools: false }).length, 1);
  assert.equal(initialTail('agy-session'), 200);
  assert.equal(initialTail('codex-session'), 60);
});
