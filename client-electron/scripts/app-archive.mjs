// The app's code as the packaged app ships it: a production build
// (build.mjs --production) plus a package.json without devDependencies, in
// an asar archive. Used by package-mac.mjs and by
// test/production-bundle.test.ts, which checks the production archive with
// productionProblems().
//
// The production bundle (`make app`) must hold no way to run other code
// or reach into the app: no end-to-end loader (a `require` of anything but
// a fixed name), no `window.__binary…` test hooks, no devtools, none of the
// variables that turn them on in a test build, and no build-time constant
// left unreplaced. The test bundle (PACKAGE_TEST=1) has all of them.

import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeAsar } from './asar.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** Builds into <stage>/app and writes <stage>/app.asar; `test` for the test bundle. */
export function buildAppArchive(stage, { test = false } = {}) {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  mkdirSync(stage, { recursive: true });
  const appDir = join(stage, 'app');
  execFileSync(process.execPath, [join(ROOT, 'build.mjs'), '--production', ...(test ? ['--test-build'] : []), '--out', appDir], { stdio: ['ignore', 'ignore', 'inherit'] });
  const name = test ? 'Binary Test' : 'Binary';
  writeFileSync(join(appDir, 'package.json'), JSON.stringify({
    name: pkg.name, productName: name, version: pkg.version, description: pkg.description, license: pkg.license, main: 'dist/main/main.cjs',
  }, null, 2) + '\n');
  const asar = join(stage, 'app.asar');
  return { asar, ...writeAsar(appDir, asar) };
}

/** Strings that only test code has. */
export const TEST_ONLY = ['BINARY_ELECTRON_E2E', 'BINARY_ELECTRON_DEBUG', 'BINARY_ELECTRON_IMPORT_DIR', 'BINARY_ELECTRON_APP_DATA', '__binary', 'binary-test-hooks', 'E2E FAILED', '__BINARY_TEST_BUILD__', '__BINARY_APP_NAME__', 'openDevTools'];

/** What in a production archive's files (path -> bytes) should not be there; empty when it is clean. */
export function productionProblems(files) {
  const problems = [];
  for (const [path, bytes] of files) {
    if (!/\.(c?js|html)$/.test(path)) continue;
    const text = bytes.toString('utf8');
    for (const s of TEST_ONLY) if (text.includes(s)) problems.push(`${path}: contains "${s}"`);
    // A require of something computed: a loader. esbuild leaves only literal names (electron, node:*).
    const dyn = text.match(/\brequire\(\s*[^"'`\s)]/);
    if (dyn) problems.push(`${path}: require of a computed name near "${text.slice(dyn.index, dyn.index + 60)}"`);
    if (/\bnew Function\(|\beval\(/.test(text) && /^dist\/(main|net)\//.test(path)) problems.push(`${path}: eval or new Function`);
  }
  const preload = files.get('dist/main/preload.cjs')?.toString('utf8') ?? '';
  if (!/testHooks:\s*!1/.test(preload)) problems.push('dist/main/preload.cjs: testHooks is not the constant false');
  const main = files.get('dist/main/main.cjs')?.toString('utf8') ?? '';
  if (!/devTools:\s*!1/.test(main)) problems.push('dist/main/main.cjs: devTools is not the constant false');
  const pkg = JSON.parse(files.get('package.json')?.toString('utf8') ?? '{}');
  if (pkg.devDependencies || pkg.dependencies) problems.push('package.json: lists dependencies');
  if ([...files.keys()].some((p) => p.startsWith('node_modules/') || p.startsWith('dist/bench/') || p.endsWith('.map'))) problems.push('node_modules, the benchmark or source maps in the archive');
  return problems;
}
