// The archive the production bundle ships (`make electron`) holds no test
// code: no end-to-end driver loader, no window.__binary… hooks, no devtools,
// nothing an environment variable could switch on. The test bundle's archive
// (PACKAGE_TEST=1) is built the same way and must fail the same check, which
// shows the check finds what it looks for.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

interface ArchiveModule {
  buildAppArchive(stage: string, o?: { test?: boolean }): { asar: string };
  productionProblems(files: Map<string, Buffer>): string[];
}
// Paths in variables: the scripts are plain JavaScript without types.
const archivePath = '../scripts/app-archive.mjs';
const asarPath = '../scripts/asar.mjs';
const { buildAppArchive, productionProblems } = (await import(archivePath)) as ArchiveModule;
const { readAsar } = (await import(asarPath)) as { readAsar(file: string): Map<string, Buffer> };

test('the production archive has no test loader, hooks or devtools; the test archive has them', () => {
  const stage = mkdtempSync(join(tmpdir(), 'be-archive-'));
  try {
    const prod = readAsar(buildAppArchive(join(stage, 'prod')).asar);
    assert.ok(prod.has('dist/main/main.cjs') && prod.has('dist/net/net.cjs') && prod.has('dist/renderer/app.js'), 'the app is in the archive');
    assert.deepEqual(productionProblems(prod), []);
    const main = prod.get('dist/main/main.cjs')!.toString('utf8');
    assert.ok(main.includes('"Binary Electron"') && !main.includes('Binary Electron Test'), 'the production name');

    const testArchive = readAsar(buildAppArchive(join(stage, 'test'), { test: true }).asar);
    const found = productionProblems(testArchive).join('\n');
    for (const s of ['BINARY_ELECTRON_E2E', '__binary', 'require of a computed name', 'testHooks is not the constant false', 'devTools is not the constant false']) {
      assert.ok(found.includes(s), `the check finds ${s} in the test archive:\n${found}`);
    }
    assert.ok(testArchive.get('dist/main/main.cjs')!.toString('utf8').includes('Binary Electron Test'));
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
});
