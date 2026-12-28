#!/usr/bin/env node
// End-to-end run against a sandbox binaryd (sandbox.mjs): starts it on its
// own port with synthetic transcripts and the fake agent, launches the app
// with its settings folder and BINARY_HOME pointed at the sandbox (so "This
// Mac" is discovered from the sandbox's server.json), drives the window with
// drive.cjs, and stops everything it started. The window opens without
// taking focus.
//
// A second run (cache.cjs; skipped with E2E_CACHE=0) starts the app again
// on the same settings folder while binaryd is stopped and a message was
// added to a transcript meanwhile: the saved list and transcripts show
// offline, then binaryd comes back (when the driver writes the `offline-ok`
// signal file) and the app catches up.
//
// A third run (shell.cjs) drives the app shell: menus, shortcuts,
// notifications through the test hook, the window closed and reopened, and
// a second launch (started here when the driver writes `second`).
// E2E_ONLY=shell runs that one alone; E2E_PORT picks the sandbox's port.
//
// The inspector run (inspector.cjs) drives the inspector column, subagents,
// task output and plan usage against the same sandbox.
//
// E2E_APP=<path to Binary Test.app> runs the same drivers against
// the packaged test bundle (the production bundle has no driver loader):
//   PACKAGE_TEST=1 OUT=$PWD/out node scripts/package-mac.mjs && E2E_APP="$PWD/out/Binary Test.app" E2E_PORT=7430 node test/e2e/run.mjs
//
// migrate.cjs starts the app on a temporary Application Support
// (BINARY_ELECTRON_APP_DATA) holding a made-up native app folder and a
// made-up Electron folder, without BINARY_ELECTRON_DIR, and checks the
// first launch's migration.
//
// glide.cjs measures the mouse wheel glide with the setting on and off, and a
// trackpad gesture beside it.
//
// perf.cjs turns the performance overlay on with its shortcut, checks its
// lines, place and that the pointer goes through it, measures its cost, and
// turns it off from the View menu.
//
// tools.cjs opens every kind of tool card, copies a code block and opens
// file links in the preview (an HTML page with relative assets, isolated
// from the app).

import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { appendTranscript, startSandbox } from './sandbox.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const APP = resolve(HERE, '../..');
const port = Number(process.env.E2E_PORT ?? 7398);
// The app to start: the packaged one, or this folder with the electron in node_modules.
const PACKAGED = process.env.E2E_APP ? resolve(process.env.E2E_APP) : '';
// The executable is named after the bundle ("Binary Test").
const packagedExe = () => join(PACKAGED, 'Contents/MacOS', execFileSync('plutil', ['-extract', 'CFBundleExecutable', 'raw', join(PACKAGED, 'Contents/Info.plist')]).toString().trim());
const appCommand = PACKAGED ? [packagedExe(), []] : [join(APP, 'node_modules/.bin/electron'), [APP]];
if (PACKAGED && !existsSync(appCommand[0])) throw new Error(`no packaged app at ${PACKAGED}`);
const sb = await startSandbox({ port, inbox: true, sessions: Number(process.env.E2E_SESSIONS ?? 1500), log: process.env.E2E_VERBOSE ? (s) => console.log('[binaryd]', s) : () => {} });
console.log(`sandbox binaryd pid ${sb.pid} on ${sb.url}`);
const clientDir = join(sb.root, 'client');
const signals = join(sb.root, 'signals');
mkdirSync(clientDir, { recursive: true });
mkdirSync(signals, { recursive: true });

function runApp(driver, onSignal, extra = {}) {
  return new Promise((res) => {
    const child = spawn(appCommand[0], appCommand[1], {
      env: {
        ...process.env,
        BINARY_HOME: sb.home,
        BINARY_ELECTRON_DIR: clientDir,
        BINARY_ELECTRON_BACKGROUND: '1',
        BINARY_ELECTRON_E2E: join(HERE, driver),
        E2E_LONG: sb.ids.long,
        E2E_CHAT: sb.ids.chat,
        E2E_DIRECT: sb.ids.direct,
        E2E_FROM_BELL: sb.ids.fromBell,
        E2E_FROM_ALERT: sb.ids.fromAlert,
        E2E_IMAGE: sb.ids.image,
        E2E_ROWS: sb.ids.rows,
        E2E_TOOLS: sb.ids.tools,
        E2E_CLIENT_DIR: clientDir,
        E2E_SIGNALS: signals,
        E2E_SHOTS: process.env.E2E_SHOTS ?? '',
        E2E_PACKAGED: PACKAGED ? '1' : '',
        // Never the real native app's backup (import.cjs points it at a made-up one).
        BINARY_ELECTRON_IMPORT_DIR: join(sb.root, 'no-native-app'),
        ...extra,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const out = (d) => {
      for (const line of String(d).split('\n')) if (line.trim() && !/rendezvous|shared_memory_switch/.test(line)) console.log(line);
    };
    child.stdout.on('data', out);
    child.stderr.on('data', out);
    // The driver asks for things only this process can do by writing a file.
    const poll = onSignal && setInterval(() => onSignal(), 100);
    const t = setTimeout(() => child.kill('SIGKILL'), 360_000);
    child.on('exit', (c) => {
      clearTimeout(t);
      if (poll) clearInterval(poll);
      res(c ?? 1);
    });
  });
}

// E2E_ONLY=shell (or composer, or both, comma-separated) runs only those drivers (cache.cjs needs drive.cjs first).
const only = process.env.E2E_ONLY ? new Set(process.env.E2E_ONLY.split(',')) : null;
const want = (d) => !only || only.has(d);

let code = 0;
try {
  if (want('drive')) code = await runApp('drive.cjs');
  if (code === 0 && want('drive') && process.env.E2E_CACHE !== '0') {
    // Offline: binaryd stops, and the chat gets a message the app has not seen.
    await sb.pause();
    appendTranscript(sb.files.chat, [
      { role: 'user', message: { role: 'user', content: 'Written while the app was closed' } },
      { role: 'assistant', message: { id: 'msg_offline', model: 'fake-model', role: 'assistant', content: [{ type: 'text', text: 'Caught up after reconnecting.' }] } },
    ]);
    console.log('[e2e] binaryd stopped; a message added to the chat');
    let resumed = false;
    code = await runApp('cache.cjs', () => {
      if (resumed || !existsSync(join(signals, 'offline-ok'))) return;
      resumed = true;
      void sb.resume().then(() => {
        console.log(`[e2e] binaryd running again (pid ${sb.pid})`);
        writeFileSync(join(signals, 'resumed'), '');
      });
    });
  }
  if (code === 0 && want('composer')) {
    // The composer (composer.cjs), then a second launch on the same settings folder: drafts survive.
    process.env.E2E_PHASE = '1';
    code = await runApp('composer.cjs');
    if (code === 0) {
      process.env.E2E_PHASE = '2';
      code = await runApp('composer.cjs');
    }
    delete process.env.E2E_PHASE;
  }
  if (code === 0 && want('shell')) {
    // The app shell (shell.cjs); it asks for a second launch with the same settings folder, which must end at once.
    let second = false;
    code = await runApp('shell.cjs', () => {
      if (second || !existsSync(join(signals, 'second'))) return;
      second = true;
      const child = spawn(appCommand[0], appCommand[1], {
        env: { ...process.env, BINARY_HOME: sb.home, BINARY_ELECTRON_DIR: clientDir, BINARY_ELECTRON_BACKGROUND: '1' },
        stdio: 'ignore',
      });
      const t = setTimeout(() => child.kill('SIGKILL'), 20_000);
      child.on('exit', (c) => {
        clearTimeout(t);
        console.log(`[e2e] second launch exited (${c})`);
        writeFileSync(join(signals, 'second-done'), String(c ?? 1));
      });
    });
  }
  if (code === 0 && want('sidebar')) {
    // The session list (sidebar.cjs) with a second sandbox to merge, then again after a restart (folds kept).
    const sb2 = await startSandbox({ port: Number(process.env.E2E_PORT2 ?? port + 10), sessions: 200, log: () => {} });
    console.log(`second sandbox binaryd pid ${sb2.pid} on ${sb2.url}`);
    try {
      const env = { E2E_URL: sb.url, E2E_TOKEN: sb.token, E2E_URL2: sb2.url, E2E_TOKEN2: sb2.token };
      code = await runApp('sidebar.cjs', undefined, env);
      if (code === 0) code = await runApp('sidebar.cjs', undefined, { ...env, E2E_PHASE: '2' });
    } finally {
      await sb2.stop();
    }
  }
  if (code === 0 && want('inspector')) {
    // The inspector, subagents, task output and plan usage (inspector.cjs).
    code = await runApp('inspector.cjs', undefined, {
      E2E_URL: sb.url, E2E_TOKEN: sb.token, E2E_AGENTS: sb.ids.agents, E2E_AGENT: sb.ids.agent, E2E_AGENT_FILE: sb.files.agent,
      E2E_PROJECT: sb.projects[3], E2E_CHAT_TASKS: join(sb.tmp, sb.dashed(sb.projects[1]), sb.ids.chat, 'tasks'),
    });
  }
  if (code === 0 && want('import')) {
    // Import Servers from the macOS App Backup… (import.cjs): a made-up backup folder, never the real one.
    const sb2 = await startSandbox({ port: Number(process.env.E2E_PORT2 ?? port + 10), sessions: 20, log: () => {} });
    const nativeDir = join(sb.root, 'native-binary');
    mkdirSync(nativeDir, { recursive: true });
    writeFileSync(join(nativeDir, 'servers.json'), JSON.stringify([
      { id: 'E621E1F8-C36C-495A-93FC-0C247A3E6E5F', name: 'This Mac', url: sb.url, token: sb.token },
      { id: '0B9F1C52-0000-4000-8000-0000000000B2', name: 'Second', url: sb2.url, token: sb2.token },
      { id: '0B9F1C52-0000-4000-8000-0000000000D3', name: 'Nobody', url: 'http://127.0.0.1:9', token: 'bin_e2e_nobody_listens_here' },
    ]), { mode: 0o600 });
    // A settings folder of its own: one server (This Mac) before the import.
    const importClient = join(sb.root, 'client-import');
    mkdirSync(importClient, { recursive: true });
    try {
      code = await runApp('import.cjs', undefined, { BINARY_ELECTRON_IMPORT_DIR: nativeDir, BINARY_ELECTRON_DIR: importClient, E2E_CLIENT_DIR: importClient });
    } finally {
      await sb2.stop();
    }
  }
  if (code === 0 && want('migrate')) {
    // The first launch's migration (migrate.cjs), on made-up folders under a temporary Application Support.
    const appName = PACKAGED ? 'Binary Test' : 'Binary';
    const legacyName = PACKAGED ? 'Binary Electron Test' : 'Binary Electron';
    const appData = join(sb.root, 'application-support');
    const native = join(appData, appName);
    const legacy = join(appData, legacyName);
    mkdirSync(join(native, 'cache'), { recursive: true });
    mkdirSync(join(legacy, 'logs'), { recursive: true });
    writeFileSync(join(native, 'servers.json'), JSON.stringify([{ id: 'E2E-NATIVE-SERVER', name: 'This Mac', url: sb.url, token: sb.token }]), { mode: 0o600 });
    writeFileSync(join(native, 'appearance.json'), JSON.stringify({ style: 'primary' }));
    writeFileSync(join(legacy, 'servers.json'), JSON.stringify([{ id: 'E2E-ELECTRON-SERVER', name: 'Sandbox', url: sb.url, token: sb.token, local: true }]), { mode: 0o600 });
    writeFileSync(join(legacy, 'drafts.json'), JSON.stringify({ x: { text: 'draft from Binary Electron' } }), { mode: 0o600 });
    writeFileSync(join(legacy, 'logs', 'binary-electron.log'), 'a line from Binary Electron\n');
    code = await runApp('migrate.cjs', undefined, {
      BINARY_ELECTRON_DIR: '', BINARY_ELECTRON_IMPORT_DIR: '', BINARY_ELECTRON_APP_DATA: appData,
      E2E_APP_DATA: appData, E2E_APP_NAME: appName, E2E_LEGACY_NAME: legacyName, E2E_CLIENT_DIR: native,
    });
  }
  if (code === 0 && want('tools')) {
    // Every tool card, Markdown (Copy, links in text, quotes and tables), the file preview and its isolation (tools.cjs).
    code = await runApp('tools.cjs');
  }
  if (code === 0 && want('glide')) {
    // The mouse wheel glide, on and off, against Chromium's own wheel and a trackpad gesture (glide.cjs).
    code = await runApp('glide.cjs');
  }
  if (code === 0 && want('perf')) {
    // The performance overlay (perf.cjs; E2E_PERF_OUT=<file> keeps its numbers and cost).
    code = await runApp('perf.cjs');
  }
  if (code === 0 && want('newsession')) {
    // The new-session screen, projects, the directory browser and Agent settings (newsession.cjs).
    code = await runApp('newsession.cjs', undefined, { E2E_WORK: join(sb.root, 'work'), E2E_USER_HOME: join(sb.root, 'home') });
  }
} finally {
  await sb.stop();
}
console.log(code === 0 ? 'E2E PASSED' : `E2E FAILED (${code})`);
process.exit(code);
