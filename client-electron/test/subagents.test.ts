// Subagent link matching (ToolCallView subagentRef, SubagentOpener.forSession):
// by agent_id, by the collapsed prompt, then by title.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { squash, subagentFor } from '../src/renderer/transcript/tools/subagent-match.ts';
import type { SubagentInfo } from '../src/shared/wire.ts';

const agents = (...a: Partial<SubagentInfo>[]): SubagentInfo[] => a.map((x, i) => ({ id: 'a' + i, title: '', entries: 0, ...x }));

test('subagent links: by agent_id (Codex), and only that', () => {
  const list = agents({ id: 'thread-1', title: 'x' }, { id: 'thread-2', title: 'worker' });
  assert.equal(subagentFor(list, { description: 'worker', agent_id: 'thread-2' }), 'thread-2');
  assert.equal(subagentFor(list, { description: 'worker', agent_id: 'gone' }), undefined, 'an unknown id matches nothing, not the title');
  assert.equal(subagentFor([], { agent_id: 'thread-2' }), undefined);
  assert.equal(subagentFor(null, { prompt: 'p' }), undefined);
});

test('subagent links: by the collapsed prompt, equal or a stored prefix cut at 4000', () => {
  const long = 'word '.repeat(1000); // 5000 characters
  const list = agents({ title: 'other', prompt: 'Find  the\n bug' }, { title: 't', prompt: long.slice(0, 4000) });
  assert.equal(subagentFor(list, { description: 'd', prompt: 'Find the bug' }), 'a0');
  assert.equal(subagentFor(list, { prompt: long + 'tail' }), 'a1');
  assert.equal(subagentFor(agents({ title: '', prompt: 'Find' }), { prompt: 'Find more' }), undefined, 'a short stored prompt is no prefix match');
});

test('subagent links: by title, equal to the description or a prefix either way', () => {
  assert.equal(subagentFor(agents({ title: 'Explore the code' }), { description: 'Explore the code', prompt: 'something else' }), 'a0');
  assert.equal(subagentFor(agents({ title: 'Look at  the parser…' }), { description: 'x', prompt: 'Look at the parser and the lexer' }), 'a0', 'trailing … dropped, title a prefix of the prompt');
  const p = 'A'.repeat(80);
  assert.equal(subagentFor(agents({ title: p + ' and more' }), { description: 'x', prompt: p }), 'a0', 'the title starts with the prompt’s first 60 characters');
  assert.equal(subagentFor(agents({ title: 'Unrelated' }), { description: 'x', prompt: 'y' }), undefined);
  assert.equal(subagentFor(agents({ title: '…' }), { description: '', prompt: '' }), undefined, 'an empty title matches nothing');
  assert.equal(subagentFor(agents({ title: 'abc' }), { description: 'zzz' }), undefined, 'no prompt: description only');
  assert.equal(squash('  a \n\t b  '), 'a b');
});
