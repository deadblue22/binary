// Plan usage as the sidebar footer and the detail popover show it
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

/** The popover's agent header: shown with several agents, or one that isn't Claude. */
export const showsAgentHeader = (list: readonly AgentUsage[], agent: AgentId) => list.length > 1 || agent !== 'claude';

/** "max" → "Max" (String.capitalized). */
export function planName(plan: string): string {
  return plan.split(/(\s+)/).map((w) => (w.trim() ? w[0].toUpperCase() + w.slice(1).toLowerCase() : w)).join('');
}

/** When the server read it ("as of …"): Claude's reading, else the first agent's. */
export function usageAt(u: ServerUsage | undefined): string | undefined {
  return u?.usage?.at ?? usages(u)[0]?.usage.at;
}

/** Percent as shown: rounded, "60%". */
export const percentText = (p: number) => `${Math.round(p)}%`;

/** The bar and the percent turn the warning color at 80%. */
export const usageWarns = (p: number) => p >= 80;

/** The bar's filled share of its width (0…1), never less than its height's worth (a dot). */
export const barFraction = (p: number) => Math.min(Math.max(p, 0), 100) / 100;

export const noUsageText = () => tr('No plan usage (API key, or not read yet)');
