import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { SYMBOLS, AGENTS } from '../src/renderer/ui/icons.generated.ts';
import { icon, agentIcon, iconUrl } from '../src/renderer/ui/icons.ts';

const SRC = new URL('../../client/Sources/Binary/', import.meta.url).pathname;
const ASSETS = new URL('../../client/Resources/BinaryAgents.xcassets/', import.meta.url).pathname;

function swiftFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? swiftFiles(p) : p.endsWith('.swift') ? [p] : [];
  });
}

/** Every SF Symbol name in the Swift sources: dotted literals that aren't files, key paths or type ids, plus the one-word names. */
function swiftSymbols(): Set<string> {
  const ONE_WORD = ['archivebox', 'bell', 'calendar', 'checklist', 'checkmark', 'circle', 'clock', 'cpu', 'doc', 'ellipsis', 'eye', 'flowchart', 'folder', 'globe', 'hourglass', 'house', 'keyboard', 'lock', 'macwindow', 'magnifyingglass', 'minus', 'moon', 'network', 'number', 'paintpalette', 'pencil', 'person', 'photo', 'pin', 'plus', 'shippingbox', 'sparkle', 'square', 'star', 'tag', 'terminal', 'tray', 'waveform', 'xmark'];
  const out = new Set<string>();
  for (const f of swiftFiles(SRC)) {
    // The benchmark harness draws no icons; its dotted strings are file names.
    if (f.includes('/Bench/')) continue;
    const text = readFileSync(f, 'utf8');
    for (const m of text.matchAll(/"([a-z][a-z0-9]*(?:\.[a-z0-9]+)+)"/g)) {
      const n = m[1];
      if (/\.json$|^(com|org|public|net|hw|transform)\.|github\.com/.test(n)) continue;
      out.add(n);
    }
    for (const w of ONE_WORD) if (text.includes(`"${w}"`)) out.add(w);
  }
  return out;
}

test('every SF Symbol the Swift client names has an icon', () => {
  const names = swiftSymbols();
  assert.ok(names.size > 120, String(names.size));
  const missing = [...names].filter((n) => !(n in SYMBOLS));
  assert.deepEqual(missing, []);
});

test('icon markup: currentColor strokes, sized, unique mask ids, accessible names', () => {
  const s = icon('folder', { size: 14 });
  assert.match(s, /^<svg class="icon" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor"/);
  assert.match(s, /aria-hidden="true"/);
  const a = icon('checkmark.circle.fill');
  const b = icon('checkmark.circle.fill');
  const id = (x: string) => /mask id="([^"]+)"/.exec(x)![1];
  assert.notEqual(id(a), id(b));
  assert.match(icon('xmark', { label: 'Close' }), /role="img" aria-label="Close"/);
  assert.match(iconUrl('checkmark'), /^url\("data:image\/svg\+xml,/);
});

test('agent icons are the asset catalog templates, tinted with currentColor', () => {
  for (const [kind, set, file] of [['claude', 'AgentClaudeCode', 'claude-code.svg'], ['codex', 'AgentCodex', 'codex.svg'], ['agy', 'AgentAntigravity', 'antigravity.svg']] as const) {
    const svg = readFileSync(join(ASSETS, `${set}.imageset`, file), 'utf8');
    assert.equal(AGENTS[kind].viewBox, /viewBox="([^"]+)"/.exec(svg)![1]);
    const paths = [...svg.matchAll(/ d="([^"]+)"/g)].map((m) => m[1]);
    for (const d of paths) assert.ok(AGENTS[kind].body.includes(d), kind);
    assert.ok(!AGENTS[kind].body.includes('#000'));
    assert.match(agentIcon(kind), /class="icon agent-icon"/);
  }
});
