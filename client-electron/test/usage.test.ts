// Plan usage (renderer/inspector/usage-model.ts, state/usage.ts): which
// agents count and in what order, the footer's server choice and rows, the
// hover panel, the store fed by `/info` and the usage events, and the
// window row's formatting.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as U from '../src/renderer/inspector/usage-model.ts';
import { planReset, planWindow } from '../src/renderer/ui/format.ts';
import type { PlanUsage } from '../src/shared/wire.ts';

Object.assign(globalThis, { requestAnimationFrame: (f: () => void) => setTimeout(f, 0) });
const { onUsageMessage, usageByServer } = await import('../src/renderer/state/usage.ts');

const NOW = Date.parse('2026-12-21T12:00:00Z');
const plan = (o: Partial<PlanUsage> = {}): PlanUsage => ({
  available: true, at: '2026-12-21T11:58:00Z', plan: 'max',
  windows: [{ kind: 'five_hour', percent: 12 }, { kind: 'seven_day', percent: 85.4, resetsAt: '2026-12-24T09:00:00Z' }], ...o,
});

test('only usage that is available and has windows counts; Claude, then Codex, then Antigravity', () => {
  assert.deepEqual(U.usages(undefined), []);
  const u = { usage: plan(), agentUsage: { agy: plan({ plan: undefined }), codex: plan({ available: false }) } };
  assert.deepEqual(U.usages(u).map((x) => x.agent), ['claude', 'agy']);
  const all = { usage: plan(), agentUsage: { agy: plan(), codex: plan() } };
  assert.deepEqual(U.usages(all).map((x) => x.agent), ['claude', 'codex', 'agy']);
  assert.deepEqual(U.usages({ usage: plan({ windows: [] }), agentUsage: {} }), []);
});

test('footer server: the pinned one, else the selected session\'s, else the first with usage', () => {
  assert.equal(U.footerServer(['a', 'b'], 'b', 'a'), 'b');
  assert.equal(U.footerServer(['a', 'b'], '', 'b'), 'b');
  assert.equal(U.footerServer(['a', 'b'], 'gone', 'c'), 'a', 'a pinned server without usage, a selection elsewhere');
  assert.equal(U.footerServer([], '', 'a'), undefined);
});

test('each footer ring includes both limits when multiple agents are present', () => {
  const agents = U.usages({ usage: plan(), agentUsage: { codex: plan(), agy: plan({ windows: [{ kind: 'seven_day', percent: 0 }] }) } });
  const rings = agents.map(a => U.usageArcs(a.usage));
  assert.deepEqual(rings[0], rings[1]);
  assert.deepEqual(rings[0].map(a => [a.window.kind, a.window.percent, a.start, a.sweep]), [
    ['five_hour', 12, -50, 100], ['seven_day', 85.4, 70, 220],
  ]);
  assert.deepEqual(rings[2], [{ window: { kind: 'seven_day', percent: 0 }, start: 0, sweep: 360 }]);
});

test('single windows use the entire ring and additional model limits stay off the dial', () => {
  const five = { kind: 'five_hour', percent: 100 };
  const other = { kind: 'seven_day_opus', percent: 7 };
  for (const window of [five, other]) {
    assert.deepEqual(U.usageArcs(plan({ windows: [window] })), [{ window, start: 0, sweep: 360 }]);
  }
  const mixed = plan({ windows: [other, ...plan().windows.reverse()] });
  assert.deepEqual(U.usageArcs(mixed).map(a => a.window.kind), ['five_hour', 'seven_day']);
  assert.deepEqual(U.usageArcs(plan({ windows: [] })), []);
});

test('hover panel: plan names and empty state', () => {
  assert.equal(U.planName('max'), 'Max');
  assert.equal(U.planName('team plan'), 'Team Plan');
  assert.equal(U.noUsageText(), 'No plan usage (API key, or not read yet)');
});

test('window row: percent rounded, warning from 80%, the bar never empty', () => {
  assert.equal(U.percentText(59.6), '60%');
  assert.equal(U.usageWarns(79.9), false);
  assert.equal(U.usageWarns(80), true);
  assert.equal(U.barFraction(-3), 0);
  assert.equal(U.barFraction(130), 1);
  assert.equal(U.barFraction(37), 0.37);
});

test('plan window formatting: "resets" with a time within a day, a date beyond; the countdown until then', () => {
  const soon = new Date(NOW + (3 * 60 + 12) * 60_000).toISOString();
  assert.match(planReset({ percent: 1, resetsAt: soon }, NOW)!, /^resets \d{1,2}:\d{2}\s(AM|PM) · in 3 h 12 min$/);
  assert.match(planReset({ percent: 1, resetsAt: new Date(NOW + 2 * 86_400_000).toISOString() }, NOW)!, /^resets \d{1,2}\/\d{1,2}, \d{1,2}:\d{2}\s(AM|PM) · in 2 d 0 h$/);
  assert.equal(planReset({ percent: 1 }, NOW), undefined);
  assert.match(planReset({ percent: 1, resetsAt: new Date(NOW - 60_000).toISOString() }, NOW)!, /^resets [^·]+$/, 'no countdown once passed');
  assert.match(planWindow({ percent: 85.4, resetsAt: new Date(NOW + 2 * 86_400_000).toISOString() }, NOW), /^85% · resets \d{1,2}\/\d{1,2} · in 2 d 0 h$/);
});

test('the store: /info usage, then usage and agentUsage events; other values are ignored', () => {
  const info = { name: 'S', hostname: 'h', os: 'darwin', arch: 'arm64', version: '1', claudeVersion: '1', home: '/h', models: [], effortLevels: [], permissionModes: [], defaultPermissionMode: 'default' };
  onUsageMessage({ t: 'status', server: 's1', status: { kind: 'online' }, info: { ...info, usage: plan({ plan: 'pro' }), agentUsage: { codex: plan() } } });
  assert.equal(usageByServer.value.get('s1')?.usage?.plan, 'pro');
  assert.ok(usageByServer.value.get('s1')?.agentUsage.codex);
  onUsageMessage({ t: 'global', server: 's1', ev: { type: 'usage', usage: plan({ plan: 'max' }) } });
  assert.equal(usageByServer.value.get('s1')?.usage?.plan, 'max');
  onUsageMessage({ t: 'global', server: 's1', ev: { type: 'agentUsage', agent: 'agy', usage: plan() } });
  assert.deepEqual(Object.keys(usageByServer.value.get('s1')!.agentUsage).sort(), ['agy', 'codex']);
  const before = usageByServer.value;
  onUsageMessage({ t: 'global', server: 's1', ev: { type: 'usage', usage: null } });
  onUsageMessage({ t: 'status', server: 's1', status: { kind: 'online' }, info });
  assert.equal(usageByServer.value, before, 'nothing to change');
  // A server removed from the list takes its usage with it.
  onUsageMessage({ t: 'servers', servers: [] });
  assert.equal(usageByServer.value.size, 0);
});

test('Antigravity shows weekly limits first and keeps each reset with its own pool', () => {
  const windows = [
    { kind: '3p-5h', percent: 0 },
    { kind: 'five_hour', percent: 7 },
    { kind: '3p-weekly', percent: 100, resetsAt: '2026-12-22T12:00:00Z' },
    { kind: 'seven_day', percent: 6 },
    { kind: 'extra', percent: 8 },
  ];
  assert.deepEqual(U.agyQuotaGroups(plan({ windows })), [
    { label: 'Week', rows: [{ name: 'Gemini', window: windows[3] }, { name: 'Claude & GPT', window: windows[2] }] },
    { label: '5 hours', rows: [{ name: 'Gemini', window: windows[1] }, { name: 'Claude & GPT', window: windows[0] }] },
    { label: 'Other limits', rows: [{ name: 'extra', window: windows[4] }] },
  ]);
  assert.deepEqual(U.agyQuotaGroups(plan({ windows: [windows[0]] })), [
    { label: '5 hours', rows: [{ name: 'Claude & GPT', window: windows[0] }] },
  ]);
  assert.equal(windows[0].kind, '3p-5h');
});

test('compact reset countdown omits zero units and handles stale or missing reset times', () => {
  const after = (minutes: number) => U.resetIn(new Date(NOW + minutes * 60_000).toISOString(), NOW);
  assert.equal(after(5 * 1440 + 18 * 60), '5d 18h');
  assert.equal(after(1440 + 10), '1d');
  assert.equal(after(292), '4h 52m');
  assert.equal(after(60), '1h');
  assert.equal(after(35), '35m');
  assert.equal(after(0.5), '<1m');
  assert.equal(after(-30), '—');
  assert.equal(U.resetIn('invalid'), '—');
  assert.equal(U.resetIn(), '—');
});
