// The app shell's pure parts: notification rules and the badge
// (main/session-watch.ts), the application menu (main/menu-template.ts),
// Previous / Next session (renderer/app/step.ts) and the window frame
// (main/window-state.ts).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SessionWatch, decide, slim, type Note } from '../src/main/session-watch.ts';
import { flatItems, menuTemplate, type MenuItemData } from '../src/main/menu-template.ts';
import { ShortcutSet, type ActionId } from '../src/shared/shortcuts.ts';
import { setLanguage } from '../src/shared/i18n.ts';
import { stepSession, type VisibleRows } from '../src/renderer/app/step.ts';
import { minWidth, usableFrame } from '../src/main/window-state.ts';
import type { Summary } from '../src/shared/wire.ts';
import type { ListRow } from '../src/renderer/state/session-list.ts';
import { readFileSync } from 'node:fs';

const zh = JSON.parse(readFileSync(new URL('../../client/Resources/zh-Hans.json', import.meta.url), 'utf8')) as Record<string, string>;
// As build.mjs merges them: the port's own strings over the Swift table.
const zhMerged = { ...zh, ...(JSON.parse(readFileSync(new URL('../src/zh-Hans.port.json', import.meta.url), 'utf8')) as Record<string, string>) };

function sum(id: string, over: Partial<Summary> = {}): Summary {
  return {
    id, title: 'T ' + id, cwd: '/p', project: 'proj', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
    state: 'idle', live: true, permissionMode: 'default', pending: 0, messages: 1, managed: true, ...over,
  };
}

test('notification rules: first match wins, only for known sessions, only inactive', () => {
  const s = (o: Partial<Summary>) => slim(sum('a', o));
  assert.equal(decide(undefined, s({ pending: 1 }), false), null);
  assert.equal(decide(s({}), s({ pending: 1 }), true), null);
  assert.deepEqual(decide(s({ state: 'running' }), s({ state: 'waiting', pending: 1, activity: 'Write' }), false), { kind: 'Needs approval', body: 'Write' });
  assert.deepEqual(decide(s({}), s({ pending: 1 }), false), { kind: 'Needs approval', body: 'T a' });
  assert.deepEqual(decide(s({ state: 'running' }), s({ state: 'idle', lastSummary: 'Done', preview: 'p' }), false), { kind: 'Finished', body: 'Done' });
  assert.deepEqual(decide(s({ state: 'waiting' }), s({ state: 'idle', preview: 'p' }), false), { kind: 'Finished', body: 'p' });
  assert.deepEqual(decide(s({ state: 'starting' }), s({ state: 'idle' }), false), { kind: 'Finished', body: 'T a' });
  // Not live any more: the process ended, nothing finished.
  assert.equal(decide(s({ state: 'running' }), s({ state: 'idle', live: false }), false), null);
  assert.deepEqual(decide(s({ state: 'running' }), s({ state: 'error', error: 'boom' }), false), { kind: 'Error', body: 'boom' });
  assert.deepEqual(decide(s({ state: 'idle' }), s({ state: 'error' }), false), { kind: 'Error', body: 'T a' });
  assert.equal(decide(s({ state: 'error', pending: 0 }), s({ state: 'error', pending: 0, title: 'x' }), false), null);
  // Pending going up wins over finishing.
  assert.equal(decide(s({ state: 'running' }), s({ state: 'idle', pending: 2 }), false)?.kind, 'Needs approval');
  // Pending going down: nothing.
  assert.equal(decide(s({ state: 'waiting', pending: 1 }), s({ state: 'waiting', pending: 0 }), false), null);
  // Only a change of state or pending counts.
  assert.equal(decide(s({ state: 'external', requiresHandoff: true }), s({ state: 'external', requiresHandoff: false }), false), null);
});

function watch(active = false) {
  const notes: Note[] = [];
  const badges: number[] = [];
  const w = new SessionWatch({ active: () => active, notify: (n) => notes.push(n), badge: (n) => badges.push(n) });
  return { w, notes, badges };
}

test('badge: incremental per update, full lists, removals and server removal', () => {
  const { w, badges } = watch();
  w.handle({ t: 'servers', servers: [{ id: 's1', name: 'Mac', url: 'http://a', local: true }, { id: 's2', name: '', url: 'http://b', local: false }] });
  assert.deepEqual(badges, [0]);
  // The saved list at launch already counts.
  w.handle({ t: 'global', server: 's1', ev: { type: 'sessions', sessions: [sum('a', { pending: 2 }), sum('b')] } });
  assert.equal(w.total(), 2);
  w.handle({ t: 'global', server: 's2', ev: { type: 'session', session: sum('c', { pending: 1 }) } });
  assert.equal(w.total(), 3);
  w.handle({ t: 'global', server: 's1', ev: { type: 'session', session: sum('a', { pending: 0 }) } });
  assert.equal(w.total(), 1);
  w.handle({ t: 'global', server: 's2', ev: { type: 'removed', id: 'c' } });
  assert.equal(w.total(), 0);
  w.handle({ t: 'global', server: 's2', ev: { type: 'removed', id: 'zzz' } });
  // A full list replaces the server's count.
  w.handle({ t: 'global', server: 's2', ev: { type: 'sessions', sessions: [sum('d', { pending: 4 })] } });
  assert.equal(w.total(), 4);
  w.handle({ t: 'global', server: 's1', ev: { type: 'sessions', sessions: [sum('a', { pending: 1 })] } });
  assert.equal(w.total(), 5);
  // A server removed from the list takes its pending with it.
  w.handle({ t: 'servers', servers: [{ id: 's1', name: 'Mac', url: 'http://a', local: true }] });
  assert.equal(w.total(), 1);
  w.reset();
  assert.equal(w.total(), 0);
  // Published only on a change.
  assert.deepEqual(badges, [0, 2, 3, 1, 0, 4, 5, 1, 0]);
});

test('notifications: title, subtitle, identifier, replacing, server names, language', () => {
  const { w, notes } = watch();
  w.handle({ t: 'servers', servers: [{ id: 's1', name: '', url: 'http://a', local: true }] });
  w.handle({ t: 'status', server: 's1', status: { kind: 'online' }, info: { name: 'studio' } as never });
  w.handle({ t: 'global', server: 's1', ev: { type: 'sessions', sessions: [sum('a', { state: 'running', title: 'Fix it' })] } });
  // A full list never notifies; an unknown session doesn't either.
  w.handle({ t: 'global', server: 's1', ev: { type: 'session', session: sum('new', { pending: 1 }) } });
  assert.equal(notes.length, 0);
  w.handle({ t: 'global', server: 's1', ev: { type: 'session', session: sum('a', { state: 'waiting', pending: 1, activity: 'Write file', title: 'Fix it' }) } });
  assert.deepEqual(notes[0], { id: 'a-Needs approval', kind: 'Needs approval', title: 'Needs approval · Fix it', subtitle: 'studio · proj', body: 'Write file', server: 's1', session: 'a' });
  w.handle({ t: 'global', server: 's1', ev: { type: 'session', session: sum('a', { state: 'idle', pending: 0, title: 'Fix it', lastSummary: 'All done' }) } });
  assert.equal(notes[1].title, 'Finished · Fix it');
  assert.equal(notes[1].body, 'All done');
  assert.equal(notes[1].id, 'a-Finished');
  setLanguage('zh', zh);
  try {
    w.handle({ t: 'global', server: 's1', ev: { type: 'session', session: sum('a', { state: 'error', title: 'Fix it', error: 'x' }) } });
    assert.equal(notes[2].title, `${zh['Error']} · Fix it`);
    assert.equal(notes[2].id, `a-${zh['Error']}`);
  } finally {
    setLanguage('en');
  }
  const active = watch(true);
  active.w.handle({ t: 'global', server: 's1', ev: { type: 'sessions', sessions: [sum('a')] } });
  active.w.handle({ t: 'global', server: 's1', ev: { type: 'session', session: sum('a', { pending: 1 }) } });
  assert.equal(active.notes.length, 0);
  assert.equal(active.w.total(), 1);
});

function find(items: MenuItemData[], id: string): MenuItemData | undefined {
  return flatItems(items).find((i) => i.id === id);
}

const labels = (items: MenuItemData[] | undefined) => (items ?? []).map((i) => i.label ?? i.role ?? i.type);

test('menu: every item of the Session, View and File menus, second keys as second items', () => {
  const keys = new ShortcutSet();
  const t = menuTemplate({ platform: 'darwin', appName: 'Binary', keys, enabled: () => true, accelerators: true });
  assert.deepEqual(t.map((m) => m.label ?? m.role), ['Binary', 'File', 'Edit', 'View', 'Session', 'Window', 'Help']);
  assert.deepEqual(labels(t[6].submenu), ['Show Log in Finder']);
  assert.equal(find(t, 'revealLog')!.action, 'revealLog');
  const session = t[4].submenu!;
  assert.deepEqual(labels(session), [
    'Find in Conversation…', 'Search Sessions', 'separator', 'Previous', 'Next', 'Pin or Unpin Session', 'separator',
    'Lower Effort', 'Raise Effort', 'Lower Effort', 'Raise Effort', 'separator', 'Previous Model', 'Next Model',
  ]);
  assert.equal(find(t, 'action:find')!.accelerator, 'Command+F');
  assert.equal(find(t, 'action:togglePin')!.accelerator, 'Command+P');
  assert.equal(find(t, 'action:previousSession')!.accelerator, 'Command+Alt+Up');
  assert.equal(find(t, 'action:lowerEffort:2')!.accelerator, 'Command+Left');
  assert.equal(find(t, 'action:raiseEffort:2')!.accelerator, 'Command+Right');
  assert.equal(find(t, 'action:previousModel:2'), undefined);
  assert.equal(find(t, 'action:biggerText')!.accelerator, 'Command+Plus');
  assert.equal(find(t, 'action:newSession')!.accelerator, 'Command+N');
  assert.equal(find(t, 'settings')!.accelerator, 'Command+,');
  assert.deepEqual(labels(t[3].submenu), ['Bigger Text', 'Smaller Text', 'Default Text Size', 'separator', 'Show Performance', 'separator', 'togglefullscreen']);
  // macOS: accelerators are real (the page drops a doubled run).
  assert.equal(find(t, 'action:find')!.registerAccelerator, undefined);
});

test('menu: Show Performance, a checkbox with ⌥⌘P, checked while the setting is on', () => {
  const off = menuTemplate({ platform: 'darwin', appName: 'Binary', keys: new ShortcutSet(), enabled: () => true, accelerators: true });
  const item = find(off, 'action:performanceHUD')!;
  assert.equal(item.label, 'Show Performance');
  assert.equal(item.action, 'performanceHUD');
  assert.equal(item.type, 'checkbox');
  assert.equal(item.checked, false);
  assert.equal(item.accelerator, 'Command+Alt+P');
  const on = menuTemplate({ platform: 'darwin', appName: 'Binary', keys: new ShortcutSet(), enabled: () => true, accelerators: true, checked: (id) => id === 'performanceHUD' });
  assert.equal(find(on, 'action:performanceHUD')!.checked, true);
  const linux = menuTemplate({ platform: 'linux', appName: 'Binary', keys: new ShortcutSet({ performanceHUD: ['shift cmd p'] }), enabled: () => false, accelerators: true });
  assert.equal(find(linux, 'action:performanceHUD')!.accelerator, 'Control+Shift+P');
  assert.equal(find(linux, 'action:performanceHUD')!.registerAccelerator, false);
  assert.equal(find(linux, 'action:performanceHUD')!.enabled, false);
});

test('menu: shortcuts changed, keys off, recording, other platforms', () => {
  const keys = new ShortcutSet({ previousModel: ['cmd up', 'shift cmd up'], find: [], lowerEffort: ['cmd ['] });
  const t = menuTemplate({ platform: 'darwin', appName: 'Binary', keys, enabled: () => true, accelerators: true });
  assert.equal(find(t, 'action:previousModel:2')!.accelerator, 'Command+Shift+Up');
  assert.equal(find(t, 'action:previousModel:2')!.label, 'Previous Model');
  assert.equal(find(t, 'action:find')!.accelerator, undefined);
  assert.equal(find(t, 'action:lowerEffort:2'), undefined);
  const rec = menuTemplate({ platform: 'darwin', appName: 'Binary', keys, enabled: () => true, accelerators: false });
  assert.ok(flatItems(rec).filter((i) => i.action && i.action !== 'settings').every((i) => !i.accelerator));
  assert.equal(find(rec, 'settings')!.accelerator, 'Command+,');
  const win = menuTemplate({ platform: 'win32', appName: 'Binary', keys: new ShortcutSet(), enabled: () => true, accelerators: true });
  assert.deepEqual(win.map((m) => m.label), ['File', 'Edit', 'View', 'Session', 'Window']);
  assert.equal(find(win, 'action:find')!.accelerator, 'Control+F');
  assert.equal(find(win, 'action:find')!.registerAccelerator, false);
  assert.equal(find(win, 'settings')!.accelerator, 'Control+,');
  assert.ok(labels(win[0].submenu).includes('Settings'));
});

test('menu: enabled per action', () => {
  const on = new Set<ActionId>(['previousSession', 'nextSession', 'biggerText']);
  const t = menuTemplate({ platform: 'darwin', appName: 'Binary', keys: new ShortcutSet(), enabled: (id) => on.has(id), accelerators: true });
  assert.equal(find(t, 'action:previousSession')!.enabled, true);
  assert.equal(find(t, 'action:find')!.enabled, false);
  assert.equal(find(t, 'action:lowerEffort')!.enabled, false);
  assert.equal(find(t, 'action:lowerEffort:2')!.enabled, false);
  assert.equal(find(t, 'action:smallerText')!.enabled, false);
  assert.equal(find(t, 'settings')!.enabled, true);
});

test('menu: in Chinese', () => {
  setLanguage('zh', zhMerged);
  try {
    const t = menuTemplate({ platform: 'darwin', appName: 'Binary', keys: new ShortcutSet(), enabled: () => true, accelerators: true });
    assert.equal(t[4].label, zh['Session']);
    assert.equal(find(t, 'action:find')!.label, zh['Find in Conversation…']);
    assert.equal(find(t, 'action:biggerText')!.label, zh['Bigger Text']);
    assert.equal(find(t, 'action:performanceHUD')!.label, '显示性能信息');
    assert.equal(find(t, 'action:lowerEffort:2')!.label, zh['Lower Effort']);
    assert.equal(find(t, 'action:newSession')!.label, zh['New Session']);
    assert.equal(find(t, 'settings')!.label, zh['Settings'] + '…');
  } finally {
    setLanguage('en');
  }
});

function rowsOf(spec: (string | null)[]): VisibleRows {
  // null: a header row; a string: a session "server/id".
  const rows: ListRow[] = spec.map((x) =>
    x === null
      ? ({ t: 'header' } as ListRow)
      : ({ t: 'session', node: { server: x.split('/')[0], s: { id: x.split('/')[1] } } } as unknown as ListRow),
  );
  return {
    count: () => rows.length,
    rows: (a, b) => rows.slice(a, b),
    indexOf: (server, id) => spec.indexOf(`${server}/${id}`),
  };
}

test('previous / next session over the visible order', () => {
  const list = rowsOf([null, 'a/1', 'a/2', null, 'b/3', null]);
  const ref = (s: string) => ({ server: s.split('/')[0], session: s.split('/')[1] });
  assert.deepEqual(stepSession(list, null, 1), ref('a/1'));
  assert.deepEqual(stepSession(list, null, -1), ref('b/3'));
  assert.deepEqual(stepSession(list, ref('a/2'), 1), ref('b/3'));
  assert.deepEqual(stepSession(list, ref('b/3'), -1), ref('a/2'));
  // At the ends it stays.
  assert.deepEqual(stepSession(list, ref('b/3'), 1), ref('b/3'));
  assert.deepEqual(stepSession(list, ref('a/1'), -1), ref('a/1'));
  // Not shown (filtered out, collapsed): from the start or the end.
  assert.deepEqual(stepSession(list, ref('c/9'), 1), ref('a/1'));
  assert.deepEqual(stepSession(list, ref('c/9'), -1), ref('b/3'));
  assert.equal(stepSession(rowsOf([]), null, 1), null);
  assert.equal(stepSession(rowsOf([null]), null, 1), null);
});

test('window frame: minimum sizes, a frame off every display is dropped', () => {
  assert.equal(minWidth(true), 1040);
  assert.equal(minWidth(false), 760);
  const displays = [{ x: 0, y: 0, width: 1440, height: 900 }];
  assert.deepEqual(usableFrame({ bounds: { x: 100, y: 50, width: 1200, height: 800 }, maximized: false }, displays), { bounds: { x: 100, y: 50, width: 1200, height: 800 }, maximized: false, fullScreen: false });
  assert.deepEqual(usableFrame({ bounds: { x: 3000, y: 50, width: 1200, height: 800 }, maximized: true }, displays), { maximized: true, fullScreen: false });
  assert.deepEqual(usableFrame({ bounds: { x: 100, y: -500, width: 1200, height: 400 } }, displays), { maximized: false, fullScreen: false });
  assert.deepEqual(usableFrame('junk', displays), {});
  assert.deepEqual(usableFrame({ bounds: { x: 'a' } }, displays), { maximized: false, fullScreen: false });
});

test('agent notifications: hide previews by default and only suppress the visible session', () => {
  const notes: Note[] = [];
  let previews = false;
  const w = new SessionWatch({
    active: () => true, viewing: (server, session) => server === 'mac' && session === 's',
    previews: () => previews, notify: n => notes.push(n), badge: () => {},
  });
  const ev = { type: 'agentNotification', title: 'Review', message: 'Check CI', session: 's', id: 'x', at: 1, priority: 'normal' } as const;
  w.handle({ t: 'global', server: 'mac', ev });
  assert.equal(notes.length, 0);
  w.handle({ t: 'global', server: 'ssh', ev });
  assert.equal(notes[0].title, 'Agent update');
  assert.equal(notes[0].session, 's');
  assert.equal(notes[0].server, 'ssh');
  assert.doesNotMatch(JSON.stringify(notes[0]), /Review|Check CI/);
  previews = true;
  w.handle({ t: 'global', server: 'mac', ev: { ...ev, session: 'other', priority: 'high' } });
  assert.equal(notes[1].title, 'Agent needs attention');
  assert.equal(notes[1].subtitle, 'Review');
  assert.equal(notes[1].body, 'Check CI');
});
