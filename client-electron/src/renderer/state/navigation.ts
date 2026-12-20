// What the window shows: the selected session (on a server), or nothing.
// Sidebar, notifications, Task cards and shortcuts all select through here
// (the Swift client's Navigation store).

import { signal } from '@preact/signals';

export interface SessionRef {
  server: string;
  session: string;
  /** A subagent inside the session (not used yet). */
  agent?: string;
}

export const selection = signal<SessionRef | null>(null);

export function select(ref: SessionRef | null): void {
  const cur = selection.value;
  if (cur && ref && cur.server === ref.server && cur.session === ref.session && cur.agent === ref.agent) return;
  selection.value = ref;
}

export const sameRef = (a: SessionRef | null, b: SessionRef | null) =>
  !!a && !!b && a.server === b.server && a.session === b.session && a.agent === b.agent;
