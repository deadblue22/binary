import assert from 'node:assert/strict';
import { test } from 'node:test';
import { KIND, prepareItem, type RowMeta } from '../src/renderer/transcript/prep.ts';
import { TurnIndex } from '../src/renderer/transcript/turns.ts';

const row = (k: RowMeta['k'], id: string, preview = id): RowMeta => ({ k, id, preview, est: 20 });
const pack = (...metas: RowMeta[]) => ({ metas, offsets: new Uint32Array(metas.length + 1) });

test('turns straddling page boundaries use the final answer, never tool or thinking text', () => {
  const index = new TurnIndex();
  index.apply({ op: 'reset', pos: 0, hasMore: true, rows: pack(
    row(KIND.assistant, 'answer'), row(KIND.thinking, 'private'), row(KIND.user, 'next'),
  ) });
  assert.equal(index.at(0), -1);
  index.apply({ op: 'prepend', pos: -2, hasMore: true, rows: pack(
    row(KIND.tool, 'command'), row(KIND.assistant, 'progress'),
  ) });
  index.apply({ op: 'prepend', pos: -5, hasMore: false, rows: pack(
    row(KIND.user, 'first'), row(KIND.system, 'summary'), row(KIND.user, 'question'),
  ) });
  index.apply({ op: 'append', pos: 3, rows: pack(
    row(KIND.assistant, 'partial'), row(KIND.tool, 'run'), row(KIND.assistant, 'final'),
  ) });
  assert.deepEqual(index.turns.map(t => [t.question, t.answer]), [
    ['first', ''], ['question', 'answer'], ['next', 'final'],
  ]);
  assert.deepEqual([-5, -4, -3, 1, 2, 5].map(p => index.at(p)), [0, 0, 1, 1, 2, 2]);
  index.apply({ op: 'reset', pos: 0, hasMore: false, rows: pack(row(KIND.user, 'another')) });
  assert.deepEqual(index.turns.map(t => t.id), ['another']);
});

test('turn previews are bounded and use plain text, including Markdown links', () => {
  const prompt = prepareItem({ kind: 'user', pos: 0, id: 'q', text: 'x'.repeat(5000), images: [] }, 600);
  assert.equal(prompt.meta.preview?.length, 160);
  const answer = prepareItem({ kind: 'assistant', pos: 1, id: 'a',
    text: '## **结论**\n[链接](https://example.com) `code`' }, 600);
  assert.equal(answer.meta.preview, '结论 链接 code');
});
