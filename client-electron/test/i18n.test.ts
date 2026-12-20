import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setTranslations, tr } from '../src/shared/i18n.ts';

test('tr fills values, and the Swift zh-Hans table works keyed by the English text', () => {
  assert.equal(tr('{0} older hidden', 3), '3 older hidden');
  setTranslations(JSON.parse(readFileSync(new URL('../../client/Resources/zh-Hans.json', import.meta.url), 'utf8')));
  assert.equal(tr('Pinned'), '置顶');
  assert.equal(tr('{0} older hidden', 3), '已隐藏 3 个较早的');
  assert.equal(tr('Something new'), 'Something new');
  setTranslations(undefined);
});
