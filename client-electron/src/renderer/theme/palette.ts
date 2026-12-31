// The two palettes of Views/Theme.swift (Palette.binary and Palette.primary),
// light and dark, as CSS colors. One copy: theme.ts turns them into the CSS
// variables every view uses, and Settings draws its mini windows from them.

export type PaletteToken =
  // Surfaces
  | 'background' | 'sidebar' | 'surface' | 'surfaceAlt' | 'border' | 'borderStrong' | 'hover' | 'selection' | 'selectionText' | 'input'
  // Text
  | 'text' | 'textMuted' | 'textFaint' | 'heading'
  // Accent (the app's tint, not the system accent)
  | 'accent' | 'accentHover' | 'onAccent' | 'focus'
  // Conversation
  | 'userBubble' | 'userBubbleBorder' | 'userText' | 'code' | 'codeHeader' | 'inlineCode' | 'inlineCodeBackground' | 'link' | 'linkHover'
  | 'quoteBar' | 'quoteBackground' | 'tableHeader' | 'tableRow' | 'tableRowAlt' | 'listMarker' | 'tag' | 'statusChip'
  // Status
  | 'success' | 'warning' | 'danger' | 'running' | 'external' | 'notification'
  | 'shadow';

export type Palette = Record<PaletteToken, string>;

/** CSS variable per token: kebab case, with the two short names the skeleton's CSS already used. */
export function cssVar(t: PaletteToken): string {
  if (t === 'inlineCodeBackground') return '--inline-code-bg';
  if (t === 'quoteBackground') return '--quote-bg';
  return '--' + t.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase());
}

type Pair = [light: string, dark: string];
const hex = (l: number, d: number): Pair => ['#' + l.toString(16).padStart(6, '0').toUpperCase(), '#' + d.toString(16).padStart(6, '0').toUpperCase()];
const hsl = (h: number, s: number, l: number, dark: [number, number, number]): Pair => [`hsl(${h} ${s}% ${l}%)`, `hsl(${dark[0]} ${dark[1]}% ${dark[2]}%)`];
const hsla = (h: number, s: number, l: number, a: number, dark: [number, number, number, number]): Pair => [`hsl(${h} ${s}% ${l}% / ${a})`, `hsl(${dark[0]} ${dark[1]}% ${dark[2]}% / ${dark[3]})`];
const black = (la: number, da: number): Pair => [`rgba(0, 0, 0, ${la})`, `rgba(0, 0, 0, ${da})`];

const binaryLink = hex(0x4a4bcc, 0x9a9cfa);
const BINARY: Record<PaletteToken, Pair> = {
  background: hex(0xf7f8fa, 0x16181d),
  sidebar: hex(0xeef0f4, 0x111317),
  surface: hex(0xffffff, 0x1d2026),
  surfaceAlt: hex(0xf3f5f8, 0x22252c),
  border: hex(0xe2e5eb, 0x2b2f38),
  borderStrong: hex(0xcdd2db, 0x3a3f4b),
  hover: hex(0xe3e6ec, 0x1c1f25),
  selection: hex(0xdfdffa, 0x292b4a),
  selectionText: hex(0x2b2c9a, 0xdadbff),
  input: hex(0xffffff, 0x1d2026),
  text: hex(0x1b1f2a, 0xe3e6ec),
  textMuted: hex(0x586072, 0x9da4b1),
  textFaint: hex(0x8d94a3, 0x6c7383),
  heading: hex(0x10131b, 0xf4f5f8),
  accent: hex(0x5a5be0, 0x8183f7),
  accentHover: hex(0x4a4bcc, 0x9395fa),
  onAccent: hex(0xffffff, 0x0e0f16),
  focus: hex(0x5a5be0, 0x8f91f8),
  userBubble: hex(0xe9e9fc, 0x252842),
  userBubbleBorder: hex(0xd9d9f6, 0x313457),
  userText: hex(0x1b1f2a, 0xe6e7f2),
  code: hex(0xf3f4f8, 0x101216),
  codeHeader: hex(0xeaecf2, 0x171a1f),
  inlineCode: hex(0xb8336a, 0xf28cb4),
  inlineCodeBackground: hex(0xeeeef6, 0x262830),
  link: binaryLink,
  linkHover: binaryLink,
  quoteBar: hex(0xc4c7ea, 0x3e4268),
  quoteBackground: hex(0xf1f1fb, 0x1b1d28),
  tableHeader: hex(0xeff1f5, 0x22252d),
  tableRow: hex(0xffffff, 0x1a1d22),
  tableRowAlt: hex(0xf8f9fb, 0x1e2127),
  listMarker: hex(0x8d94a3, 0x6c7383),
  tag: hex(0x5a5be0, 0x9a9cfa),
  statusChip: hex(0xd9781c, 0xf0a146),
  success: hex(0x1e9c6a, 0x3dc48b),
  warning: hex(0xd9781c, 0xf0a146),
  danger: hex(0xd8433f, 0xf06b65),
  running: hex(0x3b78f5, 0x6c9cff),
  external: hex(0x8e4fd6, 0xb98bf0),
  notification: hex(0xc00868, 0xff71b5),
  shadow: black(0.06, 0.35),
};

/** Primary's "Classic Original" palette: light uses its gray-10…140 parchment scale, dark its brown-black scale. */
const PRIMARY: Record<PaletteToken, Pair> = {
  background: hsl(35, 36, 96, [30, 19, 15]),
  sidebar: hsl(34, 34, 90, [29, 16, 13]),
  surface: hsl(36, 38, 98, [33, 20, 17]),
  surfaceAlt: hsl(35, 37, 92, [30, 17, 14]),
  border: hsl(37, 38, 83, [28, 22, 19]),
  borderStrong: hsl(34, 37, 70, [31, 27, 25]),
  hover: hsl(35, 36, 94, [33, 20, 17]),
  selection: hsla(197, 82, 27, 0.5, [197, 45, 29, 0.5]),
  selectionText: hsl(35, 36, 96, [34, 39, 74]),
  input: hsl(35, 37, 92, [24, 18, 11]),
  text: hsl(31, 45, 24, [34, 39, 74]),
  textMuted: hsl(35, 28, 40, [35, 27, 55]),
  textFaint: hsl(34, 29, 60, [34, 24, 46]),
  heading: hsl(33, 54, 17, [32, 48, 85]),
  // Primary derives both dark button colors from its 31° / 27% / 24% accent.
  accent: hsl(30, 23, 54, [28, 27.54, 27.6]),
  accentHover: hsl(28, 31, 60, [26, 31.32, 32.16]),
  onAccent: hsl(36, 38, 98, [32, 48, 85]),
  focus: hsl(31, 23, 50, [34, 31, 68]),
  userBubble: hsl(36, 35, 88, [28, 22, 19]),
  userBubbleBorder: hsl(37, 38, 83, [31, 27, 25]),
  userText: hsl(31, 45, 24, [34, 39, 74]),
  code: hsl(35, 37, 92, [24, 18, 11]),
  codeHeader: hsl(34, 34, 90, [29, 16, 13]),
  inlineCode: hsl(4, 59, 64, [4, 91, 67]),
  inlineCodeBackground: hsl(36, 38, 98, [24, 18, 11]),
  // Primary's external links. Its generic HTML anchor red overlaps inline code.
  link: hsl(149, 50, 39, [154, 57, 42]),
  linkHover: hsl(148, 48, 47, [152, 51, 54]),
  quoteBar: hsl(37, 38, 83, [28, 22, 19]),
  quoteBackground: hsl(36, 38, 98, [29, 16, 13]),
  tableHeader: hsl(35, 37, 92, [24, 18, 11]),
  tableRow: hsl(36, 38, 98, [29, 16, 13]),
  tableRowAlt: hsl(35, 36, 96, [30, 17, 14]),
  listMarker: hsl(34, 29, 60, [34, 24, 46]),
  tag: hsl(200, 64, 37, [197, 48, 49]),
  statusChip: hsl(38, 62, 36, [40, 62, 58]),
  success: hsl(149, 50, 39, [155, 78, 29]),
  warning: hsl(18, 69, 50, [22, 82, 47]),
  danger: hsl(4, 56, 48, [4, 88, 61]),
  running: hsl(200, 64, 37, [194, 59, 56]),
  external: hsl(275, 37, 43, [242, 52, 69]),
  notification: hex(0xb40760, 0xff76ac),
  shadow: black(0.07, 0.4),
};

function split(p: Record<PaletteToken, Pair>, i: 0 | 1): Palette {
  return Object.fromEntries(Object.entries(p).map(([k, v]) => [k, v[i]])) as Palette;
}

/** Every palette as static values, per style and per light / dark. */
export const PALETTES: Record<'binary' | 'primary', { light: Palette; dark: Palette }> = {
  binary: { light: split(BINARY, 0), dark: split(BINARY, 1) },
  primary: { light: split(PRIMARY, 0), dark: split(PRIMARY, 1) },
};

export const PALETTE_TOKENS = Object.keys(BINARY) as PaletteToken[];
