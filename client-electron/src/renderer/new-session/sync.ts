// Projects shared through each server's layout (ProjectStore.merge /
// changed / push): pure rules, so the store and the tests use the same.
//
// - Each server has a stamp here (projects-sync.json, ms as the server
//   stamps them): when its list last changed here or was taken from it.
// - A newer side wins: the server's list replaces ours when its stamp is
//   later; ours is sent when later.
// - The first sync (no stamp yet) takes the union: projects only this client
//   has are added to the server's, and a match (same id or folder) keeps a
//   star from either side.
// - Servers without `layout.projects` (older ones) are never sent to.
// - Servers keep at most 1000 projects and 1 MB of them.

import type { SharedProject } from '../../shared/wire.ts';
import { sameShared } from './model.ts';

/** The server's limits (manager.ts updateLayout). */
export const MAX_PROJECTS = 1000;
export const MAX_PROJECTS_BYTES = 1_000_000;

/** A stamp for a change made now, later than `known` even when this clock is behind the one that set it. */
export function stampAfter(known: number, now = Date.now()): number {
  return Math.max(now, known + 1);
}

export interface MergeResult {
  /** The server's projects to keep here instead of ours (undefined: keep ours). */
  replace?: SharedProject[];
  /** The new stamp for this server (undefined: unchanged). */
  at?: number;
  /** Send ours (as they are after `replace`). */
  push: boolean;
}

/**
 * What to do with a server's layout. `mine`: our projects on that server;
 * `theirs`: the server's (undefined when it doesn't keep projects);
 * `syncedAt`: our stamp for it (undefined: never synced).
 */
export function mergeProjects(mine: SharedProject[], theirs: SharedProject[] | undefined, theirAt: number, syncedAt: number | undefined, now = Date.now()): MergeResult {
  if (!theirs) return { push: false };
  if (syncedAt !== undefined) {
    if (theirAt > syncedAt) return { replace: sameShared(theirs, mine) ? undefined : theirs, at: theirAt, push: false };
    if (theirAt < syncedAt) return { push: true };
    return { push: false };
  }
  const merged = theirs.map((p) => ({ ...p }));
  for (const p of mine) {
    const i = theirs.findIndex((t) => t.id === p.id || t.folder === p.folder);
    if (i >= 0) {
      if (p.starred) merged[i].starred = true;
    } else merged.push(p);
  }
  const same = sameShared(merged, theirs);
  return {
    replace: sameShared(merged, mine) ? undefined : merged,
    at: same ? theirAt : stampAfter(theirAt, now),
    push: !same,
  };
}

/** Whether a list fits what a server takes (count and size); a list that doesn't is not sent. */
export function fitsServer(list: SharedProject[]): boolean {
  return list.length <= MAX_PROJECTS && JSON.stringify(list).length <= MAX_PROJECTS_BYTES;
}
