// Plan usage per server (ServerConnection.usage / agentUsage): from `/info`
// (the status message's info), the `usage` and `agentUsage` events, and the
// network process's 300 s `GET /usage` poll, whose answers arrive as those
// events too. A forced refresh (`?refresh=1&probe=1`) shows a spinner until
// it answers. The footer's server choice (@AppStorage usageServer) is kept
// in localStorage.

import { signal } from '@preact/signals';
import type { NetToRenderer } from '../../shared/protocol.ts';
import { isPlanUsage, type ServerUsage } from '../inspector/usage-model.ts';
import { net } from './servers.ts';

export const usageByServer = signal<ReadonlyMap<string, ServerUsage>>(new Map());
/** Servers whose forced refresh is on its way. */
export const refreshingUsage = signal<ReadonlySet<string>>(new Set());

const KEY = 'usageServer';
/** The server the footer is pinned to ("" follows the selected session). */
export const pinnedUsageServer = signal(typeof localStorage !== 'undefined' ? (localStorage.getItem(KEY) ?? '') : '');

export function pinUsageServer(id: string): void {
  pinnedUsageServer.value = id;
  if (id) localStorage.setItem(KEY, id);
  else localStorage.removeItem(KEY);
}

function patch(server: string, f: (u: ServerUsage) => ServerUsage | null): void {
  const cur = usageByServer.peek().get(server) ?? { agentUsage: {} };
  const next = f(cur);
  if (!next) return;
  const m = new Map(usageByServer.peek());
  m.set(server, next);
  usageByServer.value = m;
}

/** Applies one network message; exported for tests that feed events. */
export function onUsageMessage(m: NetToRenderer): void {
  if (m.t === 'status' && m.info) {
    const { usage, agentUsage } = m.info;
    if (!isPlanUsage(usage) && !agentUsage) return;
    patch(m.server, (u) => ({
      usage: isPlanUsage(usage) ? usage : u.usage,
      agentUsage: { ...u.agentUsage, ...Object.fromEntries(Object.entries(agentUsage ?? {}).filter(([, v]) => isPlanUsage(v))) },
    }));
  } else if (m.t === 'global') {
    const ev = m.ev;
    if (ev.type === 'usage' && isPlanUsage(ev.usage)) {
      const usage = ev.usage;
      patch(m.server, (u) => (u.usage === usage ? null : { ...u, usage }));
    } else if (ev.type === 'agentUsage' && isPlanUsage(ev.usage)) {
      const usage = ev.usage;
      patch(m.server, (u) => ({ ...u, agentUsage: { ...u.agentUsage, [ev.agent]: usage } }));
    }
  } else if (m.t === 'servers') {
    const ids = new Set(m.servers.map((s) => s.id));
    const cur = usageByServer.peek();
    if ([...cur.keys()].some((k) => !ids.has(k))) usageByServer.value = new Map([...cur].filter(([k]) => ids.has(k)));
  }
}

let started = false;

export function startUsage(): void {
  if (started) return;
  started = true;
  net.on(onUsageMessage);
}

/** GET /usage now; `force` reads it again on the server (`refresh=1&probe=1`) and spins until it answers. */
export async function refreshUsage(server: string, force: boolean): Promise<void> {
  if (force) {
    if (refreshingUsage.peek().has(server)) return;
    refreshingUsage.value = new Set([...refreshingUsage.peek(), server]);
  }
  try {
    await net.call.refreshUsage(server, force);
  } catch {
    // As the Swift client: a failed read keeps what was shown.
  } finally {
    if (force) {
      const s = new Set(refreshingUsage.peek());
      s.delete(server);
      refreshingUsage.value = s;
    }
  }
}
