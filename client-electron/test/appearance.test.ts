import { test } from 'node:test';
import assert from 'node:assert/strict';
import { canStepFontSize, normalizeAppearance, shapeOf, stepFontSize, storedAppearance, typeScale, BASE_SIZE } from '../src/shared/appearance.ts';
import { PALETTES, PALETTE_TOKENS, cssVar } from '../src/renderer/theme/palette.ts';
import { themeCss } from '../src/renderer/theme/theme.ts';

test('appearance.json: defaults, unknown values, the Swift file shape', () => {
  assert.deepEqual(normalizeAppearance(undefined), { style: 'binary', mode: 'system', fontSize: 'medium', language: 'en', inspector: true, wheelGlide: true, performanceHUD: false, agentPreviews: false });
  assert.deepEqual(normalizeAppearance({ style: 'primary', mode: 'dark', fontSize: 'huge', language: 'fr', inspector: false, wheelGlide: false, performanceHUD: true }), { style: 'primary', mode: 'dark', fontSize: 'medium', language: 'en', inspector: false, wheelGlide: false, performanceHUD: true, agentPreviews: false });
  // A file written before the setting existed (or by hand) glides.
  assert.equal(normalizeAppearance({ style: 'primary' }).wheelGlide, true);
  assert.equal(normalizeAppearance({ wheelGlide: 'no' }).wheelGlide, true);
  assert.deepEqual(Object.keys(storedAppearance(normalizeAppearance({}))), ['fontSize', 'inspector', 'language', 'mode', 'performanceHUD', 'style', 'wheelGlide', 'agentPreviews']);
  assert.equal(storedAppearance(normalizeAppearance({ agentPreviews: true })).agentPreviews, true);
  assert.equal(storedAppearance(normalizeAppearance({ wheelGlide: false })).wheelGlide, false);
  // performanceHUD: a missing key (or anything but a boolean) reads as off; stored as a boolean.
  assert.equal(normalizeAppearance({ style: 'primary' }).performanceHUD, false);
  assert.equal(normalizeAppearance({ performanceHUD: 'yes' }).performanceHUD, false);
  assert.equal(storedAppearance(normalizeAppearance({ performanceHUD: true })).performanceHUD, true);
  assert.equal(storedAppearance(normalizeAppearance({})).performanceHUD, false);
});

test('text size steps stop at the ends', () => {
  assert.equal(stepFontSize('medium', 1), 'large');
  assert.equal(stepFontSize('xlarge', 1), 'xlarge');
  assert.equal(stepFontSize('small', -1), 'small');
  assert.equal(canStepFontSize('xlarge', 1), false);
  assert.equal(canStepFontSize('small', -1), false);
  assert.equal(canStepFontSize('medium', -1), true);
  assert.deepEqual(Object.values(BASE_SIZE), [13, 14.5, 16, 18]);
});

test('type scale formulas (Theme.size)', () => {
  const m = typeScale(14.5);
  assert.deepEqual(m.size, { body: 14.5, callout: 13.5, caption: 12, small: 11, headline: 15.5, title: 19.5, h1: 22, h2: 19, h3: 17, h4: 15, mono: 13, monoSmall: 12, rowTitle: 14, rowMeta: 12 });
  assert.equal(m.lineSpacing, 6);
  assert.equal(m.monoLineSpacing, 3);
  assert.equal(Math.round(m.readingWidth * 100) / 100, 959.23);
  const s = typeScale(13);
  assert.equal(s.size.caption, 10.5);
  assert.equal(s.size.small, 10);
  assert.equal(typeScale(18).readingWidth, 1075);
  assert.equal(typeScale(18).size.h1, 28);
});

test('shape tokens per style', () => {
  assert.deepEqual(shapeOf('binary'), { cardRadius: 12, controlRadius: 8, rowRadius: 8, chipRadius: 999, bubbleRadius: 16, tactile: false, gutter: 28, sendButton: 28 });
  assert.deepEqual(shapeOf('primary'), { cardRadius: 8, controlRadius: 8, rowRadius: 6, chipRadius: 4, bubbleRadius: 10, tactile: true, gutter: 28, sendButton: 28 });
});

test('Primary dark matches Classic Original selection, quotes, buttons and status text', () => {
  const p = PALETTES.primary.dark;
  assert.equal(p.selectionText, p.text);
  assert.equal(p.quoteBar, p.border);
  assert.equal(p.accent, 'hsl(28 27.54% 27.6%)');
  assert.equal(p.accentHover, 'hsl(26 31.32% 32.16%)');
  assert.equal(p.success, 'hsl(155 78% 29%)');
  assert.equal(p.warning, 'hsl(22 82% 47%)');
});

test('palettes: every token, both styles, light and dark; the theme CSS carries them all', () => {
  assert.equal(PALETTE_TOKENS.length, 42);
  for (const st of ['binary', 'primary'] as const) for (const m of ['light', 'dark'] as const) {
    const p = PALETTES[st][m];
    assert.equal(Object.keys(p).length, PALETTE_TOKENS.length);
    assert.ok(![p.success, p.warning, p.danger, p.running, p.external].includes(p.notification));
  }
  assert.equal(PALETTES.binary.light.accent, '#5A5BE0');
  assert.equal(PALETTES.binary.dark.shadow, 'rgba(0, 0, 0, 0.35)');
  assert.equal(PALETTES.primary.light.selection, 'hsl(197 82% 27% / 0.5)');
  assert.equal(PALETTES.primary.dark.external, 'hsl(242 52% 69%)');
  assert.equal(PALETTES.primary.light.link, 'hsl(149 50% 39%)');
  assert.equal(PALETTES.primary.dark.link, 'hsl(154 57% 42%)');
  for (const p of Object.values(PALETTES.primary)) {
    assert.notEqual(p.link, p.inlineCode);
    assert.notEqual(p.linkHover, p.link);
  }
  const css = themeCss();
  for (const t of PALETTE_TOKENS) assert.ok(css.includes(`${cssVar(t)}: ${PALETTES.primary.dark[t]};`), t);
  for (const lvl of ['small', 'medium', 'large', 'xlarge']) assert.ok(css.includes(`:root[data-size="${lvl}"]`));
  assert.ok(css.includes('--chip-radius: 4px'));
  assert.ok(css.includes('"Cascadia Code", "Cascadia Mono"'));
  assert.ok(css.includes('@media (prefers-color-scheme: dark)'));
});

test('late appearance broadcasts cannot undo a newer inspector toggle', async t => {
  const { appearance, initAppearance, setAppearance } = await import('../src/renderer/state/appearance.ts');
  const initial = appearance.peek();
  let broadcast!: (value: typeof initial) => void;
  const replies: (() => void)[] = [];
  const binary = {
    getAppearance: async () => initial,
    onAppearance: (fn: typeof broadcast) => { broadcast = fn; },
    setAppearance: () => new Promise<void>(resolve => replies.push(resolve)),
  };
  Object.assign(globalThis, { window: { binary }, document: { documentElement: { dataset: {} } } });
  t.after(() => {
    appearance.value = initial;
    Reflect.deleteProperty(globalThis, 'window');
    Reflect.deleteProperty(globalThis, 'document');
  });
  await initAppearance();
  const toggle = () => setAppearance({ inspector: !appearance.peek().inspector });
  toggle();
  toggle();
  broadcast({ ...initial, inspector: false, fontSize: 'large' });
  replies.shift()!();
  await Promise.resolve();
  assert.equal(appearance.peek().fontSize, 'large');
  assert.equal(appearance.peek().inspector, true);
  toggle();
  broadcast(initial);
  replies.shift()!();
  await Promise.resolve();
  assert.equal(appearance.peek().inspector, false);
  broadcast({ ...initial, inspector: false });
  replies.shift()!();
  await Promise.resolve();
  broadcast(initial);
  assert.equal(appearance.peek().inspector, true);
});
