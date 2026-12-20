// Shared formatting helpers (Views/Format.swift). One copy for the whole
// renderer: sidebar, transcript, inspector and composer all use these.

import { locale, tr } from '../../shared/i18n.ts';

/** How long after an update a time still reads "just now" (s). */
export const JUST_NOW_S = 45;

/** "just now", "5 min", "3 h", "2 d", else "Dec 3"; `long` adds "ago". */
export function relative(iso: string | number, now = Date.now(), long = false): string {
  const t = typeof iso === 'number' ? iso : Date.parse(iso);
  if (!(t > 946_684_800_000)) return '';
  const s = (now - t) / 1000;
  if (s < JUST_NOW_S) return tr('just now');
  if (s < 3600) {
    const n = Math.max(1, Math.floor(s / 60));
    return long ? tr('{0} min ago', n) : tr('{0} min', n);
  }
  if (s < 86400) return long ? tr('{0} h ago', Math.floor(s / 3600)) : tr('{0} h', Math.floor(s / 3600));
  if (s < 86400 * 7) return long ? tr('{0} d ago', Math.floor(s / 86400)) : tr('{0} d', Math.floor(s / 86400));
  return new Date(t).toLocaleDateString(locale(), { month: 'short', day: 'numeric' });
}

/** Shortens a path under the home folder. */
export function tildePath(p: string, home?: string): string {
  return home && p.startsWith(home + '/') ? '~/' + p.slice(home.length + 1) : p;
}

/** The last component of a folder path. */
export function baseName(p: string): string {
  const parts = p.replace(/\/+$/, '').split('/');
  return parts[parts.length - 1] || p;
}
