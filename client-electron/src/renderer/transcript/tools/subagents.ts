// Which subagent conversation a Task / Agent card opens (ToolCallView
// subagentRef, SubagentOpener.forSession). The inspector package keeps the
// session's subagent list and opens a subagent (state/subagents.ts
// subagentsOf / openSubagent); this module matches a call to one:
//
//   subagentFor(list, input)              a tool call's input -> the subagent id, or undefined
//   installSubagentHooks(transcript, ctx) the transcript's hasSubagent / openSubagent for the
//                                         session `ctx` names; open cards are rebuilt when the
//                                         session's list changes (the button appears once known)
//
// Matching, in order:
//   1. Codex calls carry `agent_id`: the subagent with that id (and only it).
//   2. The prompt, whitespace collapsed: a subagent whose stored prompt
//      equals the call's, or, when it was stored cut at 4000 characters, is
//      a prefix of it.
//   3. The title (the server titles a subagent with its prompt, collapsed
//      and cut with "…"; older ones used the description), trailing "…"
//      dropped: equal to the description, or a prefix of the prompt, or
//      starting with the prompt's first 60 characters.

import { effect, untracked } from '@preact/signals';
import type { SubagentInfo } from '../../../shared/wire.ts';
import { subagentFor } from './subagent-match.ts';
import { openSubagent, subagentsOf } from '../../state/subagents.ts';
import type { RowMeta } from '../prep.ts';
import type { Transcript } from '../transcript.ts';

export { squash, subagentFor } from './subagent-match.ts';

const isAgentCard = (m: RowMeta) => m.tool === 'Task' || m.tool === 'Agent';

/**
 * Wires a transcript's subagent hooks to the session it shows. `ctx` is read
 * in an effect (pass a signal-backed function: the selection), so a new
 * session or a changed list rebuilds the open Task / Agent cards.
 */
export function installSubagentHooks(t: Transcript, ctx: () => { server: string; session: string } | null): () => void {
  const agentFor = (input: unknown) => {
    const c = untracked(ctx);
    const agent = c ? subagentFor(untracked(() => subagentsOf(c.server, c.session)), input) : undefined;
    return c && agent ? { server: c.server, session: c.session, agent } : null;
  };
  t.hooks.hasSubagent = (input) => !!agentFor(input);
  t.hooks.openSubagent = (input) => {
    const ref = agentFor(input);
    if (ref) openSubagent(ref);
  };
  // The list model changes with every session update: rebuild only when this session's list does.
  let prev: { key: string; list: SubagentInfo[] | undefined } | null = null;
  return effect(() => {
    const c = ctx();
    const key = c ? c.server + '\n' + c.session : '';
    const list = c ? subagentsOf(c.server, c.session) : undefined;
    const changed = !!prev && (prev.key !== key || prev.list !== list);
    prev = { key, list };
    if (changed) untracked(() => t.refreshOpen(isAgentCard));
  });
}
