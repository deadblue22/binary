// Subagent lists per session (ServerConnection.subagents), kept in one place:
// the session list model holds them (the sidebar's expanded rows show them),
// and this module loads them for the open session, its inspector and the
// subagent view, and exposes them to other views.
//
// For the transcript's subagent links (Transcript.hooks.hasSubagent /
// openSubagent), whose matching lives with the tool cards:
//
//   subagentsOf(server, session)   // SubagentInfo[] (running first, then newest), undefined until loaded;
//                                  // read inside a render or computed, it re-runs when the list changes
//   openSubagent({ server, session, agent })   // shows that subagent's conversation

import type { SubagentInfo } from '../../shared/wire.ts';
import { NetError } from './net-client.ts';
import { select, type SessionRef } from './navigation.ts';
import { list, listVersion, net, scheduleList, summaryOf } from './servers.ts';
import { sortAgents } from '../sidebar/controller.ts';

/** The session's subagents, running first, then newest first; undefined until loaded. Subscribes the caller (signals). */
export function subagentsOf(server: string, session: string): SubagentInfo[] | undefined {
  void listVersion.value;
  return list.subagents(server, session);
}

/** False once the server showed it predates the subagent API. Subscribes the caller. */
export function supportsSubagents(server: string): boolean {
  void listVersion.value;
  return list.server(server)?.supportsSubagents ?? true;
}

/** Opens a subagent's read-only conversation in the detail column. */
export function openSubagent(ref: SessionRef & { agent: string }): void {
  select(ref);
}

const sameAgents = (a: SubagentInfo[] | undefined, b: SubagentInfo[]) =>
  !!a && a.length === b.length && a.every((x, i) => JSON.stringify(x) === JSON.stringify(b[i]));

const inflight = new Map<string, Promise<void>>();

/** GET /sessions/{id}/subagents into the list model (as the sidebar's expanded rows load them); one request per session at a time. */
export function loadSubagents(server: string, session: string): Promise<void> {
  const e = list.server(server);
  if (!e || !e.supportsSubagents) return Promise.resolve();
  const key = server + '\n' + session;
  const running = inflight.get(key);
  if (running) return running;
  const at = summaryOf(server, session)?.updatedAt ?? '';
  const p = net.call.subagents(server, session).then(
    (raw) => {
      const sorted = sortAgents(raw);
      const cur = list.subagents(server, session);
      list.setSubagents(server, session, sameAgents(cur, sorted) ? cur! : sorted, at);
      scheduleList();
    },
    (err: unknown) => {
      const status = err instanceof NetError ? err.status : undefined;
      if (status === 404 || status === 405) {
        // An older binaryd has no subagent API; for one session on a newer one it just means none.
        list.setSubagents(server, session, [], at, summaryOf(server, session)?.subagentCount !== undefined);
        scheduleList();
      }
      // Anything else keeps what was there; the next load retries.
    },
  ).finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}
