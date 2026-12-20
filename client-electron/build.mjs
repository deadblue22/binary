// Builds everything into dist/ with esbuild:
//   dist/main/main.cjs, dist/main/preload.cjs   main process and preload (CommonJS)
//   dist/net/net.cjs                            network utility process
//   dist/renderer/{index.html,app.js,worker.js,image-worker.js,app.css,zh-Hans.json}
//   dist/bench/{main.cjs,preload.cjs,app.js,index.html,bench.css}
// `node build.mjs --watch` rebuilds on change.

import { build, context } from 'esbuild';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));
// Node runs the TypeScript directly (type stripping), so the theme has one source.
const { themeCss } = await import('./src/renderer/theme/theme.ts');
const out = join(root, 'dist');
const watch = process.argv.includes('--watch');

const node = { absWorkingDir: root, bundle: true, platform: 'node', format: 'cjs', target: 'node22', external: ['electron'], sourcemap: 'linked', logLevel: 'warning' };
const web = { absWorkingDir: root, bundle: true, platform: 'browser', target: 'chrome140', sourcemap: 'linked', logLevel: 'warning', minify: !watch, jsx: 'automatic', jsxImportSource: 'preact' };

const builds = [
  { ...node, entryPoints: { 'main/main': 'src/main/main.ts', 'main/preload': 'src/preload/preload.ts', 'net/net': 'src/net/main.ts', 'bench/main': 'bench/main.ts', 'bench/preload': 'bench/preload.ts' }, outdir: out, outExtension: { '.js': '.cjs' } },
  { ...web, format: 'esm', entryPoints: { 'renderer/app': 'src/renderer/main.tsx', 'bench/app': 'bench/app.ts' }, outdir: out },
  // Classic worker: works with `new Worker(url)` under the page's CSP.
  { ...web, format: 'iife', entryPoints: { 'renderer/worker': 'src/renderer/transcript/worker.ts', 'renderer/image-worker': 'src/renderer/composer/image-worker.ts' }, outdir: out },
];

function copyStatic() {
  mkdirSync(join(out, 'renderer'), { recursive: true });
  mkdirSync(join(out, 'bench'), { recursive: true });
  copyFileSync(join(root, 'src/renderer/index.html'), join(out, 'renderer/index.html'));
  // One stylesheet: the theme (generated from src/renderer/theme), the UI kit, then the views.
  const css = [themeCss()]
    .concat(['app.css', 'kit.css', 'status.css', 'sidebar.css', 'transcript.css', 'composer.css', 'settings.css', 'new-session.css', 'inspector.css']
      .map((f) => `/* ${f} */\n` + readFileSync(join(root, 'src/renderer/styles', f), 'utf8')))
    .join('\n');
  writeFileSync(join(out, 'renderer/app.css'), css);
  // The Swift client's translation table, keyed by the English text, is the single source.
  copyFileSync(join(root, '../client/Resources/zh-Hans.json'), join(out, 'renderer/zh-Hans.json'));
  for (const f of ['index.html', 'bench.css']) copyFileSync(join(root, 'bench', f), join(out, 'bench', f));
}

if (watch) {
  for (const b of builds) await (await context(b)).watch();
  copyStatic();
  console.log('watching');
} else {
  await Promise.all(builds.map((b) => build(b)));
  copyStatic();
  console.log('built', out);
}
