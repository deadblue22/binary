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

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { appendTranscript, startSandbox } from './sandbox.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const APP = resolve(HERE, '../..');
const port = Number(process.env.E2E_PORT ?? 7398);
const sb = await startSandbox({ port, sessions: Number(process.env.E2E_SESSIONS ?? 1500), log: process.env.E2E_VERBOSE ? (s) => console.log('[binaryd]', s) : () => {} });
console.log(`sandbox binaryd pid ${sb.pid} on ${sb.url}`);
const clientDir = join(sb.root, 'client');
const signals = join(sb.root, 'signals');
mkdirSync(clientDir, { recursive: true });
mkdirSync(signals, { recursive: true });

function runApp(driver, onSignal) {
  return new Promise((res) => {
    const child = spawn(join(APP, 'node_modules/.bin/electron'), [APP], {
      env: {
        ...process.env,
        BINARY_HOME: sb.home,
        BINARY_ELECTRON_DIR: clientDir,
        BINARY_ELECTRON_BACKGROUND: '1',
        BINARY_ELECTRON_E2E: join(HERE, driver),
        E2E_LONG: sb.ids.long,
        E2E_CHAT: sb.ids.chat,
        E2E_IMAGE: sb.ids.image,
        E2E_CLIENT_DIR: clientDir,
        E2E_SIGNALS: signals,
        E2E_SHOTS: process.env.E2E_SHOTS ?? '',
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
    const t = setTimeout(() => child.kill('SIGKILL'), 180_000);
    child.on('exit', (c) => {
      clearTimeout(t);
      if (poll) clearInterval(poll);
      res(c ?? 1);
    });
  });
}

let code = 1;
try {
  code = await runApp('drive.cjs');
  if (code === 0 && process.env.E2E_CACHE !== '0') {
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
} finally {
  await sb.stop();
}
console.log(code === 0 ? 'E2E PASSED' : `E2E FAILED (${code})`);
process.exit(code);
