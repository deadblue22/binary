// Previous / Next session (Navigation.step): moves the selection up or down
// the sidebar's visible order. The one dependency on the sidebar is the
// row model's three reads below (state/session-list.ts); each costs about
// a binary search, never a walk over every session.

import type { ListRow } from '../state/session-list.ts';
import type { SessionRef } from '../state/navigation.ts';

export interface VisibleRows {
  /** Flat row index of a shown session, or -1. */
  indexOf(server: string, id: string): number;
  count(): number;
  rows(from: number, to: number): ListRow[];
}

/**
 * The session `d` rows (1 or -1) from the selection in the visible order;
 * from no selection (or one not shown) the first or last session. At an
 * end it stays on the last one there. null when nothing is shown.
 */
export function stepSession(list: VisibleRows, sel: SessionRef | null, d: 1 | -1): SessionRef | null {
  const n = list.count();
  if (!n) return null;
  const at = sel ? list.indexOf(sel.server, sel.session) : -1;
  const start = at >= 0 ? at + d : d > 0 ? 0 : n - 1;
  for (let i = start; i >= 0 && i < n; i += d) {
    const r = list.rows(i, i + 1)[0];
    if (r?.t === 'session') return { server: r.node.server, session: r.node.s.id };
  }
  // Nothing further that way: stay (Swift clamps to the end of the order).
  if (at >= 0) return { server: sel!.server, session: sel!.session };
  return null;
}
