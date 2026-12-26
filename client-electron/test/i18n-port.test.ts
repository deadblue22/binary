// Every string the port passes to tr() has Chinese: in the Swift client's
// table (client/Resources/zh-Hans.json), or for the port's own strings in
// src/zh-Hans.port.json, which build.mjs merges over it. The port's table
// holds only keys the Swift one lacks (the Swift table gains no port-only
// keys) and only keys the port uses.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { ACTION_TITLES, SHORTCUT_GROUPS } from '../src/shared/shortcuts.ts';

const root = new URL('..', import.meta.url).pathname;
const swift = JSON.parse(readFileSync(join(root, '../client/Resources/zh-Hans.json'), 'utf8')) as Record<string, string>;
const port = JSON.parse(readFileSync(join(root, 'src/zh-Hans.port.json'), 'utf8')) as Record<string, string>;

function sources(dir: string, out: string[] = []): string[] {
  for (const f of readdirSync(dir)) {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) sources(p, out);
    else if (/\.tsx?$/.test(f) && !f.endsWith('.d.ts') && !f.includes('.generated.')) out.push(p);
  }
  return out;
}

const LITERAL = /\btr\(\s*('(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|`(?:[^`\\$]|\\.)*`)/g;
/** tr() calls with a computed key, and where their keys come from (each checked below). */
const COMPUTED = new Set(['tr(key', 'tr(ACTION_TITLES[id]', 'tr(g.title', 'tr(kind', 'tr(COULD_NOT_LOAD']);

/** Every key the port's code can pass to tr(), with a file it is used in. */
function portKeys(): Map<string, string> {
  const keys = new Map<string, string>();
  const unknown: string[] = [];
  for (const file of sources(join(root, 'src'))) {
    const text = readFileSync(file, 'utf8');
    // Code only: comments hold usage examples.
    const code = text.split('\n').map((l) => (/^\s*(\/\/|\*|\/\*)/.test(l) ? '' : l)).join('\n');
    for (const m of code.matchAll(LITERAL)) {
      const key = Function(`return ${m[1]}`)() as string;
      if (!keys.has(key)) keys.set(key, file);
    }
    for (const m of code.matchAll(/\btr\(\s*([^'"`)\s][^,)]*)/g)) {
      const call = 'tr(' + m[1].replace(/\s+/g, '').split(':')[0];
      if (!COMPUTED.has(call)) unknown.push(`${file}: ${call}`);
    }
    const constant = code.match(/const COULD_NOT_LOAD = ('[^']*')/);
    if (constant) keys.set(Function(`return ${constant[1]}`)() as string, file);
    const kinds = code.match(/export type NoteKind = ((?:'[^']*'\s*\|?\s*)+);/);
    if (kinds) for (const k of kinds[1].matchAll(/'([^']*)'/g)) keys.set(k[1], file);
  }
  assert.deepEqual(unknown, [], 'a tr() call with a computed key: add where its keys come from to this test');
  for (const t of Object.values(ACTION_TITLES)) keys.set(t, 'src/shared/shortcuts.ts');
  for (const g of SHORTCUT_GROUPS) keys.set(g.title, 'src/shared/shortcuts.ts');
  return keys;
}

const placeholders = (s: string) => [...s.matchAll(/\{\d+\}/g)].map((m) => m[0]).sort();

test('every tr() key in the port has Chinese, in the Swift table or the port\'s own', () => {
  const keys = portKeys();
  assert.ok(keys.size > 500, `found ${keys.size} keys`);
  for (const k of ['Agent update', 'Agent needs attention', 'Could not load history. Check the agent on this server.', 'Effort and Model', 'Show Log in Finder']) assert.ok(keys.has(k), k);
  const missing = [...keys].filter(([k]) => !(k in swift) && !(k in port)).map(([k, f]) => `${JSON.stringify(k)} (${f.slice(root.length)})`);
  assert.deepEqual(missing, [], 'no Chinese for these: add them to src/zh-Hans.port.json');
});

test("the port's table: only keys the Swift table lacks, all of them used, the same placeholders, no empty text", () => {
  const keys = portKeys();
  for (const [k, v] of Object.entries(port)) {
    assert.ok(!(k in swift), `${JSON.stringify(k)} is in the Swift table already`);
    assert.ok(keys.has(k), `${JSON.stringify(k)} is not used by the port`);
    assert.ok(v.trim() && v !== k, `${JSON.stringify(k)} has no translation`);
    assert.deepEqual(placeholders(v), placeholders(k), `${JSON.stringify(k)}: placeholders`);
  }
});
