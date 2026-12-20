// The theme as CSS (Views/Theme.swift): palette, shape tokens, fonts and the
// type scale, for both styles, light and dark, and the four text sizes.
// build.mjs writes themeCss() to the top of app.css, so the first paint is
// already themed; the renderer only sets attributes on <html>:
//
//   data-style="binary" | "primary"     style (palette, shapes, fonts)
//   data-size="small" | "medium" | "large" | "xlarge"   text size
//
// Light and dark follow `prefers-color-scheme`, which Electron drives from
// nativeTheme.themeSource (the Mode setting), so menus, dialogs and the page
// always agree.

import { BASE_SIZE, FONT_SIZES, TEXT_ROLES, shapeOf, typeScale, type FontSizeLevel, type TextRole, type ThemeStyle } from '../../shared/appearance.ts';
import { PALETTES, PALETTE_TOKENS, cssVar, type Palette } from './palette.ts';
import { iconUrl } from '../ui/icons.ts';

/** CSS variable per text role: --body, --callout, --caption, --small, --headline, --title, --h1…--h4, --mono, --mono-small, --row-title, --row-meta. */
export function roleVar(r: TextRole): string {
  return '--' + r.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase());
}

/** Binary uses the system fonts (SF Pro, SF Mono). */
export const SYSTEM_FONT = '-apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, "Helvetica Neue", "PingFang SC", "Microsoft YaHei", sans-serif';
export const SYSTEM_MONO = 'ui-monospace, "SF Mono", SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace';
/** Primary prefers Inter and Cascadia Code (or Cascadia Mono) when installed; the browser falls back by itself. Nothing is bundled. */
export const PRIMARY_FONT = `"Inter", ${SYSTEM_FONT}`;
export const PRIMARY_MONO = `"Cascadia Code", "Cascadia Mono", ${SYSTEM_MONO}`;

/**
 * Continuous ("squircle") corners: SwiftUI's `.continuous` rounded rectangle
 * starts its curve about 1.5× the radius from the corner and eases in. CSS
 * `corner-shape: superellipse()` over a radius 1.5× as large draws close to
 * it. An element opts in with the `continuous` class plus the matching
 * `--*-corner` radius (`border-radius: var(--card-corner)`); every kit
 * control does. Plain `--*-radius` values stay the Swift numbers.
 */
export const CORNER = { scale: 1.5, shape: 'superellipse(1.7)' };

const px = (n: number) => `${Math.round(n * 100) / 100}px`;

function block(sel: string, vars: Record<string, string>): string {
  return `${sel} {\n${Object.entries(vars).map(([k, v]) => `  ${k}: ${v};`).join('\n')}\n}\n`;
}

function paletteVars(p: Palette): Record<string, string> {
  return Object.fromEntries(PALETTE_TOKENS.map((t) => [cssVar(t), p[t]]));
}

function styleVars(style: ThemeStyle): Record<string, string> {
  const s = shapeOf(style);
  const p = style === 'primary';
  return {
    '--card-radius': px(s.cardRadius),
    '--control-radius': px(s.controlRadius),
    '--row-radius': px(s.rowRadius),
    '--chip-radius': px(s.chipRadius),
    '--bubble-radius': px(s.bubbleRadius),
    // The radii continuous corners draw with (see CORNER), for elements with the `continuous` class.
    '--card-corner': px(s.cardRadius * CORNER.scale),
    '--control-corner': px(s.controlRadius * CORNER.scale),
    '--row-corner': px(s.rowRadius * CORNER.scale),
    '--chip-corner': px(Math.min(999, s.chipRadius * CORNER.scale)),
    '--bubble-corner': px(s.bubbleRadius * CORNER.scale),
    '--gutter': px(s.gutter),
    '--send-button': px(s.sendButton),
    '--tactile': s.tactile ? '1' : '0',
    '--font': p ? PRIMARY_FONT : SYSTEM_FONT,
    '--font-mono': p ? PRIMARY_MONO : SYSTEM_MONO,
    // Titles and headings: bold in Binary, semibold in Primary.
    '--heading-weight': p ? '600' : '700',
    // Card: shadow radius 6, y 2 (Binary) or 3, y 1 (Primary); a CSS blur is twice a SwiftUI radius.
    '--card-shadow': p ? '0 1px 6px var(--shadow)' : '0 2px 12px var(--shadow)',
  };
}

function sizeVars(level: FontSizeLevel): Record<string, string> {
  const t = typeScale(BASE_SIZE[level]);
  const out: Record<string, string> = {
    '--base': px(t.base),
    '--scale': String(Math.round(t.scale * 10000) / 10000),
    '--line-spacing': px(t.lineSpacing),
    '--mono-line-spacing': px(t.monoLineSpacing),
    '--reading-width': px(t.readingWidth),
  };
  for (const r of TEXT_ROLES) out[roleVar(r)] = px(t.size[r]);
  return out;
}

/** The whole theme stylesheet. */
export function themeCss(): string {
  let css = '/* Generated from src/renderer/theme (theme.ts, palette.ts) by build.mjs. */\n';
  css += block(':root', {
    'color-scheme': 'light dark',
    '--corner-scale': String(CORNER.scale),
    '--corner-shape': CORNER.shape,
    ...styleVars('binary'),
    ...sizeVars('medium'),
    ...paletteVars(PALETTES.binary.light),
  });
  css += block(':root[data-style="primary"]', { ...styleVars('primary'), ...paletteVars(PALETTES.primary.light) });
  css += '@media (prefers-color-scheme: dark) {\n';
  css += block(':root', paletteVars(PALETTES.binary.dark));
  css += block(':root[data-style="primary"]', paletteVars(PALETTES.primary.dark));
  css += '}\n';
  for (const level of FONT_SIZES) css += block(`:root[data-size="${level}"]`, sizeVars(level));
  css += '.continuous { corner-shape: var(--corner-shape); }\n';
  // Icons CSS draws as masks (checkbox mark).
  css += block(':root', { '--k-check-icon': iconUrl('checkmark', 3.2) });
  return css;
}
