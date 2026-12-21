#!/usr/bin/env node
// Builds Binary.app, the macOS client, from the Electron distribution in
// node_modules (no packaging dependency):
//
//   make app                            (from the repository root) or
//   node scripts/package-mac.mjs        OUT=<folder> (default <repo>/dist), UNIVERSAL=1 for arm64 + x86_64
//   PACKAGE_TEST=1 OUT=<folder> node scripts/package-mac.mjs
//                                       the test bundle for the end-to-end runs: "Binary Test.app",
//                                       bundle id dev.binary.client.test, its own default settings folder,
//                                       with the test hooks and the BINARY_ELECTRON_E2E driver loader; OUT is
//                                       required and may not be the repository's dist/
//   NAME="Binary PR 12" BUNDLE_ID=dev.binary.client.try.pr-12 node scripts/package-mac.mjs
//                                       another name and id, for a build run beside the installed
//                                       one (scripts/try-branch.sh); the id must not be dev.binary.client
//
// The production bundle has no test code at all (build-time constants,
// src/build-flags.d.ts); its archive is checked before it is signed
// (app-archive.mjs productionProblems) and the build fails if anything is found.
//
// 1. A production build of the app (build.mjs --production) and a
//    package.json without devDependencies go into Contents/Resources/app.asar,
//    whose header hash goes into Info.plist (ElectronAsarIntegrity).
// 2. Electron.app is copied and renamed: the executable, the four helpers
//    and their Info.plists ("Binary Helper (Renderer)", bundle ids
//    dev.binary.client.helper.*), the app's Info.plist (name, bundle id
//    dev.binary.client, the id the native macOS app had, so notification and
//    local-network permissions and the Dock carry over; version from
//    package.json, icon, usage strings). Electron's default app, its icon and
//    the Chromium locales other than English and Chinese are left out.
//    Electron's licenses go in Resources.
// 3. The icon is build/icon.icns, the Binary icon.
// 4. Fuses (fuses.mjs): no ELECTRON_RUN_AS_NODE, no NODE_OPTIONS, no
//    --inspect / SIGUSR1 inspector, the app only from app.asar and its
//    integrity checked, no extra file:// privileges.
// 5. Signed ad hoc, with the hardened runtime and the entitlements Electron
//    needs (entitlements.plist).
//
// UNIVERSAL=1 also fetches Electron for the other architecture (the same
// version, checked against electron's own checksums.json, through
// @electron/get and its cache) and merges the two with lipo.

import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readAsar } from './asar.mjs';
import { buildAppArchive, productionProblems } from './app-archive.mjs';
import { setFuses } from './fuses.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const REPO = resolve(ROOT, '..');
const TEST = process.env.PACKAGE_TEST === '1';
const NAME = process.env.NAME || (TEST ? 'Binary Test' : 'Binary');
const BUNDLE_ID = process.env.BUNDLE_ID || (TEST ? 'dev.binary.client.test' : 'dev.binary.client');
// Another name keeps its own id, so the system never takes it for the installed Binary.
if (NAME !== 'Binary' && BUNDLE_ID === 'dev.binary.client') throw new Error(`"${NAME}" needs a BUNDLE_ID of its own (not dev.binary.client)`);
if (!/^[A-Za-z0-9 ._-]+$/.test(NAME)) throw new Error(`NAME may hold letters, digits, spaces, dots, dashes and underscores only: ${NAME}`);
if (!/^[A-Za-z0-9.-]+$/.test(BUNDLE_ID)) throw new Error(`BUNDLE_ID may hold letters, digits, dots and dashes only: ${BUNDLE_ID}`);
const ELECTRON = join(ROOT, 'node_modules/electron');
const HELPERS = [['', 'helper'], [' (GPU)', 'helper.GPU'], [' (Plugin)', 'helper.Plugin'], [' (Renderer)', 'helper.Renderer']];
// Chromium's UI strings (context menus, dialogs) in the app's two languages; the rest fall back to English.
const KEEP_LOCALES = /^(en|en_GB|zh_CN|zh_TW)(_[A-Z]+)?\.lproj$/;

if (TEST && !process.env.OUT) throw new Error('PACKAGE_TEST=1 needs OUT=<folder> (never the repository\'s dist/)');
const OUT = resolve(process.env.OUT || join(REPO, 'dist'));
if (TEST && (OUT === join(REPO, 'dist') || OUT.startsWith(join(REPO, 'dist') + '/'))) throw new Error('the test bundle is never built into the repository\'s dist/');
const APP = join(OUT, `${NAME}.app`);
const universal = process.env.UNIVERSAL === '1';
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));

const run = (cmd, args, opts = {}) => String(execFileSync(cmd, args, { stdio: ['ignore', 'pipe', 'inherit'], ...opts }) ?? '');
const plist = (file, ...args) => run('plutil', [...args, file]);
const step = (s) => console.log(`[package] ${s}`);

if (process.platform !== 'darwin') throw new Error('package-mac.mjs builds a macOS app; run it on a Mac');

const stage = mkdtempSync(join(tmpdir(), 'binary-package-'));
try {
  // 1. The app code.
  step('production build');
  const archive = buildAppArchive(stage, { test: TEST });
  if (!TEST) {
    const problems = productionProblems(readAsar(archive.asar));
    if (problems.length) throw new Error('the production archive holds test code:\n  ' + problems.join('\n  '));
  }

  // 2. Electron, for one or both architectures.
  const bundle = join(stage, `${NAME}.app`);
  const installed = installedElectron();
  const want = universal ? ['arm64', 'x64'] : ['arm64'];
  const sources = want.map((arch) => (archOf(installed) === arch ? installed : downloadElectron(arch, stage)));
  step(`Electron ${pkg.devDependencies.electron} (${want.join(' + ')})`);
  run('ditto', [sources[0], bundle]);
  for (const other of sources.slice(1)) mergeUniversal(bundle, other);

  const contents = join(bundle, 'Contents');
  const frameworks = join(contents, 'Frameworks');
  const resources = join(contents, 'Resources');

  // The executable and the helpers, renamed so Electron finds them under the app's name.
  renameSync(join(contents, 'MacOS/Electron'), join(contents, 'MacOS', NAME));
  for (const [suffix, id] of HELPERS) {
    const from = join(frameworks, `Electron Helper${suffix}.app`);
    const name = `${NAME} Helper${suffix}`;
    renameSync(join(from, 'Contents/MacOS', `Electron Helper${suffix}`), join(from, 'Contents/MacOS', name));
    const info = join(from, 'Contents/Info.plist');
    plist(info, '-replace', 'CFBundleExecutable', '-string', name);
    plist(info, '-replace', 'CFBundleName', '-string', name);
    plist(info, '-replace', 'CFBundleDisplayName', '-string', name);
    plist(info, '-replace', 'CFBundleIdentifier', '-string', `${BUNDLE_ID}.${id}`);
    renameSync(from, join(frameworks, `${name}.app`));
  }

  // Resources: the app archive, the icon, licenses; no default app, fewer locales.
  step('app.asar');
  copyFileSync(archive.asar, join(resources, 'app.asar'));
  const asar = archive;
  rmSync(join(resources, 'default_app.asar'), { force: true });
  rmSync(join(resources, 'electron.icns'), { force: true });
  copyFileSync(join(ROOT, 'build/icon.icns'), join(resources, 'AppIcon.icns'));
  copyFileSync(join(ELECTRON, 'dist/LICENSE'), join(resources, 'LICENSE.electron.txt'));
  copyFileSync(join(ELECTRON, 'dist/LICENSES.chromium.html'), join(resources, 'LICENSES.chromium.html'));
  const fwResources = join(frameworks, 'Electron Framework.framework/Versions/A/Resources');
  for (const dir of [resources, fwResources]) {
    for (const f of readdirSync(dir)) if (f.endsWith('.lproj') && !KEEP_LOCALES.test(f)) rmSync(join(dir, f), { recursive: true });
  }

  // The app's Info.plist.
  const info = join(contents, 'Info.plist');
  const set = (key, type, value) => plist(info, '-replace', key, `-${type}`, value);
  set('CFBundleExecutable', 'string', NAME);
  set('CFBundleName', 'string', NAME);
  set('CFBundleDisplayName', 'string', NAME);
  set('CFBundleIdentifier', 'string', BUNDLE_ID);
  set('CFBundleShortVersionString', 'string', pkg.version);
  set('CFBundleVersion', 'string', pkg.version);
  set('CFBundleIconFile', 'string', 'AppIcon.icns');
  set('CFBundleDevelopmentRegion', 'string', 'en');
  set('NSHighResolutionCapable', 'bool', 'true');
  set('LSApplicationCategoryType', 'string', 'public.app-category.developer-tools');
  set('NSHumanReadableCopyright', 'string', `${NAME} ${pkg.version} (Electron ${pkg.devDependencies.electron}), MIT license`);
  set('ElectronAsarIntegrity', 'json', JSON.stringify({ 'Resources/app.asar': { algorithm: 'SHA256', hash: asar.headerHash } }));
  // Servers on this Mac's network (a LAN address, a tunnel) count as the local network.
  set('NSLocalNetworkUsageDescription', 'string', `${NAME} connects to the binaryd servers you add, which may be on your local network.`);
  // The camera, microphone, Bluetooth and audio capture Electron's template asks for: unused here.
  for (const k of ['NSCameraUsageDescription', 'NSMicrophoneUsageDescription', 'NSBluetoothAlwaysUsageDescription', 'NSBluetoothPeripheralUsageDescription', 'NSAudioCaptureUsageDescription']) {
    spawnSync('plutil', ['-remove', k, info]);
  }

  // 4. Fuses.
  step('fuses');
  const wires = setFuses(join(frameworks, 'Electron Framework.framework/Versions/A/Electron Framework'), {
    RunAsNode: false,
    EnableNodeOptionsEnvironmentVariable: false,
    EnableNodeCliInspectArguments: false,
    EnableEmbeddedAsarIntegrityValidation: true,
    OnlyLoadAppFromAsar: true,
    GrantFileProtocolExtraPrivileges: false,
  });
  console.log(`[package] ${wires.length} fuse wire(s): ${Object.entries(wires[0]).map(([k, v]) => `${k}=${v}`).join(' ')}`);

  // 5. Signature: ad hoc, hardened runtime.
  step('codesign');
  run('codesign', ['--force', '--deep', '--sign', '-', '--options', 'runtime', '--entitlements', join(HERE, 'entitlements.plist'), bundle]);
  run('codesign', ['--verify', '--deep', '--strict', bundle]);

  // Into place: the old bundle goes only once the new one is complete.
  mkdirSync(OUT, { recursive: true });
  rmSync(APP, { recursive: true, force: true });
  run('ditto', [bundle, APP]);
  const size = run('du', ['-sh', APP]).split('\t')[0];
  console.log(`built ${APP} (${size}, ${asar.files} files in app.asar)`);
} finally {
  rmSync(stage, { recursive: true, force: true });
}

/** node_modules/electron/dist/Electron.app, downloaded by electron's own installer when missing. */
function installedElectron() {
  const app = join(ELECTRON, 'dist/Electron.app');
  if (!existsSync(join(app, 'Contents/MacOS/Electron'))) {
    step('installing the Electron binary (node_modules/electron/install.js)');
    run(process.execPath, [join(ELECTRON, 'install.js')], { stdio: 'inherit' });
  }
  return app;
}

function archOf(app) {
  const a = run('lipo', ['-archs', join(app, 'Contents/MacOS/Electron')]).trim();
  return a === 'x86_64' ? 'x64' : a;
}

/** Electron.app for `arch`, the same version as node_modules', through @electron/get (cached, checksummed). */
function downloadElectron(arch, into) {
  step(`fetching Electron for ${arch}`);
  const req = createRequire(join(ELECTRON, 'package.json'));
  const script = `
    const { downloadArtifact } = require(${JSON.stringify(req.resolve('@electron/get'))});
    downloadArtifact({ version: ${JSON.stringify(pkg.devDependencies.electron)}, artifactName: 'electron', platform: 'darwin', arch: ${JSON.stringify(arch)},
      checksums: require(${JSON.stringify(join(ELECTRON, 'checksums.json'))}) })
      .then((p) => process.stdout.write(p), (e) => { console.error(e); process.exit(1); });`;
  const zip = run(process.execPath, ['-e', script]).trim();
  const dir = join(into, `electron-${arch}`);
  mkdirSync(dir);
  run('ditto', ['-x', '-k', zip, dir]);
  return join(dir, 'Electron.app');
}

/** Adds `other`'s architecture to `base` in place: Mach-O files merged with lipo, identical files kept, files only in `other` copied. */
function mergeUniversal(base, other) {
  step('merging architectures');
  const isMachO = (f) => {
    const b = readFileSync(f).subarray(0, 4).readUInt32BE(0);
    return [0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe, 0xcafebabe].includes(b);
  };
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      const rel = relative(other, p);
      const q = join(base, rel);
      const st = lstatSync(p);
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        if (!existsSync(q)) run('ditto', [p, q]);
        else walk(p);
        continue;
      }
      if (!existsSync(q)) {
        copyFileSync(p, q);
        continue;
      }
      const a = readFileSync(q);
      const b = readFileSync(p);
      if (a.equals(b)) continue;
      if (isMachO(q) && isMachO(p)) run('lipo', ['-create', q, p, '-output', q]);
      else throw new Error(`cannot merge ${rel}: it differs between the architectures and is not Mach-O`);
    }
  };
  walk(other);
}
