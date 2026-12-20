// ui/format.ts against the Swift client's Format rules (Views/Format.swift).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setTranslations } from '../src/shared/i18n.ts';
import * as F from '../src/renderer/ui/format.ts';

const zh = JSON.parse(readFileSync(new URL('../../client/Resources/zh-Hans.json', import.meta.url), 'utf8'));
const NOW = Date.parse('2026-12-21T15:00:00');

test('relative: before 2000 empty, just now under 45 s, then min, h, d under a week, then a date', () => {
  assert.equal(F.relative(Date.parse('1999-01-01'), NOW), '');
  assert.equal(F.relative(NOW - 44_000, NOW), 'just now');
  assert.equal(F.relative(NOW - 46_000, NOW), '1 min');
  assert.equal(F.relative(NOW - 46_000, NOW, true), '1 min ago');
  assert.equal(F.relative(NOW - 59 * 60_000, NOW), '59 min');
  assert.equal(F.relative(NOW - 3 * 3_600_000, NOW, true), '3 h ago');
  assert.equal(F.relative(NOW - 6.9 * 86_400_000, NOW), '6 d');
  assert.equal(F.relative(Date.parse('2026-12-03T10:00:00'), NOW), 'Dec 3');
  setTranslations(zh);
  assert.equal(F.relative(NOW - 10_000, NOW), '刚刚');
  assert.equal(F.relative(Date.parse('2026-12-03T10:00:00'), NOW), '12月3日');
  setTranslations(undefined);
});

test('relativeFuture', () => {
  assert.equal(F.relativeFuture(NOW + 30_000, NOW), 'in under a minute');
  assert.equal(F.relativeFuture(NOW + 12 * 60_000 + 5000, NOW), 'in 12 min');
  assert.equal(F.relativeFuture(NOW + 3 * 3_600_000 + 5 * 60_000, NOW), 'in 3 h 5 min');
  assert.equal(F.relativeFuture(NOW + 2 * 86_400_000 + 4 * 3_600_000 + 1000, NOW), 'in 2 d 4 h');
});

test('clock: hour and minute today, else month, day and time, in the UI language locale', () => {
  const now = new Date(NOW);
  assert.equal(F.clock('2026-12-21T14:05:00', now), '2:05 PM');
  assert.equal(F.clock('2026-10-18T14:05:00', now), 'Oct 18, 2:05 PM');
  assert.equal(F.clock(undefined, now), undefined);
  assert.equal(F.clock('nonsense', now), undefined);
  setTranslations(zh);
  assert.equal(F.clock('2026-12-21T14:05:00', now), '14:05');
  setTranslations(undefined);
});

test('cost, tokens, duration, context', () => {
  assert.equal(F.cost(0), undefined);
  assert.equal(F.cost(-1), undefined);
  assert.equal(F.cost(0.0042), '$0.0042');
  assert.equal(F.cost(0.01), '$0.01');
  assert.equal(F.cost(1.234), '$1.23');
  assert.equal(F.tokens(950), '950');
  assert.equal(F.tokens(84_999), '84k');
  assert.equal(F.tokens(1_250_000), '1.3M');
  assert.equal(F.duration(0), undefined);
  assert.equal(F.duration(5000), '5.0s');
  assert.equal(F.duration(59_940), '59.9s');
  assert.equal(F.duration(125_000), '2m5s');
  assert.equal(F.duration(3_725_000), '62m5s', 'no hours');
  assert.equal(F.context({ percent: 41.6, tokens: 84_000, max: 200_000 }), '42% · 84k / 200k');
});

test('path: the session folder, else the server home as ~', () => {
  assert.equal(F.path('/w/p/src/a.ts', '/w/p', '/Users/me'), 'src/a.ts');
  assert.equal(F.path('/Users/me/x/b.ts', '/w/p', '/Users/me'), '~/x/b.ts');
  assert.equal(F.path('/etc/hosts', '/w/p', '/Users/me'), '/etc/hosts');
  assert.equal(F.path('/w/pp/a', '/w/p'), '/w/pp/a', 'a prefix that is not a folder');
});

test('model, effort and mode names', () => {
  const models = [{ value: 'opus', displayName: 'Opus 4' }, { value: 'sonnet', displayName: 'Sonnet', resolvedModel: 'claude-sonnet-4' }];
  assert.equal(F.model(undefined, models), 'Default');
  assert.equal(F.model('default', models), 'Default');
  assert.equal(F.model('opus', models), 'Opus 4');
  assert.equal(F.model('claude-sonnet-4', models), 'Sonnet');
  assert.equal(F.model('claude-haiku-9', models), 'haiku-9');
  assert.equal(F.effort('xhigh'), 'XHigh');
  assert.equal(F.effort('weird'), 'weird');
  assert.equal(F.effort(''), 'Default');
  assert.deepEqual(F.effortSetting(undefined, 'medium'), { note: 'Default', value: 'Medium' });
  assert.equal(F.settingText(F.modelSetting(null, 'opus', models)), 'Default · Opus 4');
  assert.equal(F.modeName('acceptEdits'), 'Accept edits');
  assert.equal(F.modeName('nope'), undefined);
  assert.equal(F.mode('default', 'agy'), 'Request Review');
  assert.equal(F.mode('auto', 'agy'), 'Auto');
  assert.equal(F.mode('auto'), 'Auto-approve (classifier)');
  assert.equal(F.mode(undefined), 'Default');
  assert.ok(F.unrestricted('turbo') && F.unrestricted('bypassPermissions') && !F.unrestricted('plan'));
});

test('plan windows', () => {
  assert.equal(F.planWindowName('five_hour'), '5 hours');
  assert.equal(F.planWindowName('seven_day_opus'), 'Week · Opus');
  assert.equal(F.planWindowName('other'), 'other');
  const reset = new Date(NOW + 3 * 3_600_000 + 12 * 60_000).toISOString();
  assert.match(F.planWindow({ percent: 59.6, resetsAt: reset }, NOW), /^60% · resets \d{1,2}:\d{2} (AM|PM) · in 3 h 12 min$/);
  assert.equal(F.planWindow({ percent: 10 }, NOW), '10%');
  assert.match(F.planReset({ percent: 1, resetsAt: new Date(NOW + 2 * 86_400_000).toISOString() }, NOW)!, /^resets 12\/23, .* · in 2 d 0 h$/);
});
