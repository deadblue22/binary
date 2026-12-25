import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ACTION_IDS, ACTION_TITLES, CMD, CTRL, DEFAULTS, OPT, SHIFT, SHORTCUT_GROUPS, RunDeduper, ShortcutSet, chord, chordAccelerator, chordFromKey, chordLabel, chordText,
  isReserved, parseChord, type KeyLike,
} from '../src/shared/shortcuts.ts';

const key = (k: Partial<KeyLike> & { key: string; code: string }): KeyLike => ({ metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...k });
const text = (c: ReturnType<typeof chordFromKey>) => (c ? chordText(c) : null);

test('chord text: modifiers in the order ctrl opt shift cmd, round trip', () => {
  assert.equal(chordText(chord('up', CMD | OPT)), 'opt cmd up');
  assert.equal(chordText(chord('f', CMD | CTRL | SHIFT | OPT)), 'ctrl opt shift cmd f');
  for (const t of ['cmd n', 'opt cmd up', 'shift cmd g', 'cmd +', 'ctrl cmd f', 'cmd [']) assert.equal(chordText(parseChord(t)!), t);
  assert.equal(chordText(parseChord('cmd opt up')!), 'opt cmd up');
  for (const bad of ['', 'cmd', 'cmd ab', 'hyper n', 'cmd upp', 42, null]) assert.equal(parseChord(bad), null);
});

test('labels and accelerators per platform', () => {
  assert.equal(chordLabel(chord('up', CMD | OPT), 'darwin'), '⌥⌘↑');
  assert.equal(chordLabel(chord('g', CMD | SHIFT), 'darwin'), '⇧⌘G');
  assert.equal(chordLabel(chord('f', CMD | CTRL), 'darwin'), '⌃⌘F');
  assert.equal(chordLabel(chord('+'), 'darwin'), '⌘+');
  assert.equal(chordLabel(chord('up', CMD | OPT), 'win32'), 'Ctrl+Alt+↑');
  assert.equal(chordLabel(chord('g', CMD | SHIFT), 'linux'), 'Ctrl+Shift+G');
  assert.equal(chordLabel(chord('f', CMD | CTRL), 'win32'), 'Win+Ctrl+F');
  assert.equal(chordAccelerator(chord('up', CMD | OPT), 'darwin'), 'Command+Alt+Up');
  assert.equal(chordAccelerator(chord('+'), 'darwin'), 'Command+Plus');
  assert.equal(chordAccelerator(chord('['), 'linux'), 'Control+[');
  assert.equal(chordAccelerator(chord('f', CMD | CTRL), 'linux'), 'Super+Control+F');
});

test('reserved chords', () => {
  for (const k of 'qwhm,cvxza`se') assert.ok(isReserved(chord(k)), k);
  for (const k of '0123456789hw') assert.ok(isReserved(chord(k, CMD | OPT)), 'opt cmd ' + k);
  assert.ok(isReserved(chord('z', CMD | SHIFT)));
  assert.ok(isReserved(chord('f', CMD | CTRL)));
  assert.ok(!isReserved(chord('n')));
  assert.ok(!isReserved(chord('i', CMD | OPT)));
});

test('a key press: Latin layout, ⌘= as +, ⌘ or ⌃ required, platform mapping', () => {
  const mac = (k: Partial<KeyLike> & { key: string; code: string }) => text(chordFromKey(key(k), 'darwin'));
  assert.equal(mac({ key: 'n', code: 'KeyN', metaKey: true }), 'cmd n');
  // Russian layout: the key's Latin letter.
  assert.equal(mac({ key: 'т', code: 'KeyN', metaKey: true }), 'cmd n');
  // ⌥ changes the character (⌥⌘I gives a dead key): the key's position.
  assert.equal(mac({ key: 'Dead', code: 'KeyI', metaKey: true, altKey: true }), 'opt cmd i');
  assert.equal(mac({ key: 'G', code: 'KeyG', metaKey: true, shiftKey: true }), 'shift cmd g');
  // AZERTY: the typed Latin letter, not the US position.
  assert.equal(mac({ key: 'a', code: 'KeyQ', metaKey: true }), 'cmd a');
  assert.equal(mac({ key: 'A', code: 'KeyQ', metaKey: true, shiftKey: true }), 'shift cmd a');
  assert.equal(mac({ key: '=', code: 'Equal', metaKey: true }), 'cmd +');
  assert.equal(mac({ key: '+', code: 'Equal', metaKey: true, shiftKey: true }), 'cmd +');
  assert.equal(mac({ key: '=', code: 'Equal', metaKey: true, altKey: true }), 'opt cmd =');
  assert.equal(mac({ key: 'ArrowUp', code: 'ArrowUp', metaKey: true, altKey: true }), 'opt cmd up');
  assert.equal(mac({ key: '[', code: 'BracketLeft', metaKey: true }), 'cmd [');
  assert.equal(mac({ key: 'f', code: 'KeyF', metaKey: true, ctrlKey: true }), 'ctrl cmd f');
  assert.equal(mac({ key: 'n', code: 'KeyN' }), null);
  assert.equal(mac({ key: 'n', code: 'KeyN', altKey: true }), null);
  assert.equal(mac({ key: 'F5', code: 'F5', metaKey: true }), null);
  assert.equal(mac({ key: ' ', code: 'Space', metaKey: true }), null);
  assert.equal(mac({ key: 'Enter', code: 'Enter', metaKey: true }), null);
  // Windows / Linux: Ctrl is ⌘, the Windows key is ⌃.
  assert.equal(text(chordFromKey(key({ key: 'n', code: 'KeyN', ctrlKey: true }), 'win32')), 'cmd n');
  assert.equal(text(chordFromKey(key({ key: 'n', code: 'KeyN', metaKey: true }), 'linux')), 'ctrl n');
  assert.equal(text(chordFromKey(key({ key: 'n', code: 'KeyN', metaKey: true }), 'win32')), 'ctrl n');
});

test('store: defaults, overrides only, unknown and extra keys dropped', () => {
  const s = new ShortcutSet();
  assert.deepEqual(s.toJSON(), {});
  assert.equal(s.owner(chord('n')), 'newSession');
  assert.deepEqual(s.keys('lowerEffort').map(chordText), ['cmd [', 'cmd left']);
  const loaded = new ShortcutSet({ newSession: ['ctrl cmd n'], bogus: ['cmd y'], find: ['cmd y', 'cmd u'], nextModel: [], lowerEffort: ['cmd 1', 'cmd 2', 'cmd 3'], toggleSidebar: 'cmd b' });
  assert.deepEqual(loaded.keys('newSession').map(chordText), ['ctrl cmd n']);
  assert.deepEqual(loaded.keys('find').map(chordText), ['cmd y']);
  assert.deepEqual(loaded.keys('nextModel'), []);
  assert.deepEqual(loaded.keys('lowerEffort').map(chordText), ['cmd 1', 'cmd 2']);
  assert.deepEqual(loaded.toJSON(), { find: ['cmd y'], lowerEffort: ['cmd 1', 'cmd 2'], newSession: ['ctrl cmd n'], nextModel: [] });
});

test('assigning takes the chord from its owner; back to the defaults drops the override', () => {
  const s = new ShortcutSet();
  s.assign(chord('n'), 'find', 0);
  assert.deepEqual(s.keys('find').map(chordText), ['cmd n']);
  assert.deepEqual(s.keys('newSession'), []);
  assert.equal(s.changedCount, 2);
  s.assign(chord('f'), 'find', 0);
  assert.deepEqual(s.toJSON(), { newSession: [] });
  // A second key, then moving it to the first slot.
  s.assign(chord('u'), 'raiseEffort', 1);
  assert.deepEqual(s.keys('raiseEffort').map(chordText), ['cmd ]', 'cmd u']);
  s.assign(chord('u'), 'raiseEffort', 0);
  assert.deepEqual(s.keys('raiseEffort').map(chordText), ['cmd u']);
  // A one-key action never gets two.
  s.assign(chord('j'), 'searchSessions', 1);
  assert.deepEqual(s.keys('searchSessions').map(chordText), ['cmd k']);
});

test('reset is refused while another action holds a default; Restore Defaults resets all', () => {
  const s = new ShortcutSet();
  s.assign(chord('y'), 'find', 0);
  s.assign(chord('f'), 'searchSessions', 0);
  const r = s.reset('find');
  assert.equal(chordText(r!.chord), 'cmd f');
  assert.equal(r!.owner, 'searchSessions');
  assert.deepEqual(s.keys('find').map(chordText), ['cmd y']);
  assert.equal(s.reset('searchSessions'), null);
  assert.equal(s.reset('find'), null);
  assert.deepEqual(s.toJSON(), {});
  s.remove(chord('n'), 'newSession');
  s.resetAll();
  assert.deepEqual(s.toJSON(), {});
});

test('⌘+arrows: off removes every one, on restores the free defaults', () => {
  const s = new ShortcutSet();
  assert.equal(s.commandArrows, true);
  s.commandArrows = false;
  assert.equal(s.commandArrows, false);
  assert.deepEqual(s.keys('lowerEffort').map(chordText), ['cmd [']);
  assert.deepEqual(s.keys('previousModel'), []);
  assert.deepEqual(Object.keys(s.toJSON()), ['lowerEffort', 'nextModel', 'previousModel', 'raiseEffort']);
  // ⌘↑ taken meanwhile by another action: it stays there.
  s.assign(chord('up'), 'previousSession', 0);
  s.commandArrows = true;
  assert.equal(s.owner(chord('up')), 'previousSession');
  assert.deepEqual(s.keys('previousModel'), []);
  assert.deepEqual(s.keys('lowerEffort').map(chordText), ['cmd [', 'cmd left']);
  // Moving a chord into an action with no room does not drop its first key.
  const full = new ShortcutSet({ lowerEffort: ['cmd 1', 'cmd 2'] });
  full.commandArrows = true;
  assert.deepEqual(full.keys('lowerEffort').map(chordText), ['cmd 1', 'cmd 2']);
});

test('pin defaults to ⌘P, leaves plain P free and respects saved assignments', () => {
  const s = new ShortcutSet();
  for (const platform of ['darwin', 'win32', 'linux']) {
    const mac = platform === 'darwin';
    const press = chordFromKey(key({ key: 'p', code: 'KeyP', metaKey: mac, ctrlKey: !mac }), platform)!;
    assert.equal(chordLabel(press, platform), mac ? '⌘P' : 'Ctrl+P');
    assert.equal(s.owner(press), 'togglePin');
    assert.equal(chordFromKey(key({ key: 'P', code: 'KeyP', shiftKey: true }), platform), null);
    assert.equal(chordFromKey(key({ key: 'p', code: 'KeyP', altKey: true }), platform), null);
  }
  assert.equal(s.index().has('p'), false);
  assert.equal(s.index().get('cmd p'), 'togglePin');
  assert.equal(new ShortcutSet({ nextSession: ['cmd p'] }).index().get('cmd p'), 'nextSession');
  assert.equal(new ShortcutSet({ togglePin: ['cmd y'] }).owner(chord('y')), 'togglePin');
  s.remove(chord('p'), 'togglePin');
  assert.deepEqual(new ShortcutSet(s.toJSON()).keys('togglePin'), []);
});

test('Show Performance: ⌥⌘P by default (Ctrl+Alt+P elsewhere), in the View group, configurable like the others', () => {
  assert.deepEqual(DEFAULTS.performanceHUD.map(chordText), ['opt cmd p']);
  assert.ok(!isReserved(chord('p', CMD | OPT)));
  assert.equal(ACTION_TITLES.performanceHUD, 'Show Performance');
  assert.equal(chordLabel(chord('p', CMD | OPT), 'darwin'), '⌥⌘P');
  assert.equal(chordLabel(chord('p', CMD | OPT), 'win32'), 'Ctrl+Alt+P');
  assert.equal(chordAccelerator(chord('p', CMD | OPT), 'linux'), 'Control+Alt+P');
  assert.deepEqual(SHORTCUT_GROUPS.find((g) => g.title === 'View')!.actions, ['toggleSidebar', 'sessionInfo', 'biggerText', 'smallerText', 'defaultTextSize', 'performanceHUD']);
  // The defaults hold no chord twice.
  const all = ACTION_IDS.flatMap((id) => DEFAULTS[id].map(chordText));
  assert.equal(new Set(all).size, all.length);
  const s = new ShortcutSet();
  assert.equal(s.index().get('opt cmd p'), 'performanceHUD');
  assert.equal(chordText(chordFromKey(key({ key: 'π', code: 'KeyP', metaKey: true, altKey: true }), 'darwin')!), 'opt cmd p');
  assert.equal(chordText(chordFromKey(key({ key: 'p', code: 'KeyP', ctrlKey: true, altKey: true }), 'win32')!), 'opt cmd p');
  s.assign(chord('y', CMD | OPT), 'performanceHUD', 0);
  assert.deepEqual(new ShortcutSet(s.toJSON()).keys('performanceHUD').map(chordText), ['opt cmd y']);
  assert.deepEqual(s.toJSON(), { performanceHUD: ['opt cmd y'] });
});

test('the key index follows the set', () => {
  const s = new ShortcutSet({ find: ['cmd y'] });
  const ix = s.index();
  assert.equal(ix.get('cmd y'), 'find');
  assert.equal(ix.get('cmd f'), undefined);
  assert.equal(ix.get('opt cmd up'), 'previousSession');
  assert.equal(ix.size, ACTION_IDS.length + 2);
});

test('one run per press: page key and menu accelerator pair up, clicks always run', () => {
  const d = new RunDeduper(400);
  assert.equal(d.shouldRun('find', 'page', 0), true);
  assert.equal(d.shouldRun('find', 'key', 10), false);
  // The menu first, then the page.
  assert.equal(d.shouldRun('find', 'key', 1000), true);
  assert.equal(d.shouldRun('find', 'page', 1005), false);
  // Quick repeats from one side all run.
  assert.equal(d.shouldRun('raiseEffort', 'page', 2000), true);
  assert.equal(d.shouldRun('raiseEffort', 'page', 2050), true);
  assert.equal(d.shouldRun('raiseEffort', 'forward', 2100), true);
  // Too late to be the same press.
  assert.equal(d.shouldRun('raiseEffort', 'key', 3000), true);
  assert.equal(d.shouldRun('find', 'menu', 3001), true);
  assert.equal(d.shouldRun('find', 'menu', 3002), true);
});
