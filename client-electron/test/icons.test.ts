import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { SYMBOLS, AGENTS } from '../src/renderer/ui/icons.generated.ts';
import { icon, agentIcon, iconUrl } from '../src/renderer/ui/icons.ts';

const SRC = new URL('../src/', import.meta.url).pathname;
const ASSETS = new URL('../../client/Resources/BinaryAgents.xcassets/', import.meta.url).pathname;

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) return sourceFiles(p);
    return /\.tsx?$/.test(p) && !p.endsWith('icons.generated.ts') ? [p] : [];
  });
}

/**
 * Every icon name the app's sources ask for as a literal: icon('…') and
 * iconUrl('…'), <Icon name=…>, icon=… props and `icon: '…'` fields (menus,
 * settings tabs), and the values of *_SYMBOL(S) tables. Names stay the SF
 * Symbol names the former Swift client used.
 */
function usedIcons(): Map<string, string> {
  const out = new Map<string, string>();
  // Quoted names in an expression, leaving out what is compared against (`kind === 'hold' ? …`).
  const quoted = (text: string) => [...text.replace(/[!=]==\s*(['"])[^'"]*\1/g, '').matchAll(/'([a-z][a-z0-9]*(?:\.[a-z0-9]+)*)'|"([a-z][a-z0-9]*(?:\.[a-z0-9]+)*)"/g)].map((m) => m[1] ?? m[2]);
  for (const f of sourceFiles(SRC)) {
    const text = readFileSync(f, 'utf8');
    const add = (names: string[]) => names.forEach((n) => out.set(n, f.slice(SRC.length)));
    for (const m of text.matchAll(/\biconUrl\(\s*'([^']+)'|\bicon\(\s*'([^']+)'/g)) add([m[1] ?? m[2]]);
    for (const m of text.matchAll(/<Icon\b[^>]*?\bname=(?:"([^"]+)"|\{([^}]*)\})/g)) add(m[1] ? [m[1]] : quoted(m[2]));
    for (const m of text.matchAll(/\bicon=(?:"([^"]+)"|\{([^}]*)\})/g)) add(m[1] ? [m[1]] : quoted(m[2]));
    for (const m of text.matchAll(/\bicon:\s*'([a-z][a-z0-9.]*)'/g)) add([m[1]]);
    for (const m of text.matchAll(/[A-Z_]*SYMBOLS?\b[^=\n]*=\s*\{([^}]*)\}/g)) add(quoted(m[1].replace(/^\s*['"]?[\w.-]+['"]?\s*:/gm, '')));
  }
  return out;
}

test('every icon the app asks for by name exists', () => {
  const used = usedIcons();
  assert.ok(used.size > 60, `found only ${used.size} icon names: the scan lost track of the sources`);
  const missing = [...used].filter(([n]) => !(n in SYMBOLS)).map(([n, f]) => `${n} (${f})`);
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
