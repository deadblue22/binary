import { createServer, type RequestListener } from 'node:http';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { build, control, listen, socket, type Fleet, type Snapshot } from './control.js';
import { Text } from './i18n.js';
import type { Manager, Summary } from './manager.js';

export async function runtime(id: string, m: Manager, handler: RequestListener) {
  if (!/^[0-9a-f]{12}$/.test(id)) throw Error('Invalid runtime id');
  const home = m.cfg.dir;
  const version = build();
  const api = createServer(handler);
  api.requestTimeout = 0;
  await listen(api, socket(home, id));
  let role: 'standby' | 'active' | 'draining' = 'standby';
  let command = false;
  const snapshot = (ids: string[]): Snapshot => ({
    notices: m.notices.snapshot(),
    usage: m.cachedUsage(),
    busy: m.runtimeBusy(),
    sessions: ids.map(key => ({ summary: m.summary(key)!, record: m.store.get(key) })).filter(row => row.summary),
  });
  const sync = (data: Snapshot) => {
    m.importUsage(data.usage);
    m.importNotices(data.notices ?? []);
    const sums: Summary[] = [];
    for (const { summary, record } of data.sessions) {
      if (record) m.store.importSession(record);
      if (summary.seenAt) m.store.markSeen(summary.id, summary.seenAt);
      sums.push(summary);
    }
    m.setRemote(sums);
  };
  const stop = async () => {
    if (m.closing) return;
    await m.shutdown();
    api.close();
    api.closeAllConnections();
    process.exit(0);
  };
  process.on('SIGTERM', () => void stop());
  process.on('SIGINT', () => void stop());
  // Do not leave a warming candidate behind if its gateway died before commit.
  const orphan = setInterval(() => {
    try {
      const f: Fleet = JSON.parse(readFileSync(join(home, 'runtimes.json'), 'utf8'));
      if (f.active.id === id || f.draining.some(r => r.id === id)) return;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return;
    }
    if (role !== 'active' && !command && !m.runtimeBusy().length) void stop();
  }, 120_000);
  orphan.unref();
  await control(socket(home, id + '.ctl'), async (action, body) => {
    if (action === 'status') return { ...version, sdk: m.sdk?.current, role, pid: process.pid, busy: m.runtimeBusy(), installing: m.installingAgent() };
    if (command || m.closing) throw Error('Runtime is changing ownership');
    command = true;
    try {
      const data = JSON.parse(body, (_, v) => v?.__binaryText === true ? new Text(v.key, v.params) : v);
      switch (action) {
        case 'drain': {
          if (data.sdk && !m.sdk?.canSwitch) throw Error('SDK update cancelled');
          if (m.installingAgent()) throw Error('Agent installation in progress');
          m.sdk?.stop();
          await m.closeIdle();
          m.store.suspend();
          role = 'draining';
          return m.runtimeBusy();
        }
        case 'snapshot':
          if (data.release?.length) await m.closeIdle(data.release);
          // Keep localization keys across the private wire.
          return JSON.parse(JSON.stringify(snapshot(data.ids), (_, v) =>
            v instanceof Text ? { __binaryText: true, key: v.key, params: v.params } : v));
        case 'activate': {
          const first = role === 'standby';
          if (role !== 'active') m.store.activate(first);
          role = 'active';
          m.sdk?.start();
          sync(data);
          if (first) m.finishWarmup();
          if (first && data.resume) void m.resumeInterrupted().catch(err => m.log(String(err)));
          return;
        }
        case 'sync':
          if (role !== 'active') throw Error('Inactive runtime');
          sync(data);
          if (data.flush) m.store.flush();
          return;
        case 'stop':
          if (m.runtimeBusy().length || m.installingAgent()) throw Error('Runtime is busy');
          setImmediate(() => void stop());
          return;
        default: throw Error('Unknown runtime action');
      }
    } finally { command = false; }
  });
}
