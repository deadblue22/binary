import { test } from 'node:test';
import assert from 'node:assert/strict';
import { placePopover } from '../src/renderer/ui/place.ts';
import { toTemplate } from '../src/shared/menu.ts';
import { canHideServer, nextHidden } from '../src/renderer/state/server-visibility.ts';
import { ACTION_IDS, actionEnabled, registerAction, runAction, shortcutLabel, withShortcut, setShortcutLabeler } from '../src/renderer/state/actions.ts';
import { statusChipText, statusDotClass, statusDotHelp, serverDotClass } from '../src/renderer/ui/status.ts';
import { formatBytes } from '../src/renderer/settings/local-cache.ts';
import { signal } from '@preact/signals';

test('popover placement: below when it fits or has the room, else above; capped; kept in the window', () => {
  const vp = { width: 1000, height: 800 };
  const below = placePopover({ left: 100, top: 100, width: 40, height: 20 }, { width: 300, height: 200 }, vp);
  assert.deepEqual(below, { top: 126, left: 8, maxHeight: 666, side: 'below' });
  const above = placePopover({ left: 900, top: 700, width: 40, height: 20 }, { width: 300, height: 400 }, vp);
  assert.equal(above.side, 'above');
  assert.equal(above.top, 700 - 6 - 400);
  assert.equal(above.left, 1000 - 8 - 300);
  // Not enough room either way: the roomier side, height capped there.
  const tall = placePopover({ left: 400, top: 300, width: 40, height: 20 }, { width: 200, height: 2000 }, vp);
  assert.equal(tall.side, 'below');
  assert.equal(tall.maxHeight, 800 - 320 - 6 - 8);
  const mid = { left: 400, top: 500, width: 40, height: 20 };
  assert.equal(placePopover(mid, { width: 200, height: 100 }, vp).side, 'below');
  assert.equal(placePopover(mid, { width: 200, height: 100 }, vp, { tallest: 600 }).side, 'above');
});

test('native menu template: ids, checkmarks, disabled, headers, submenus, tidy separators', () => {
  const picked: string[] = [];
  const t = toTemplate([
    { type: 'separator' },
    { type: 'header', label: 'Sort' },
    { id: 'a', label: 'A', checked: true },
    { id: 'b', label: 'B', enabled: false, accelerator: 'CmdOrCtrl+B' },
    { type: 'separator' },
    { type: 'separator' },
    { type: 'submenu', label: 'More', items: [{ id: 'c', label: 'C' }] },
    { type: 'separator' },
  ], (id) => picked.push(id), 'darwin');
  assert.deepEqual(t.map((x) => x.type ?? 'normal'), ['header', 'checkbox', 'normal', 'separator', 'submenu']);
  assert.equal(t[1].checked, true);
  assert.equal(t[2].enabled, false);
  assert.equal(t[2].registerAccelerator, false);
  t[1].click!();
  t[4].submenu![0].click!();
  assert.deepEqual(picked, ['a', 'c']);
  assert.deepEqual(toTemplate([{ type: 'header', label: 'H' }], () => {}, 'linux')[0], { label: 'H', enabled: false });
});

test('Show in Sidebar: the last visible server stays', () => {
  const all = ['a', 'b'];
  let h: ReadonlySet<string> = new Set();
  assert.equal(canHideServer('a', all, h), true);
  h = nextHidden(h, 'a', true, all);
  assert.deepEqual([...h], ['a']);
  assert.equal(canHideServer('b', all, h), false);
  assert.equal(nextHidden(h, 'b', true, all), h);
  assert.deepEqual([...nextHidden(h, 'a', false, all)], []);
});

test('actions registry: register, enabled signal, run, replace and remove', () => {
  assert.ok(ACTION_IDS.includes('biggerText') && ACTION_IDS.includes('performanceHUD') && ACTION_IDS.includes('togglePin') && ACTION_IDS.length === 20);
  const on = signal(true);
  let ran = 0;
  const off = registerAction('find', { run: () => ran++, enabled: () => on.value });
  const en = actionEnabled('find');
  assert.equal(en.value, true);
  assert.equal(runAction('find'), true);
  on.value = false;
  assert.equal(en.value, false);
  assert.equal(runAction('find'), false);
  const off2 = registerAction('find', { run: () => (ran += 10) });
  off(); // stale: doesn't remove the newer one
  assert.equal(runAction('find'), true);
  off2();
  assert.equal(en.value, false);
  assert.equal(runAction('find'), false);
  assert.equal(ran, 11);
  assert.equal(shortcutLabel('biggerText', 'smallerText', 'defaultTextSize'), '⌘+ / ⌘- / ⌘0');
  assert.equal(withShortcut('New Session', 'newSession'), 'New Session (⌘N)');
  setShortcutLabeler((id) => (id === 'newSession' ? undefined : 'X'));
  assert.equal(withShortcut('New Session', 'newSession'), 'New Session');
});

test('status helpers: dots, chips, server dots', () => {
  assert.equal(statusDotClass('starting', false, false), 'ind dot dot-running');
  assert.equal(statusDotClass('idle', true, false), 'ind dot dot-live');
  assert.equal(statusDotClass('idle', false, false), 'ind dot dot-idle');
  assert.equal(statusDotClass('idle', false, true), 'ind dot dot-background');
  assert.equal(statusDotHelp('idle', true, false), 'Idle · process running');
  assert.equal(statusChipText('waiting on the long review'), 'waiting on the lo…');
  assert.equal(serverDotClass({ kind: 'offline' }), 'sdot offline');
});

test('cache size text (ByteCountFormatter, file style)', () => {
  assert.equal(formatBytes(0), 'Zero KB');
  assert.equal(formatBytes(512_000), '512 KB');
  assert.equal(formatBytes(12_345_678), '12.3 MB');
  assert.equal(formatBytes(1_500_000_000), '1.5 GB');
});
