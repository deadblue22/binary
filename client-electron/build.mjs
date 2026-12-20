// Builds everything into dist/ with esbuild:
//   dist/main/main.cjs, dist/main/preload.cjs   main process and preload (CommonJS)
//   dist/net/net.cjs                            network utility process
//   dist/renderer/{index.html,app.js,worker.js,image-worker.js,app.css,zh-Hans.json}
//   dist/bench/{main.cjs,preload.cjs,app.js,index.html,bench.css}
// `node build.mjs --watch` rebuilds on change.
// `node build.mjs --production --out <dir>` builds what the packaged app
// ships (scripts/package-mac.mjs): no benchmark, no source maps, the page
// and its workers minified, into <dir>/dist. Add `--test-build` for the test
// bundle (PACKAGE_TEST=1).
//
// Build-time constants (src/build-flags.d.ts): __BINARY_TEST_BUILD__ is true
// for development (`node build.mjs`) and the test bundle, false for the
// production bundle, whose code then has no devtools, test hooks or
// end-to-end loader at all (removed as dead code); __BINARY_APP_NAME__ is
// "Binary Electron Test" for the test bundle, else "Binary Electron".

import { build, context } from 'esbuild';
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));
// Node runs the TypeScript directly (type stripping), so the theme has one source.
const { themeCss } = await import('./src/renderer/theme/theme.ts');
const arg = (name) => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const watch = process.argv.includes('--watch');
const production = process.argv.includes('--production');
const testBuild = !production || process.argv.includes('--test-build');
const define = {
  __BINARY_TEST_BUILD__: String(testBuild),
  __BINARY_APP_NAME__: JSON.stringify(production && testBuild ? 'Binary Electron Test' : 'Binary Electron'),
};
const out = arg('--out') ? join(resolve(arg('--out')), 'dist') : join(root, 'dist');
const sourcemap = production ? false : 'linked';

// Packaged builds drop dead branches (minifySyntax), so code behind a false constant is not shipped.
const node = { absWorkingDir: root, bundle: true, platform: 'node', format: 'cjs', target: 'node22', external: ['electron'], sourcemap, logLevel: 'warning', define, minifySyntax: production };
const web = {
  absWorkingDir: root, bundle: true, platform: 'browser', target: 'chrome140', sourcemap, logLevel: 'warning', minify: !watch, jsx: 'automatic', jsxImportSource: 'preact',
  define: { ...define, ...(production ? { 'process.env.NODE_ENV': '"production"' } : {}) },
};
const bench = (entries) => (production ? {} : entries);

const builds = [
  { ...node, entryPoints: { 'main/main': 'src/main/main.ts', 'main/preload': 'src/preload/preload.ts', 'net/net': 'src/net/main.ts', ...bench({ 'bench/main': 'bench/main.ts', 'bench/preload': 'bench/preload.ts' }) }, outdir: out, outExtension: { '.js': '.cjs' } },
  { ...web, format: 'esm', entryPoints: { 'renderer/app': 'src/renderer/main.tsx', ...bench({ 'bench/app': 'bench/app.ts' }) }, outdir: out },
  // Classic worker: works with `new Worker(url)` under the page's CSP.
  { ...web, format: 'iife', entryPoints: { 'renderer/worker': 'src/renderer/transcript/worker.ts', 'renderer/image-worker': 'src/renderer/composer/image-worker.ts' }, outdir: out },
];

function copyStatic() {
  mkdirSync(join(out, 'renderer'), { recursive: true });
  copyFileSync(join(root, 'src/renderer/index.html'), join(out, 'renderer/index.html'));
  // One stylesheet: the theme (generated from src/renderer/theme), the UI kit, then the views.
  const css = [themeCss()]
    .concat(['app.css', 'kit.css', 'status.css', 'sidebar.css', 'transcript.css', 'composer.css', 'settings.css', 'new-session.css', 'inspector.css', 'github.css']
      .map((f) => `/* ${f} */\n` + readFileSync(join(root, 'src/renderer/styles', f), 'utf8')))
    .join('\n');
  writeFileSync(join(out, 'renderer/app.css'), css);
  // The Swift client's translation table, keyed by the English text, with the
  // port's own strings (src/zh-Hans.port.json: only keys the Swift table lacks) merged over it.
  const zh = { ...JSON.parse(readFileSync(join(root, '../client/Resources/zh-Hans.json'), 'utf8')), ...JSON.parse(readFileSync(join(root, 'src/zh-Hans.port.json'), 'utf8')) };
  writeFileSync(join(out, 'renderer/zh-Hans.json'), JSON.stringify(zh));
  if (production) return;
  mkdirSync(join(out, 'bench'), { recursive: true });
  for (const f of ['index.html', 'bench.css']) copyFileSync(join(root, 'bench', f), join(out, 'bench', f));
}

if (watch) {
  for (const b of builds) await (await context(b)).watch();
  copyStatic();
  console.log('watching');
} else {
  // A production build starts clean, so nothing from an earlier build ships.
  if (production) rmSync(out, { recursive: true, force: true });
  await Promise.all(builds.map((b) => build(b)));
  copyStatic();
  console.log('built', out);
}
