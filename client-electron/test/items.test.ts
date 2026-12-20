import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TranscriptModel, type Item } from '../src/renderer/transcript/items.ts';
import { prepareItem, KIND, ST } from '../src/renderer/transcript/prep.ts';
import type { Entry } from '../src/shared/wire.ts';

let seq = 0;
const e = (o: Partial<Entry> & Pick<Entry, 'kind'>): Entry => ({ seq: ++seq, uuid: 'u' + seq, ...o });
const kinds = (items: Item[]) => items.map((i) => i.kind + (i.kind === 'tool' ? `:${i.use.name}${i.result ? '+r' : ''}` : ''));

test('rows as the Swift TranscriptBuilder makes them, tool results attached to their calls', () => {
  seq = 0;
  const m = new TranscriptModel();
  const ops = m.reset([
    e({ kind: 'user', blocks: [{ type: 'text', text: 'Hi' }, { type: 'image', image: 'k1' }, { type: 'text', text: 'there' }] }),
    e({ kind: 'assistant', messageId: 'm1', blocks: [{ type: 'thinking', text: 'hmm' }, { type: 'text', text: 'Sure' }, { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } }] }),
    e({ kind: 'user', blocks: [{ type: 'tool_result', toolUseId: 't1', text: 'a b' }] }),
    e({ kind: 'user', blocks: [{ type: 'tool_result', toolUseId: 'missing', text: '?' }] }),
    e({ kind: 'assistant', blocks: [{ type: 'tool_result', toolUseId: 'nope', text: 'dropped' }] }),
    e({ kind: 'system', subtype: 'interrupted', text: 'Interrupted' }),
    e({ kind: 'result', durationMs: 5000, costUsd: 0.5 }),
  ], true);
  assert.equal(ops.length, 1);
  assert.deepEqual(kinds(m.items), ['user', 'thinking', 'assistant', 'tool:Bash+r', 'tool:Tool result+r', 'system', 'result']);
  const u = m.items[0];
  assert.ok(u.kind === 'user' && u.text === 'Hi\n\nthere' && u.images.length === 1);
  assert.equal(m.items[3].id, 'u2-2', 'assistant blocks are rows with id uuid-index');
});

test('live entries append; a later result updates its call in place', () => {
  seq = 0;
  const m = new TranscriptModel();
  m.reset([e({ kind: 'assistant', blocks: [{ type: 'tool_use', id: 't1', name: 'Read', input: { file_path: '/a' } }] })], false);
  const ops = m.append([
    e({ kind: 'user', blocks: [{ type: 'tool_result', toolUseId: 't1', text: 'contents', isError: true }] }),
    e({ kind: 'assistant', blocks: [{ type: 'tool_use', id: 't2', name: 'Bash', input: {} }] }),
    e({ kind: 'user', blocks: [{ type: 'tool_result', toolUseId: 't2', text: 'ok' }] }),
  ]);
  assert.deepEqual(ops.map((o) => o.op), ['update', 'append']);
  const up = ops[0];
  assert.ok(up.op === 'update' && up.pos === 0 && up.item.kind === 'tool' && up.item.result?.isError);
  // t2's result arrived in the same batch as the call: no separate update.
  const ap = ops[1];
  assert.ok(ap.op === 'append' && ap.items.length === 1 && ap.items[0].kind === 'tool' && !!ap.items[0].result);
  // A repeated entry (same uuid) is ignored.
  assert.deepEqual(m.append([{ seq: 99, uuid: 'u2', kind: 'user', blocks: [] }]), []);
});

test('an older page pairs its calls with orphan results already shown, and removes those rows', () => {
  seq = 100;
  const call = e({ kind: 'assistant', blocks: [{ type: 'tool_use', id: 'tx', name: 'Grep', input: { pattern: 'p' } }] });
  const older = [e({ kind: 'user', blocks: [{ type: 'text', text: 'start' }] }), call];
  const newer = [e({ kind: 'user', blocks: [{ type: 'tool_result', toolUseId: 'tx', text: 'found' }] }), e({ kind: 'assistant', blocks: [{ type: 'text', text: 'done' }] })];
  const m = new TranscriptModel();
  m.reset(newer, true);
  assert.deepEqual(kinds(m.items), ['tool:Tool result+r', 'assistant']);
  const ops = m.prepend(older, false);
  assert.deepEqual(ops.map((o) => o.op), ['remove', 'prepend']);
  assert.ok(ops[0].op === 'remove' && ops[0].pos === 0, 'the orphan row is removed by its position');
  assert.ok(ops[1].op === 'prepend' && ops[1].items.map((i) => i.pos).join() === '-2,-1', 'older rows count down from the first');
  assert.deepEqual(kinds(m.items), ['user', 'tool:Grep+r', 'assistant']);
  assert.equal(m.indexOf(m.items[2]), 2);
  assert.equal(m.firstSeq, older[0].seq);
  // Updates after a prepend address the row by its position, which never changes.
  const late = m.append([e({ kind: 'assistant', blocks: [{ type: 'tool_use', id: 'ty', name: 'Bash', input: {} }] })]);
  assert.equal(late[0].op, 'append');
  const upd = m.append([e({ kind: 'user', blocks: [{ type: 'tool_result', toolUseId: 'ty', text: 'x' }] })]);
  assert.ok(upd[0].op === 'update' && upd[0].pos === 2);
});

test('prepared rows: tool status, summaries, result line, system notification card', () => {
  const tool = prepareItem({ kind: 'tool', id: 'a', pos: 0, use: { type: 'tool_use', name: 'Bash', input: { command: 'ls -la', description: 'List files' } }, result: null }, 800);
  assert.equal(tool.meta.k, KIND.tool);
  assert.equal(tool.meta.status, ST.pending);
  assert.equal(tool.meta.line, 'List files');
  assert.equal(JSON.parse(tool.body).input.command, 'ls -la');
  const res = prepareItem({ kind: 'result', id: 'r', pos: 0, entry: { seq: 1, uuid: 'r', kind: 'result', durationMs: 5000, costUsd: 0.5 } }, 800);
  assert.equal(res.meta.line, 'Turn finished · 5.0s · total $0.50');
  const note = prepareItem({ kind: 'system', id: 's', pos: 0, subtype: 'task_notification', text: 'Agent finished\n\n**All** good', isError: false }, 800);
  assert.equal(note.meta.line, 'Agent finished');
  assert.ok(note.meta.open && note.body.includes('<strong>All</strong>'));
  const md = prepareItem({ kind: 'assistant', id: 'm', pos: 0, text: '# Title\n\nSome <b>text</b>' }, 800);
  assert.ok(md.body.includes('<h1 class="h1">Title</h1>') && md.body.includes('&lt;b&gt;'), 'Markdown rendered, raw HTML escaped');
});
