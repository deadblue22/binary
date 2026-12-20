// Shared formatting helpers (Views/Format.swift). One copy for the whole
// renderer: sidebar, transcript, inspector and composer all use these.
// Dates follow the UI language's locale (en_US or zh_CN) as Swift's
// `Format.locale` does, not the system's.

import { locale as uiLocale, tr } from '../../shared/i18n.ts';

/** How long after an update a time still reads "just now" (s). */
export const JUST_NOW_S = 45;

/** The locale dates are written in: the UI language's (Format.locale). */
export function locale(): string {
  return uiLocale();
}

function toMs(d: string | number | Date): number {
  return typeof d === 'number' ? d : d instanceof Date ? d.getTime() : Date.parse(d);
}

/**
 * "just now", "5 min", "3 h", "2 d", else "Dec 3". `long` adds "ago"
 * (`Format.relative(short: false)`); the default is the short form the
 * sidebar uses. Dates before 2000 give "".
 */
export function relative(iso: string | number | Date, now = Date.now(), long = false): string {
  const t = toMs(iso);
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

/** "in under a minute", "in 12 min", "in 3 h 5 min", "in 2 d 4 h" (Format.relativeFuture). */
export function relativeFuture(iso: string | number | Date, now = Date.now()): string {
  const s = (toMs(iso) - now) / 1000;
  if (s < 60) return tr('in under a minute');
  if (s < 3600) return tr('in {0} min', Math.floor(s / 60));
  if (s < 86400) return tr('in {0} h {1} min', Math.floor(s / 3600), Math.floor((s % 3600) / 60));
  return tr('in {0} d {1} h', Math.floor(s / 86400), Math.floor((s % 86400) / 3600));
}

const sameDay = (a: Date, b: Date) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();

/** Hour and minute in the locale's own style: "2:05 PM" (en_US), "14:05" (zh_CN). */
export function hourMinute(d: Date): string {
  return d.toLocaleTimeString(locale(), { hour: 'numeric', minute: '2-digit' });
}

/**
 * The time of a message (Format.clock): hour and minute today, else month,
 * day and time ("Oct 18, 2:05 PM"). Undefined for a missing or bad date.
 */
export function clock(wire: string | undefined | null, now = new Date()): string | undefined {
  if (!wire) return undefined;
  const d = new Date(wire);
  if (Number.isNaN(d.getTime())) return undefined;
  if (sameDay(d, now)) return hourMinute(d);
  return d.toLocaleString(locale(), { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

/** "$0.0042" under a cent, else "$1.23"; undefined for nothing or zero. */
export function cost(usd: number | undefined | null): string | undefined {
  if (usd == null || !(usd > 0)) return undefined;
  return usd < 0.01 ? `$${usd.toFixed(4)}` : `$${usd.toFixed(2)}`;
}

/** 950, 84k (rounded down), 1.2M. */
export function tokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1000) return `${Math.floor(n / 1000)}k`;
  return String(Math.trunc(n));
}

/** "42% · 84k / 200k" (Format.context). */
export function context(c: { percent: number; tokens: number; max: number }): string {
  return `${Math.round(c.percent)}% · ${tokens(c.tokens)} / ${tokens(c.max)}`;
}

/** "5.0s" under a minute, else "2m5s" (no hours); undefined for nothing. */
export function duration(ms: number | undefined | null): string | undefined {
  if (ms == null || !(ms > 0)) return undefined;
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(1)}s`;
  return `${Math.floor(Math.floor(s) / 60)}m${Math.floor(s) % 60}s`;
}

/**
 * Shortens a path under the session folder, else under the home folder.
 * Decided: `home` is the server's home (`ServerInfo.home`), not the client's,
 * which Swift's Format.path uses and which is wrong for remote servers.
 */
export function path(p: string, cwd?: string | null, home?: string | null): string {
  if (cwd && p.startsWith(cwd + '/')) return p.slice(cwd.length + 1);
  if (home && p.startsWith(home + '/')) return '~/' + p.slice(home.length + 1);
  return p;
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

/** A model the server lists (ServerInfo.models). */
export interface ModelEntry {
  value: string;
  displayName: string;
  resolvedModel?: string;
}

/** Human label for a model value, using the server's model list (Format.model). */
export function model(value: string | undefined | null, models: readonly ModelEntry[] = []): string {
  if (!value || value === 'default') return tr('Default');
  const byValue = models.find((m) => m.value === value);
  if (byValue) return byValue.displayName;
  const byResolved = models.find((m) => m.resolvedModel === value && m.value !== 'default');
  if (byResolved) return byResolved.displayName;
  return value.replaceAll('claude-', '');
}

export const EFFORT_NAMES: Readonly<Record<string, string>> = {
  low: 'Low', medium: 'Medium', high: 'High', xhigh: 'XHigh', max: 'Max', ultra: 'Ultra', persistent: 'Persistent',
};

export function effort(value: string | undefined | null): string {
  if (!value) return tr('Default');
  return EFFORT_NAMES[value] ?? value;
}

/** A model or effort setting for display: note "Default", value what it came to. */
export interface Setting {
  note?: string;
  value: string;
}

export const settingText = (s: Setting) => (s.note ? `${s.note} · ${s.value}` : s.value);

export function effortSetting(value: string | undefined | null, applied: string | undefined | null): Setting {
  if (value) return { value: effort(value) };
  if (applied) return { note: tr('Default'), value: effort(applied) };
  return { value: tr('Default') };
}

export function modelSetting(value: string | undefined | null, last: string | undefined | null, models: readonly ModelEntry[] = []): Setting {
  if (value && value !== 'default') return { value: model(value, models) };
  if (last) return { note: tr('Default'), value: model(last, models) };
  return { value: tr('Default') };
}

export const MODE_KEYS = ['default', 'acceptEdits', 'plan', 'auto', 'dontAsk', 'bypassPermissions'] as const;

/** A permission mode's name (Format.modeName); undefined for an unknown mode. */
export function modeName(value: string): string | undefined {
  switch (value) {
    case 'default': return tr('Ask every time');
    case 'on-request': return tr('Ask for approval');
    case 'auto-review': return tr('Approve for me');
    case 'full-access': return tr('Full access');
    case 'turbo': return 'Turbo';
    case 'untrusted': return tr('Strict approval');
    case 'read-only': return tr('Read only');
    case 'accept-edits': case 'acceptEdits': return tr('Accept edits');
    case 'plan': return tr('Plan mode');
    case 'auto': return tr('Auto-approve (classifier)');
    case 'dontAsk': return tr("Don't ask (deny unless allowed)");
    case 'bypassPermissions': return tr('Bypass permissions');
    default: return undefined;
  }
}

/** Modes that ask for nothing. */
export function unrestricted(mode: string): boolean {
  return mode === 'bypassPermissions' || mode === 'full-access' || mode === 'turbo';
}

/** A permission mode for display; Antigravity names two of them its own way (Format.mode). */
export function mode(value: string | undefined | null, agent?: string): string {
  if (agent === 'agy' && value === 'default') return tr('Request Review');
  if (agent === 'agy' && value === 'auto') return 'Auto';
  if (!value) return tr('Default');
  return modeName(value) ?? value;
}

/** A usage window's name (Format.planWindowName). */
export function planWindowName(kind: string): string {
  switch (kind) {
    case 'five_hour': return tr('5 hours');
    case 'seven_day': return tr('Week');
    case 'seven_day_opus': return tr('Week · Opus');
    case 'seven_day_sonnet': return tr('Week · Sonnet');
    case 'seven_day_oauth_apps': return tr('Week · apps');
    default: return kind;
  }
}

/** A usage window (PlanUsage.Window). */
export interface PlanWindow {
  percent: number;
  resetsAt?: string | null;
}

function countdown(d: number, now: number): string {
  return d - now > 0 ? ' · ' + relativeFuture(d, now) : '';
}

/** "resets 2:05 PM · in 3 h 12 min", or with a date when more than a day away (Format.planReset). */
export function planReset(w: PlanWindow, now = Date.now()): string | undefined {
  const t = w.resetsAt ? Date.parse(w.resetsAt) : NaN;
  if (Number.isNaN(t)) return undefined;
  const d = new Date(t);
  const when = t - now < 86_400_000
    ? hourMinute(d)
    : d.toLocaleString(locale(), { month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  return tr('resets {0}', when) + countdown(t, now);
}

/** "60% · resets 10/26 · in 1 d 20 h" (Format.planWindow). */
export function planWindow(w: PlanWindow, now = Date.now()): string {
  const pct = `${Math.round(w.percent)}%`;
  const t = w.resetsAt ? Date.parse(w.resetsAt) : NaN;
  if (Number.isNaN(t)) return pct;
  const d = new Date(t);
  const when = t - now < 86_400_000 ? hourMinute(d) : d.toLocaleDateString(locale(), { month: 'numeric', day: 'numeric' });
  return pct + ' · ' + tr('resets {0}', when) + countdown(t, now);
}
