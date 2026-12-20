// Native menus, for context menus and dropdown "menu buttons" alike: the
// main process pops up an Electron Menu (Menu.popup) and the promise
// resolves to the chosen item's id, or null when the menu was dismissed.
//
//   const id = await showMenu([
//     { type: 'header', label: tr('Sort By') },
//     { id: 'updated', label: tr('Last Updated'), checked: sort === 'updated' },
//     { type: 'separator' },
//     { type: 'submenu', label: tr('Move to Group'), items: [...] },
//     { id: 'archive', label: tr('Archive'), enabled: canArchive },
//   ], below(button));
//
//   el.oncontextmenu = (e) => void contextMenu(e, items).then(run);

import type { MenuItemSpec } from '../../shared/menu.ts';
import { bridge, hasBridge } from './bridge.ts';

export type { MenuItemSpec };

/** Where a menu opens: a point in window coordinates, or under an element (left-aligned, 4 px below). */
export type MenuAt = { x: number; y: number } | Element;

/** The point just below `el`'s bottom-left corner. */
export function below(el: Element): { x: number; y: number } {
  const r = el.getBoundingClientRect();
  return { x: r.left, y: r.bottom + 4 };
}

export async function showMenu(items: MenuItemSpec[], at?: MenuAt): Promise<string | null> {
  if (!hasBridge()) return null;
  const point = at instanceof Element ? below(at) : at;
  return bridge().showMenu(items, point);
}

/** For `contextmenu` events: stops the default menu and shows `items` at the pointer. */
export function contextMenu(e: MouseEvent, items: MenuItemSpec[]): Promise<string | null> {
  e.preventDefault();
  e.stopPropagation();
  return showMenu(items, { x: e.clientX, y: e.clientY });
}
