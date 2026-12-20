// The three subagent link rules (tools/subagents.ts says which), without
// the stores, so tests import them alone.

import type { SubagentInfo } from '../../../shared/wire.ts';

/** Whitespace runs to one space, ends trimmed (SubagentOpener.squash). */
export function squash(s: string): string {
  return s.split(/\s+/u).filter(Boolean).join(' ');
}

const str = (o: Record<string, unknown>, k: string) => (typeof o[k] === 'string' ? (o[k] as string) : undefined);

/** The subagent a Task / Agent call's input names, by the rules above. */
export function subagentFor(list: readonly SubagentInfo[] | null | undefined, input: unknown): string | undefined {
  if (!list?.length) return undefined;
  const o = input && typeof input === 'object' ? (input as Record<string, unknown>) : {};
  const agentId = str(o, 'agent_id');
  if (agentId !== undefined) return list.some((a) => a.id === agentId) ? agentId : undefined;
  const d = squash(str(o, 'description') ?? '');
  const p = squash(str(o, 'prompt') ?? '');
  if (p) {
    const exact = list.find((a) => {
      const ap = a.prompt ? squash(a.prompt) : '';
      if (!ap) return false;
      // Swift counts characters (grapheme clusters); code points are close enough for the 4000 cut.
      return ap === p || ([...a.prompt!].length >= 4000 && p.startsWith(ap));
    });
    if (exact) return exact.id;
  }
  const head = [...p].slice(0, 60).join('');
  const hit = list.find((a) => {
    let t = squash(a.title ?? '');
    if (t.endsWith('…')) t = squash(t.slice(0, -1));
    if (!t) return false;
    return t === d || (!!p && (p.startsWith(t) || t.startsWith(head)));
  });
  return hit?.id;
}
