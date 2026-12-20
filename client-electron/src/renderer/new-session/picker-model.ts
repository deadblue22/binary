// What the project picker lists (ProjectViews.swift ProjectPicker.listing):
// one server's starred projects, its other projects, then recent folders
// that aren't projects or removed here, for the search over name and
// folder; and the ↑↓ cursor over those rows. Pure.

import type { Project } from './model.ts';
import { defaultName } from './model.ts';

export type PickerItem = { kind: 'project'; project: Project; id: string } | { kind: 'folder'; folder: string; id: string };

export interface Listing {
  favs: Project[];
  rest: Project[];
  dirs: string[];
  /** Matching recent folders removed from the list. */
  hidden: number;
  items: PickerItem[];
}

export const projectItem = (p: Project): PickerItem => ({ kind: 'project', project: p, id: p.id });
export const folderItem = (f: string): PickerItem => ({ kind: 'folder', folder: f, id: 'folder|' + f });

/** The query as matched: trimmed (spaces), lowercased. */
export const normalizeQuery = (q: string) => q.replace(/^ +| +$/g, '').toLowerCase();

/**
 * `projects`: the server's projects in picker order; `recent`: its recent
 * folders; `shown`: drops the ones removed here.
 */
export function listing(projects: Project[], recent: string[], shown: (dirs: string[]) => string[], query: string): Listing {
  const q = normalizeQuery(query);
  const matches = (name: string, folder: string) => !q || name.toLowerCase().includes(q) || folder.toLowerCase().includes(q);
  const known = new Set(projects.map((p) => p.folder));
  const dirs = recent.filter((d) => !known.has(d) && matches(defaultName(d), d));
  const visible = shown(dirs);
  const favs: Project[] = [];
  const rest: Project[] = [];
  for (const p of projects) if (matches(p.name, p.folder)) (p.starred ? favs : rest).push(p);
  return {
    favs, rest, dirs: visible, hidden: dirs.length - visible.length,
    items: [...favs.map(projectItem), ...rest.map(projectItem), ...visible.map(folderItem)],
  };
}

/** ↑ / ↓: from no cursor, ↓ goes to the first row and ↑ to the last; clamped at the ends. */
export function moveCursor(items: PickerItem[], cursor: string | null, step: number): string | null {
  if (!items.length) return cursor;
  const at = cursor === null ? -1 : items.findIndex((i) => i.id === cursor);
  const i = at >= 0 ? at + step : step > 0 ? 0 : items.length - 1;
  return items[Math.max(0, Math.min(items.length - 1, i))].id;
}

/** Removing the row under the cursor: the cursor carries on from the next row (else the previous, else none). */
export function cursorAfterRemove(items: PickerItem[], cursor: string | null, removed: string): string | null {
  if (cursor !== removed) return cursor;
  const i = items.findIndex((x) => x.id === removed);
  if (i < 0) return null;
  const next = i + 1 < items.length ? i + 1 : i - 1;
  return next >= 0 ? items[next].id : null;
}
