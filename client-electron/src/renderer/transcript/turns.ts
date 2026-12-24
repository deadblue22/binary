// One stop per user message. Positions survive prepends; tools (including
// tool_result envelopes sent as user entries) never become navigation stops.
import { KIND } from './prep.ts';
import type { PackedOp } from './worker-protocol.ts';

export interface Turn {
  pos: number;
  id: string;
  question: string;
  answer: string;
}

export class TurnIndex {
  turns: Turn[] = [];
  // A page can start inside a reply whose question isn't loaded yet.
  private leading = '';

  apply(op: PackedOp): void {
    // Only tool rows are updated or removed in place.
    if (op.op === 'update' || op.op === 'remove') return;
    if (op.op === 'reset') {
      this.turns = [];
      this.leading = '';
    }
    const older = op.op === 'prepend';
    const turns = older ? [] : this.turns;
    let leading = older ? '' : this.leading;
    op.rows.metas.forEach((m, i) => {
      if (m.k === KIND.user) {
        turns.push({ pos: op.pos + i, id: m.id, question: m.preview ?? '', answer: '' });
      } else if (m.k === KIND.assistant && m.preview) {
        // Prefer the final answer over intermediate progress reports.
        const last = turns.at(-1);
        if (last) last.answer = m.preview;
        else leading = m.preview;
      }
    });
    if (older) {
      if (this.leading) {
        const last = turns.at(-1);
        if (last) last.answer = this.leading;
        else leading = this.leading;
      }
      if (turns.length) this.turns = turns.concat(this.turns);
    }
    this.leading = leading;
  }

  /** Last prompt at or above a transcript position, or -1 before the first. */
  at(pos: number): number {
    let lo = 0, hi = this.turns.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.turns[mid].pos <= pos) lo = mid + 1;
      else hi = mid;
    }
    return lo - 1;
  }
}
