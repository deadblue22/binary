// Benchmark fixtures (bench/SPEC.md) as binaryd entries, so the benchmark
// runs the same pipeline as a real session: entries -> items (pairing tool
// calls with results) -> prepared rows -> the virtualized view. Each fixture
// row becomes exactly one transcript row.

import type { Entry } from '../../shared/wire.ts';

export interface FixtureRow {
  id: string;
  kind: 'user' | 'assistant' | 'thinking' | 'tool' | 'system' | 'result';
  text?: string;
  name?: string;
  input?: unknown;
  result?: { text: string; isError: boolean } | null;
  subtype?: string;
  durationMs?: number;
  costUsd?: number;
}

export function fixtureEntries(rows: FixtureRow[], from: number, to: number): Entry[] {
  const out: Entry[] = [];
  for (let i = from; i < to; i++) {
    const r = rows[i];
    const seq = i * 2 + 1;
    switch (r.kind) {
      case 'user':
        out.push({ seq, uuid: r.id, kind: 'user', blocks: [{ type: 'text', text: r.text ?? '' }] });
        break;
      case 'assistant':
        out.push({ seq, uuid: r.id, kind: 'assistant', messageId: 'm' + r.id, blocks: [{ type: 'text', text: r.text ?? '' }] });
        break;
      case 'thinking':
        out.push({ seq, uuid: r.id, kind: 'assistant', blocks: [{ type: 'thinking', text: r.text ?? '' }] });
        break;
      case 'tool':
        out.push({ seq, uuid: r.id, kind: 'assistant', blocks: [{ type: 'tool_use', id: 'tu_' + r.id, name: r.name ?? 'Tool', input: r.input }] });
        if (r.result) {
          out.push({ seq: seq + 1, uuid: r.id + 'r', kind: 'user', blocks: [{ type: 'tool_result', toolUseId: 'tu_' + r.id, text: r.result.text, isError: r.result.isError }] });
        }
        break;
      case 'system':
        out.push({ seq, uuid: r.id, kind: 'system', subtype: r.subtype ?? 'informational', text: r.text ?? '' });
        break;
      case 'result':
        out.push({ seq, uuid: r.id, kind: 'result', durationMs: r.durationMs, costUsd: r.costUsd });
        break;
    }
  }
  return out;
}
