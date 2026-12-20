#!/usr/bin/env node
// Writes src/renderer/ui/icons.generated.ts: the icons the UI needs, keyed by
// the SF Symbol names the Swift client uses, drawn from Lucide (ISC license,
// https://lucide.dev), plus the agent icons from
// client/Resources/BinaryAgents.xcassets. Nothing is fetched at run time; the
// generated file is checked in. To regenerate (or add a name):
//
//   mkdir /tmp/lucide && cd /tmp/lucide && npm pack lucide-static && tar xzf lucide-static-*.tgz
//   node scripts/vendor-icons.mjs /tmp/lucide/package
//
// test/icons.test.ts checks that every SF Symbol name in client/Sources/Binary
// has an entry here, and that the agent icons match the asset catalog.

import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const lucide = process.argv[2];
if (!lucide) {
  console.error('usage: node scripts/vendor-icons.mjs <lucide-static package folder>');
  process.exit(2);
}
const version = JSON.parse(readFileSync(join(lucide, 'package.json'), 'utf8')).version;

/**
 * SF Symbol name -> how to draw it:
 *   'lucide-name'                          the Lucide icon as is
 *   { l, fill: true }                      every shape filled (SF ".fill" of a plain outline)
 *   { l, knock: n }                        the first n shapes filled, the rest cut out of them
 *   { compose: [part, [part, scale]], knock? }  Lucide icons stacked; a scaled part is centered
 *   { raw }                                drawn here (no Lucide counterpart)
 */
const MAP = {
  'app.badge': 'square-dot',
  'app.connected.to.app.below.fill': { raw: '<rect x="7" y="2" width="10" height="7" rx="2" fill="currentColor"/><rect x="7" y="15" width="10" height="7" rx="2" fill="currentColor"/><path d="M12 9v6"/>' },
  'app.dashed': 'square-dashed',
  archivebox: 'archive',
  'arrow.clockwise': 'rotate-cw',
  'arrow.clockwise.circle': { compose: ['circle', ['rotate-cw', 0.5]] },
  'arrow.counterclockwise': 'rotate-ccw',
  'arrow.down': 'arrow-down',
  'arrow.down.right.and.arrow.up.left': 'minimize-2',
  'arrow.triangle.branch': 'git-branch',
  'arrow.turn.down.right': 'corner-down-right',
  'arrow.turn.left.up': 'corner-left-up',
  'arrow.up': 'arrow-up',
  'arrow.up.forward.app': 'square-arrow-out-up-right',
  bell: 'bell',
  'bolt.horizontal.circle': { compose: ['circle', ['zap', 0.5]] },
  'bubble.left.and.bubble.right': 'messages-square',
  'bubble.left.and.text.bubble.right': 'message-square-text',
  calendar: 'calendar',
  'chart.bar.xaxis': 'chart-column',
  checklist: 'list-checks',
  checkmark: 'check',
  'checkmark.circle': 'circle-check',
  'checkmark.circle.fill': { l: 'circle-check', knock: 1 },
  'checkmark.seal': 'badge-check',
  'checkmark.square.fill': { l: 'square-check', knock: 1 },
  'chevron.down': 'chevron-down',
  'chevron.left.forwardslash.chevron.right': 'code-xml',
  'chevron.right': 'chevron-right',
  'chevron.up': 'chevron-up',
  'chevron.up.chevron.down': 'chevrons-up-down',
  circle: 'circle',
  'circle.circle': { raw: '<circle cx="12" cy="12" r="10"/><circle cx="12" cy="12" r="5"/>' },
  'circle.dashed': 'circle-dashed',
  'circle.fill': { l: 'circle', fill: true },
  'circle.inset.filled': { raw: '<circle cx="12" cy="12" r="10"/><circle cx="12" cy="12" r="5.5" fill="currentColor" stroke="none"/>' },
  clock: 'clock',
  'clock.arrow.circlepath': 'history',
  'clock.fill': { l: 'clock', knock: 1 },
  cpu: 'cpu',
  doc: 'file',
  'doc.on.clipboard': 'clipboard-copy',
  'doc.on.doc': 'copy',
  'doc.richtext': 'file-image',
  'doc.text': 'file-text',
  'dollarsign.circle': 'circle-dollar-sign',
  ellipsis: 'ellipsis',
  'exclamationmark.circle': 'circle-alert',
  'exclamationmark.octagon': 'octagon-alert',
  'exclamationmark.shield': 'shield-alert',
  'exclamationmark.triangle': 'triangle-alert',
  'exclamationmark.triangle.fill': { l: 'triangle-alert', knock: 1 },
  eye: 'eye',
  flowchart: 'workflow',
  folder: 'folder',
  'folder.badge.minus': 'folder-minus',
  'folder.badge.plus': 'folder-plus',
  'folder.badge.questionmark': 'folder-search',
  'folder.fill': { l: 'folder', fill: true },
  'gauge.with.dots.needle.50percent': 'gauge',
  'gauge.with.needle': 'gauge',
  'gearshape.2': 'cog',
  globe: 'globe',
  'hand.raised': 'hand',
  'hand.raised.fill': { l: 'hand', fill: true },
  hourglass: 'hourglass',
  house: 'house',
  'info.circle': 'info',
  keyboard: 'keyboard',
  'largecircle.fill.circle': { raw: '<circle cx="12" cy="12" r="10"/><circle cx="12" cy="12" r="6" fill="currentColor" stroke="none"/>' },
  'line.3.horizontal.decrease': 'list-filter',
  'line.3.horizontal.decrease.circle': { compose: ['circle', ['list-filter', 0.5]] },
  'line.3.horizontal.decrease.circle.fill': { compose: ['circle', ['list-filter', 0.5]], knock: 1 },
  'list.bullet.clipboard': 'clipboard-list',
  'list.bullet.clipboard.fill': { l: 'clipboard-list', knock: 2 },
  lock: 'lock',
  'lock.shield': 'shield-lock',
  macwindow: 'app-window-mac',
  magnifyingglass: 'search',
  minus: 'minus',
  'minus.circle': 'circle-minus',
  moon: 'moon',
  network: 'network',
  number: 'hash',
  paintpalette: 'palette',
  'pause.circle': 'circle-pause',
  pencil: 'pencil',
  'pencil.line': 'pencil-line',
  person: 'user',
  'person.2': 'users',
  'person.2.fill': { l: 'users', fill: true },
  photo: 'image',
  'photo.badge.exclamationmark': 'image-off',
  'photo.on.rectangle': 'images',
  pin: 'pin',
  'pin.fill': { l: 'pin', fill: true },
  'play.fill': { l: 'play', fill: true },
  plus: 'plus',
  'plus.bubble': 'message-square-plus',
  'puzzlepiece.extension': 'puzzle',
  'questionmark.bubble': 'message-circle-question-mark',
  'questionmark.bubble.fill': { l: 'message-circle-question-mark', knock: 1 },
  'questionmark.circle': 'circle-question-mark',
  'questionmark.folder': 'folder-search',
  'rectangle.compress.vertical': 'fold-vertical',
  'rectangle.on.rectangle.slash': 'copy-slash',
  'rectangle.split.3x1': 'columns-3',
  'rectangle.stack': 'layers',
  'server.rack': 'server',
  shippingbox: 'package',
  'sidebar.left': 'panel-left',
  'sidebar.trailing': 'panel-right',
  'slider.horizontal.3': 'sliders-horizontal',
  sparkle: 'sparkle',
  square: 'square',
  'square.and.pencil': 'square-pen',
  'square.stack.3d.up': 'layers-2',
  star: 'star',
  'star.fill': { l: 'star', fill: true },
  'stop.circle': 'circle-stop',
  'stop.fill': { raw: '<rect x="5" y="5" width="14" height="14" rx="2.5" fill="currentColor"/>' },
  tag: 'tag',
  terminal: 'terminal',
  'text.alignleft': 'text-align-start',
  'text.bubble': 'message-square-text',
  tray: 'inbox',
  'wand.and.stars': 'wand-sparkles',
  waveform: 'audio-waveform',
  'wifi.exclamationmark': 'wifi-high',
  'wifi.slash': 'wifi-off',
  'wrench.and.screwdriver': 'wrench',
  xmark: 'x',
  'xmark.circle.fill': { l: 'circle-x', knock: 1 },
  'xmark.octagon': 'octagon-x',
};

/** The shapes of a Lucide icon, one string each. */
function shapes(name) {
  const svg = readFileSync(join(lucide, 'icons', name + '.svg'), 'utf8');
  const body = svg.slice(svg.indexOf('>', svg.indexOf('<svg')) + 1, svg.lastIndexOf('</svg>'));
  return [...body.matchAll(/<(path|circle|rect|line|polyline|polygon|ellipse)\b[^>]*?\/>/g)].map((m) => m[0].replace(/\s+\/>$/, '/>').replace(/\s+/g, ' '));
}

const filled = (s) => s.replace(/\/>$/, ' fill="currentColor"/>');

function scaled(parts, k) {
  // Centered, with the stroke widened so it draws as thick as the outer shape.
  return `<g transform="translate(12 12) scale(${k}) translate(-12 -12)" style="stroke-width:calc(var(--icon-stroke,2) / ${k})">${parts.join('')}</g>`;
}

/** First `n` parts filled, the others cut out of them (mask id filled in at run time: "{id}"). */
function knock(parts, n) {
  const solid = parts.slice(0, n).map(filled).join('');
  const cut = parts.slice(n).join('');
  return `<mask id="{id}" maskUnits="userSpaceOnUse" x="0" y="0" width="24" height="24"><rect width="24" height="24" fill="#fff" stroke="none"/><g stroke="#000" fill="none">${cut}</g></mask><g mask="url(#{id})">${solid}</g>`;
}

const out = {};
for (const [sf, spec] of Object.entries(MAP).sort(([a], [b]) => (a < b ? -1 : 1))) {
  if (typeof spec === 'string') out[sf] = shapes(spec).join('');
  else if (spec.raw) out[sf] = spec.raw;
  else {
    const parts = spec.compose
      ? spec.compose.map((p) => (Array.isArray(p) ? scaled(shapes(p[0]), p[1]) : shapes(p).join('')))
      : shapes(spec.l);
    out[sf] = spec.knock ? knock(parts, spec.knock) : spec.fill ? parts.map(filled).join('') : parts.join('');
  }
}

// Agent icons: monochrome templates from the asset catalog, tinted with currentColor.
const ASSETS = resolve(ROOT, '../client/Resources/BinaryAgents.xcassets');
const agents = {};
for (const [kind, set, file] of [['claude', 'AgentClaudeCode', 'claude-code.svg'], ['codex', 'AgentCodex', 'codex.svg'], ['agy', 'AgentAntigravity', 'antigravity.svg']]) {
  agents[kind] = agentSvg(readFileSync(join(ASSETS, `${set}.imageset`, file), 'utf8'));
}

/** viewBox and body of an asset catalog SVG, black turned into currentColor (test/icons.test.ts does the same). */
function agentSvg(svg) {
  const viewBox = /viewBox="([^"]+)"/.exec(svg)[1];
  const body = svg
    .slice(svg.indexOf('>', svg.indexOf('<svg')) + 1, svg.lastIndexOf('</svg>'))
    .replace(/<title>.*?<\/title>/s, '')
    .replace(/#000000|#000\b|black/g, 'currentColor')
    .replace(/\s*\n\s*/g, '')
    .trim();
  return { viewBox, body };
}

const ts = `// Generated by scripts/vendor-icons.mjs; do not edit. Icons from Lucide
// ${version} (https://lucide.dev, ISC license: "Copyright (c) Lucide Icons and
// Contributors. Permission to use, copy, modify, and/or distribute this
// software for any purpose with or without fee is hereby granted, provided
// that the above copyright notice and this permission notice appear in all
// copies."), keyed by the SF Symbol names the Swift client uses. Bodies are
// drawn on a 24x24 grid with stroke="currentColor"; "{id}" is a mask id that
// ui/icons.ts makes unique per use. Agent icons are the Swift client's
// BinaryAgents.xcassets templates.

export const LUCIDE_VERSION = ${JSON.stringify(version)};

export const SYMBOLS: Record<string, string> = {
${Object.entries(out).map(([k, v]) => `  ${JSON.stringify(k)}: ${JSON.stringify(v)},`).join('\n')}
};

export const AGENTS: Record<'claude' | 'codex' | 'agy', { viewBox: string; body: string }> = {
${Object.entries(agents).map(([k, v]) => `  ${k}: ${JSON.stringify(v)},`).join('\n')}
};
`;
writeFileSync(join(ROOT, 'src/renderer/ui/icons.generated.ts'), ts);
console.log(`wrote ${Object.keys(out).length} symbols and ${Object.keys(agents).length} agent icons (Lucide ${version})`);
