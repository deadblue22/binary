// Path rules of the directory browser (Views/DirectoryBrowser.swift), which
// always browses the server's filesystem. Pure.

import type { DirListing } from '../../shared/wire.ts';

/** A new folder's name: not empty after trimming spaces, and no "/". */
export function validFolderName(name: string): boolean {
  const n = name.replace(/^ +| +$/g, '');
  return n.length > 0 && !n.includes('/');
}

/** NSString.appendingPathComponent: one "/" between, none doubled. */
export function childPath(base: string, name: string): string {
  const n = name.replace(/^ +| +$/g, '');
  if (!base) return n;
  return base.replace(/\/+$/, '') + '/' + n.replace(/^\/+/, '');
}

/** Up is off at the root, where the server sends `parent: ""`. */
export const canGoUp = (l: Pick<DirListing, 'parent'> | null | undefined) => !!l?.parent;

/** The path a choice picks: the selected subfolder, else the folder shown. */
export const chosenPath = (l: Pick<DirListing, 'path'> | null | undefined, selection: string | null) => selection ?? l?.path ?? null;
