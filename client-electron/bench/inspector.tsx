// The real inspector column beside the benchmark's transcript (--inspector
// on): a synthetic server and session in the session list model, selected,
// with the inspector setting on; the session's summary changes every second
// (activity, messages, cost, updated), as a running session's does, so the
// inspector works while the transcript scrolls and streams.

import { render } from 'preact';
import type { Summary } from '../src/shared/wire.ts';
import { InspectorColumn } from '../src/renderer/inspector/inspector.tsx';
import { appearance } from '../src/renderer/state/appearance.ts';
import { select } from '../src/renderer/state/navigation.ts';
import { list, servers, upsertSummary } from '../src/renderer/state/servers.ts';

export function mountInspector(host: HTMLElement): void {
  const server = 'bench';
  const now = Date.now();
  const iso = (t: number) => new Date(t).toISOString();
  servers.value = [{ view: { id: server, name: 'Bench', url: 'http://127.0.0.1:1', local: true }, status: { kind: 'online' } }];
  list.setServers([{ id: server, name: 'Bench' }]);
  list.setOnline(server, true);
  let s: Summary = {
    id: 'bench-session', title: 'Benchmark session', cwd: '/Users/bench/work/project', project: 'project', gitBranch: 'main',
    createdAt: iso(now - 3_600_000), updatedAt: iso(now), state: 'running', live: true, activity: 'Writing the transcript',
    permissionMode: 'default', pending: 0, messages: 120, managed: true, costUsd: 1.25, model: 'claude-opus', effort: 'high',
    context: { percent: 42, tokens: 84_000, max: 200_000, at: iso(now) },
    tasks: [{ id: 'b1', type: 'shell', description: 'npm run dev', startedAt: iso(now - 600_000) }, { id: 'w1', type: 'monitor', description: 'file watcher', ambient: true, startedAt: iso(now - 900_000) }],
  };
  const child: Summary = { ...s, id: 'bench-child', title: 'A child session', parentId: s.id, state: 'idle', live: false, tasks: undefined, updatedAt: iso(now - 120_000) };
  list.setSessions(server, [s, child]);
  appearance.value = { ...appearance.peek(), inspector: true };
  select({ server, session: s.id });
  document.body.classList.add('with-inspector');
  const el = document.createElement('div');
  el.className = 'bench-inspector';
  host.appendChild(el);
  render(<InspectorColumn />, el);
  let n = 0;
  setInterval(() => {
    n++;
    s = { ...s, updatedAt: new Date().toISOString(), activity: `Writing the transcript (${n})`, messages: s.messages + 1, costUsd: (s.costUsd ?? 0) + 0.01 };
    upsertSummary(server, s);
  }, 1000);
}
