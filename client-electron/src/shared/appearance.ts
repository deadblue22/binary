// The appearance settings (Views/Theme.swift AppearanceStore): style, light /
// dark mode, text size, UI language, whether the inspector is open and
// whether a mouse wheel glides the transcript, and whether the performance
// overlay shows, persisted to appearance.json as {fontSize, inspector,
// language, mode, performanceHUD, style, wheelGlide} with the Swift
// client's raw values. The main process owns the
// stored copy (src/main/appearance.ts); renderers read and change it through
// the bridge (renderer/state/appearance.ts). Pure functions only, so the main
// process, renderers and tests share them.

export type ThemeStyle = 'binary' | 'primary';
export type AppearanceMode = 'system' | 'light' | 'dark';
export type FontSizeLevel = 'small' | 'medium' | 'large' | 'xlarge';
export type AppLanguage = 'en' | 'zh';

export interface Appearance {
  style: ThemeStyle;
  mode: AppearanceMode;
  fontSize: FontSizeLevel;
  language: AppLanguage;
  /** Whether the session info panel on the right is open. */
  inspector: boolean;
  /** Mouse wheel steps in the transcript travel 2.5 times as far and ease to a stop (transcript/glide.ts). */
  wheelGlide: boolean;
  /** The performance overlay over the conversation (View → Show Performance, renderer/app/performance-hud.ts). */
  performanceHUD: boolean;
  agentPreviews: boolean;
}

export const STYLES: readonly ThemeStyle[] = ['binary', 'primary'];
export const MODES: readonly AppearanceMode[] = ['system', 'light', 'dark'];
export const FONT_SIZES: readonly FontSizeLevel[] = ['small', 'medium', 'large', 'xlarge'];
export const LANGUAGES: readonly AppLanguage[] = ['en', 'zh'];

/** Defaults: Binary style, the system's mode, medium text, English (no locale detection), inspector open, wheel glide on, no performance overlay. */
export const DEFAULT_APPEARANCE: Appearance = { style: 'binary', mode: 'system', fontSize: 'medium', language: 'en', inspector: true, wheelGlide: true, performanceHUD: false, agentPreviews: false };

/** Body text size in points per level (FontSizeLevel.base). */
export const BASE_SIZE: Record<FontSizeLevel, number> = { small: 13, medium: 14.5, large: 16, xlarge: 18 };

const pick = <T extends string>(all: readonly T[], v: unknown, d: T): T => (all.includes(v as T) ? (v as T) : d);

/** appearance.json as read (anything, or nothing) to a complete value; unknown values fall back to the defaults. */
export function normalizeAppearance(raw: unknown): Appearance {
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  return {
    style: pick(STYLES, o.style, DEFAULT_APPEARANCE.style),
    mode: pick(MODES, o.mode, DEFAULT_APPEARANCE.mode),
    fontSize: pick(FONT_SIZES, o.fontSize, DEFAULT_APPEARANCE.fontSize),
    language: pick(LANGUAGES, o.language, DEFAULT_APPEARANCE.language),
    inspector: typeof o.inspector === 'boolean' ? o.inspector : DEFAULT_APPEARANCE.inspector,
    wheelGlide: typeof o.wheelGlide === 'boolean' ? o.wheelGlide : DEFAULT_APPEARANCE.wheelGlide,
    agentPreviews: o.agentPreviews === true,
    performanceHUD: typeof o.performanceHUD === 'boolean' ? o.performanceHUD : DEFAULT_APPEARANCE.performanceHUD,
  };
}

/** The file's shape, keys sorted as the Swift client writes them. */
export function storedAppearance(a: Appearance): Record<string, unknown> {
  return { fontSize: a.fontSize, inspector: a.inspector, language: a.language, mode: a.mode, performanceHUD: a.performanceHUD, style: a.style, wheelGlide: a.wheelGlide, agentPreviews: a.agentPreviews };
}

/** One text size up (+1) or down (-1), stopping at the ends (AppearanceStore.step). */
export function stepFontSize(level: FontSizeLevel, d: 1 | -1): FontSizeLevel {
  const i = FONT_SIZES.indexOf(level);
  return FONT_SIZES[Math.max(0, Math.min(FONT_SIZES.length - 1, i + d))];
}

/** Whether Bigger (+1) or Smaller (-1) Text can still change the size (the menu items are disabled at the ends). */
export function canStepFontSize(level: FontSizeLevel, d: 1 | -1): boolean {
  return stepFontSize(level, d) !== level;
}

/** Text roles of the type scale (TextRole). */
export type TextRole =
  | 'body' | 'callout' | 'caption' | 'small' | 'headline' | 'title'
  | 'h1' | 'h2' | 'h3' | 'h4' | 'mono' | 'monoSmall' | 'rowTitle' | 'rowMeta';

export const TEXT_ROLES: readonly TextRole[] = ['body', 'callout', 'caption', 'small', 'headline', 'title', 'h1', 'h2', 'h3', 'h4', 'mono', 'monoSmall', 'rowTitle', 'rowMeta'];

/** Swift's `.rounded()`: half away from zero. */
const round = (x: number) => Math.sign(x) * Math.round(Math.abs(x));

export interface TypeScale {
  base: number;
  /** base / 13 */
  scale: number;
  /** Extra space between lines of body text: round(base × 0.42). */
  lineSpacing: number;
  /** Extra space between lines of code: round(base × 0.22). */
  monoLineSpacing: number;
  /** Reading width of the transcript column: 860 × min(scale, 1.25). */
  readingWidth: number;
  /** Point size per role. */
  size: Record<TextRole, number>;
}

/** The type scale for a body size (Theme.size(_:)), in points (= CSS px). */
export function typeScale(base: number): TypeScale {
  const scale = base / 13;
  return {
    base,
    scale,
    lineSpacing: round(base * 0.42),
    monoLineSpacing: round(base * 0.22),
    readingWidth: 860 * Math.min(scale, 1.25),
    size: {
      body: base,
      callout: base - 1,
      caption: Math.max(10.5, base - 2.5),
      small: Math.max(10, base - 3.5),
      headline: base + 1,
      title: base + 5,
      h1: round(base * 1.55),
      h2: round(base * 1.32),
      h3: round(base * 1.15),
      h4: base + 0.5,
      mono: base - 1.5,
      monoSmall: Math.max(10.5, base - 2.5),
      rowTitle: base - 0.5,
      rowMeta: Math.max(10.5, base - 2.5),
    },
  };
}

/** Shape tokens per style (Theme's shape section). `chipRadius` 999 is a pill. */
export interface Shape {
  cardRadius: number;
  controlRadius: number;
  rowRadius: number;
  chipRadius: number;
  bubbleRadius: number;
  /** Primary's buttons have a raised bottom edge. */
  tactile: boolean;
  gutter: number;
  sendButton: number;
}

export function shapeOf(style: ThemeStyle): Shape {
  const p = style === 'primary';
  return {
    cardRadius: p ? 8 : 12,
    controlRadius: 8,
    rowRadius: p ? 6 : 8,
    chipRadius: p ? 4 : 999,
    bubbleRadius: p ? 10 : 16,
    tactile: p,
    gutter: 28,
    sendButton: 28,
  };
}
