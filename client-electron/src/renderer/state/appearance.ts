// The appearance settings in a renderer: a signal mirroring the main
// process's copy (src/main/appearance.ts), the theme attributes on <html>,
// the UI language, the text size actions (Bigger, Smaller, Default Text
// Size; disabled at the ends of the range) and Show Performance.
//
//   appearance.value            {style, mode, fontSize, language, inspector, wheelGlide, performanceHUD}
//   theme.value                 {style, level, lang, base, scale, size (per role), lineSpacing, readingWidth, shape}: read it to re-render on a change
//   setAppearance({ style: 'primary' })
//   lang.value                  'en' | 'zh': views that cache text key on it

import { computed, signal } from '@preact/signals';
import {
  BASE_SIZE, DEFAULT_APPEARANCE, canStepFontSize, normalizeAppearance, shapeOf, stepFontSize, typeScale,
  type Appearance, type AppLanguage,
} from '../../shared/appearance.ts';
import { setLanguage } from '../../shared/i18n.ts';
import { registerAction } from './actions.ts';
import { bridge, hasBridge } from '../ui/bridge.ts';

export const appearance = signal<Appearance>(DEFAULT_APPEARANCE);

/** The UI language. Changes only after its table is loaded, so a re-render keyed on it shows the new language. */
export const lang = signal<AppLanguage>('en');

/** The resolved theme (Theme.swift `Theme`): style, size, language, type scale and shape. */
export const theme = computed(() => {
  const a = appearance.value;
  const base = BASE_SIZE[a.fontSize];
  return { ...typeScale(base), style: a.style, level: a.fontSize, lang: lang.value, shape: shapeOf(a.style) };
});

let zh: Record<string, string> | undefined;

async function zhTable(): Promise<Record<string, string>> {
  if (!zh) {
    try {
      zh = (await (await fetch('./zh-Hans.json')).json()) as Record<string, string>;
    } catch {
      zh = {};
    }
  }
  return zh;
}

/** Puts the style and size on <html> (theme.css keys on them). */
export function applyTheme(a: Appearance, root: HTMLElement = document.documentElement): void {
  root.dataset.style = a.style;
  root.dataset.size = a.fontSize;
  root.lang = a.language === 'zh' ? 'zh-Hans' : 'en';
}

async function adopt(next: Appearance): Promise<void> {
  applyTheme(next);
  appearance.value = next;
  if (next.language !== lang.peek()) {
    const table = next.language === 'zh' ? await zhTable() : undefined;
    if (appearance.peek() !== next) return;
    setLanguage(next.language, table);
    lang.value = next.language;
  }
}

// Main broadcasts a full snapshot before replying to each write. A previous
// click's echo must not become the starting point for the next toggle.
let inspectorWrites = 0;

/** Loads the settings from the main process and follows its changes. Call once, before the first render. */
export async function initAppearance(): Promise<void> {
  if (!hasBridge()) return;
  const b = bridge();
  b.onAppearance((a) => {
    const next = normalizeAppearance(a);
    if (inspectorWrites) next.inspector = appearance.peek().inspector;
    void adopt(next);
  });
  await adopt(normalizeAppearance(await b.getAppearance()));
}

/** Changes settings (saved in appearance.json by the main process; every window follows). */
export function setAppearance(patch: Partial<Appearance>): void {
  // Applied here at once, so the control that changed it doesn't wait for the round trip.
  void adopt(normalizeAppearance({ ...appearance.peek(), ...patch }));
  if (!hasBridge()) return;
  if (patch.inspector === undefined) void bridge().setAppearance(patch);
  else {
    inspectorWrites++;
    void bridge().setAppearance(patch).finally(() => { inspectorWrites--; });
  }
}

export const biggerText = () => setAppearance({ fontSize: stepFontSize(appearance.peek().fontSize, 1) });
export const smallerText = () => setAppearance({ fontSize: stepFontSize(appearance.peek().fontSize, -1) });
export const defaultTextSize = () => setAppearance({ fontSize: 'medium' });

/** Registers biggerText, smallerText and defaultTextSize in the actions registry. */
export function registerTextSizeActions(): () => void {
  const offs = [
    registerAction('biggerText', { run: biggerText, enabled: () => canStepFontSize(appearance.value.fontSize, 1) }),
    registerAction('smallerText', { run: smallerText, enabled: () => canStepFontSize(appearance.value.fontSize, -1) }),
    registerAction('defaultTextSize', { run: defaultTextSize }),
  ];
  return () => offs.forEach((f) => f());
}

/** View → Show Performance: the overlay over the conversation (renderer/app/performance-hud.ts). */
export const togglePerformanceHud = () => setAppearance({ performanceHUD: !appearance.peek().performanceHUD });

/** Registers performanceHUD in the actions registry (always enabled; the menu item is checked while it shows). */
export function registerPerformanceHudAction(): () => void {
  return registerAction('performanceHUD', { run: togglePerformanceHud });
}
