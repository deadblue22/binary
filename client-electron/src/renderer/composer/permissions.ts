// What a permission card offers and what each answer sends
// (Views/PermissionCard.swift): the three kinds (a tool, a question, a
// plan), the buttons per agent, and the PermissionDecision of each. Pure.

import { tr } from '../../shared/i18n.ts';
import type { AgentId, Decision, PermissionRequest } from '../../shared/wire.ts';
import { modeLabel } from './format.ts';

export type CardKind = 'tool' | 'question' | 'plan';

/** AskUserQuestion (Claude) and ask_question get a question form; ExitPlanMode gets the plan card in Claude sessions only. */
export function cardKind(req: Pick<PermissionRequest, 'toolName'>, agent: AgentId): CardKind {
  if (req.toolName === 'AskUserQuestion' || req.toolName === 'ask_question') return 'question';
  if (req.toolName === 'ExitPlanMode' && agent === 'claude') return 'plan';
  return 'tool';
}

// ---- tool ----------------------------------------------------------------------

export interface ToolCard {
  title: string;
  /** The request's title or description, unless it only repeats the file's name. */
  line?: string;
  /** Claude: a reason field (told to Claude with Deny). Others: a note on how long Allow lasts. */
  reasonField: boolean;
  scopeNote?: string;
  /** Claude, with rules suggested: Always Allow (remember). */
  alwaysAllow: boolean;
  allowLabel: string;
  /** The agent, server and folder line above the title (agents other than Claude). */
  agentLine: boolean;
}

export function toolCard(req: PermissionRequest, agent: AgentId): ToolCard {
  const claude = agent === 'claude';
  const t = req.title ?? req.description;
  const path = (req.input as { file_path?: unknown } | null)?.file_path;
  const repeats = !!t && typeof path === 'string' && path.endsWith('/' + t);
  return {
    title: tr('{0} wants permission', req.displayName ?? req.toolName),
    line: t && !repeats ? t : undefined,
    reasonField: claude,
    scopeNote: claude ? undefined : req.toolName === 'Permissions' ? tr('This turn only') : tr('This request only'),
    alwaysAllow: claude && !!req.suggestions?.length,
    allowLabel: claude ? tr('Allow') : req.toolName === 'Permissions' ? tr('Allow for this turn') : tr('Allow once'),
    agentLine: !claude,
  };
}

export const allow = (): Decision => ({ behavior: 'allow' });
export const alwaysAllow = (): Decision => ({ behavior: 'allow', remember: true });
/** Deny, with the reason typed (if any) told to Claude. */
export function deny(reason = ''): Decision {
  return reason ? { behavior: 'deny', message: reason } : { behavior: 'deny' };
}

// ---- question ------------------------------------------------------------------

export interface Question {
  question: string;
  header?: string;
  multi: boolean;
  options: { label: string; description?: string }[];
}

type Json = Record<string, unknown>;

export function questions(input: unknown): Question[] {
  const list = (input as Json | null)?.questions;
  if (!Array.isArray(list)) return [];
  return list.map((q: Json) => ({
    question: typeof q?.question === 'string' ? q.question : '',
    header: typeof q?.header === 'string' ? q.header : undefined,
    multi: (q?.multiSelect ?? q?.is_multi_select) === true,
    options: (Array.isArray(q?.options) ? q.options : []).map((o: unknown) =>
      typeof o === 'string' ? { label: o } : { label: typeof (o as Json)?.label === 'string' ? ((o as Json).label as string) : '', description: typeof (o as Json)?.description === 'string' ? ((o as Json).description as string) : undefined },
    ),
  }));
}

/** The answers so far: picked labels and the "Other" text, per question index. */
export interface Answers {
  picks: Record<number, string[]>;
  other: Record<number, string>;
}

export const noAnswers = (): Answers => ({ picks: {}, other: {} });

/** A click on an option: a checkbox toggles; a radio button picks it (or clears it when picked) and clears Other. */
export function pick(a: Answers, qi: number, label: string, multi: boolean): Answers {
  const cur = a.picks[qi] ?? [];
  const on = cur.includes(label);
  if (multi) return { ...a, picks: { ...a.picks, [qi]: on ? cur.filter((x) => x !== label) : [...cur, label] } };
  const other = { ...a.other };
  delete other[qi];
  return { picks: { ...a.picks, [qi]: on ? [] : [label] }, other };
}

/** Typing in Other: for a single choice, it replaces the picked option. */
export function typeOther(a: Answers, qi: number, text: string, multi: boolean): Answers {
  const next: Answers = { picks: a.picks, other: { ...a.other, [qi]: text } };
  if (!multi && text) next.picks = { ...a.picks, [qi]: [] };
  return next;
}

/** Submit is possible once every question has a pick or an Other text. */
export function complete(qs: Question[], a: Answers): boolean {
  return qs.every((_, i) => (a.picks[i]?.length ?? 0) > 0 || !!a.other[i]);
}

/** Allow with the input plus `answers`: question → "a, b, other" (options in their listed order). */
export function submitAnswers(input: unknown, qs: Question[], a: Answers): Decision {
  const answers: Record<string, string> = {};
  qs.forEach((q, i) => {
    const picked = a.picks[i] ?? [];
    const parts = q.options.map((o) => o.label).filter((l) => picked.includes(l));
    if (a.other[i]) parts.push(a.other[i]);
    answers[q.question || String(i)] = parts.join(', ');
  });
  const base = input && typeof input === 'object' && !Array.isArray(input) ? (input as Json) : {};
  return { behavior: 'allow', updatedInput: { ...base, answers } };
}

export const skipQuestions = (): Decision => ({ behavior: 'deny', message: tr('The user skipped these questions; continue with your best judgment.') });

// ---- plan ----------------------------------------------------------------------

export const planText = (input: unknown) => {
  const p = (input as Json | null)?.plan;
  return typeof p === 'string' ? p : '';
};

export const keepPlanning = (feedback: string): Decision => ({ behavior: 'deny', message: feedback || tr('The user wants to keep refining the plan.') });

// ---- suggestions ---------------------------------------------------------------

function destName(d: unknown): string {
  switch (d) {
    case 'session': return tr(' (this session only)');
    case 'localSettings': return tr(' (saved to .claude/settings.local.json)');
    case 'projectSettings': return tr(' (saved to .claude/settings.json)');
    case 'userSettings': return tr(' (saved to user settings)');
    default: return '';
  }
}

/** Always Allow's tooltip: the rules Claude Code suggests, one per line. */
export function describeSuggestions(v: unknown): string {
  const lines: string[] = [];
  for (const s of Array.isArray(v) ? (v as Json[]) : []) {
    const dest = typeof s?.destination === 'string' ? destName(s.destination) : '';
    switch (s?.type) {
      case 'setMode':
        lines.push(tr('Switch to “{0}”{1}', modeLabel(typeof s.mode === 'string' ? s.mode : undefined), dest));
        break;
      case 'addRules': {
        const rules = (Array.isArray(s.rules) ? (s.rules as Json[]) : []).map((r) => {
          const tool = typeof r?.toolName === 'string' ? r.toolName : '';
          return typeof r?.ruleContent === 'string' ? `${tool}(${r.ruleContent})` : tool;
        });
        lines.push(tr('Allow {0}{1}', rules.join(', '), dest));
        break;
      }
      case 'addDirectories': {
        const dirs = (Array.isArray(s.directories) ? s.directories : []).filter((d): d is string => typeof d === 'string');
        lines.push(tr('Allow access to {0}{1}', dirs.join(', '), dest));
        break;
      }
    }
  }
  return lines.length ? lines.join('\n') : tr('Apply the permission rules Claude Code suggests');
}
