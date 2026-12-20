import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { acceptLanguage, language, locale, onLanguage, setLanguage, setTranslations, tr } from '../src/shared/i18n.ts';

const zh = JSON.parse(readFileSync(new URL('../../client/Resources/zh-Hans.json', import.meta.url), 'utf8'));

test('tr fills values, and the Swift zh-Hans table works keyed by the English text', () => {
  assert.equal(tr('{0} older hidden', 3), '3 older hidden');
  setTranslations(zh);
  assert.equal(tr('Pinned'), '置顶');
  assert.equal(tr('{0} older hidden', 3), '已隐藏 3 个较早的');
  assert.equal(tr('Something new'), 'Something new');
  setTranslations(undefined);
});

test('CJK spacing as Phrase.fill: a Latin value gets a space next to a wide character; stops at a brace that is no value', () => {
  setTranslations({ 'Open {0}': '打开{0}文件', 'A {0}{1}': '甲{0}{1}乙', 'B {0}': '乙{0}{x}{0}' });
  assert.equal(tr('Open {0}', 'abc'), '打开 abc 文件');
  assert.equal(tr('Open {0}', '中'), '打开中文件');
  assert.equal(tr('A {0}{1}', 'x', '中'), '甲 x中乙');
  assert.equal(tr('B {0}', 'v'), '乙 v{x}{0}');
  setTranslations(undefined);
  assert.equal(tr('Open {0}', 'abc'), 'Open abc');
});

test('language switch: listeners, locale, Accept-Language', () => {
  const seen: string[] = [];
  const off = onLanguage((l) => seen.push(l));
  setLanguage('zh', zh);
  assert.equal(language(), 'zh');
  assert.equal(tr('Appearance'), '外观');
  assert.equal(locale(), 'zh-CN');
  setLanguage('en');
  assert.equal(tr('Appearance'), 'Appearance');
  off();
  assert.deepEqual(seen, ['zh', 'en']);
  assert.equal(acceptLanguage('zh'), 'zh-CN,zh;q=0.9,en;q=0.5');
  assert.equal(acceptLanguage('en'), 'en');
});
