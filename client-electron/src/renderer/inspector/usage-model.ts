// Plan usage in the sidebar footer
// (Views/UsageViews.swift, ServerConnection.usages): which agents count,
// which server the footer shows, and which windows it lists. Plain
// functions, tested without a page.

import { tr } from '../../shared/i18n.ts';
import type { AgentId, PlanUsage } from '../../shared/wire.ts';

/** A server's plan usage: Claude's (`usage`) and the other agents' (`agentUsage`, by agent id). */
export interface ServerUsage {
  usage?: PlanUsage;
  agentUsage: Record<string, PlanUsage>;
}

export const AGENT_ORDER: AgentId[] = ['claude', 'codex', 'agy'];

export interface AgentUsage {
  agent: AgentId;
  usage: PlanUsage;
}

/** Each agent's readable usage (available, with windows), Claude first, then Codex, then Antigravity. */
export function usages(u: ServerUsage | undefined): AgentUsage[] {
  if (!u) return [];
  const out: AgentUsage[] = [];
  for (const agent of AGENT_ORDER) {
    const x = agent === 'claude' ? u.usage : u.agentUsage[agent];
    if (x && x.available && Array.isArray(x.windows) && x.windows.length) out.push({ agent, usage: x });
  }
  return out;
}

/** Whether a value from the wire is a PlanUsage. */
export function isPlanUsage(v: unknown): v is PlanUsage {
  return !!v && typeof v === 'object' && Array.isArray((v as PlanUsage).windows) && typeof (v as PlanUsage).available === 'boolean';
}

/**
 * The server the footer shows: the pinned one (the menu), else the selected
 * session's, else the first with usage. `withUsage` is in the servers' order.
 */
export function footerServer(withUsage: readonly string[], pinned: string, selected: string | undefined): string | undefined {
  if (pinned && withUsage.includes(pinned)) return pinned;
  if (selected && withUsage.includes(selected)) return selected;
  return withUsage[0];
}

/** Angles are clockwise from 12 o'clock. Leave room for round caps at the two joins. */
export interface UsageArc {
  window: PlanUsage['windows'][number];
  start: number;
  sweep: number;
}

export function usageArcs(usage: PlanUsage): UsageArc[] {
  const five = usage.windows.find(w => w.kind === 'five_hour');
  const week = usage.windows.find(w => w.kind === 'seven_day');
  if (five && week) {
    const inset = 10;
    return [
      { window: five, start: -60 + inset, sweep: 120 - 2 * inset },
      { window: week, start: 60 + inset, sweep: 240 - 2 * inset },
    ];
  }
  const single = week ?? five ?? usage.windows[0];
  return single ? [{ window: single, start: 0, sweep: 360 }] : [];
}

// Antigravity gives Gemini and Claude/GPT separate pools. Present them
// by period, without reordering the shared readings used by the ring.
export function agyQuotaGroups(usage: PlanUsage) {
  type Row = { name: string; window: UsageArc['window'] };
  const week: Row[] = [], five: Row[] = [], other: Row[] = [];
  for (const window of usage.windows) {
    switch (window.kind) {
      case 'seven_day': week.unshift({ name: 'Gemini', window }); break;
      case '3p-weekly': week.push({ name: 'Claude & GPT', window }); break;
      case 'five_hour': five.unshift({ name: 'Gemini', window }); break;
      case '3p-5h': five.push({ name: 'Claude & GPT', window }); break;
      default: other.push({ name: window.kind, window });
    }
  }
  return [
    { label: tr('Week'), rows: week },
    { label: tr('5 hours'), rows: five },
    { label: tr('Other limits'), rows: other },
  ].filter(g => g.rows.length);
}

export function resetIn(resetsAt?: string, now = Date.now()): string {
  const ms = resetsAt ? Date.parse(resetsAt) - now : NaN;
  if (!(ms > 0)) return '—';
  const minutes = Math.floor(ms / 60_000);
  if (!minutes) return tr('<1m');
  const hours = Math.floor(minutes / 60);
  if (!hours) return tr('{0}m', minutes);
  if (hours < 24) return minutes % 60 ? tr('{0}h {1}m', hours, minutes % 60) : tr('{0}h', hours);
  const days = Math.floor(hours / 24);
  return hours % 24 ? tr('{0}d {1}h', days, hours % 24) : tr('{0}d', days);
}

/** "max" → "Max" (String.capitalized). */
export function planName(plan: string): string {
  return plan.split(/(\s+)/).map((w) => (w.trim() ? w[0].toUpperCase() + w.slice(1).toLowerCase() : w)).join('');
}

/** Percent as shown: rounded, "60%". */
export const percentText = (p: number) => `${Math.round(p)}%`;

/** The bar and the percent turn the warning color at 80%. */
export const usageWarns = (p: number) => p >= 80;

/** The bar's filled share of its width (0…1), never less than its height's worth (a dot). */
export const barFraction = (p: number) => Math.min(Math.max(p, 0), 100) / 100;

export const noUsageText = () => tr('No plan usage (API key, or not read yet)');
