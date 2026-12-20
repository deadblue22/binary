#!/usr/bin/env node
// End-to-end run against a sandbox binaryd (sandbox.mjs): starts it on its
// own port with synthetic transcripts and the fake agent, launches the app
// with its settings folder and BINARY_HOME pointed at the sandbox (so "This
// Mac" is discovered from the sandbox's server.json), drives the window with
// drive.cjs, and stops everything it started. The window opens without
// taking focus.

import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startSandbox } from './sandbox.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const APP = resolve(HERE, '../..');
const port = Number(process.env.E2E_PORT ?? 7398);
const sb = await startSandbox({ port, sessions: Number(process.env.E2E_SESSIONS ?? 1500), log: process.env.E2E_VERBOSE ? (s) => console.log('[binaryd]', s) : () => {} });
console.log(`sandbox binaryd pid ${sb.pid} on ${sb.url}`);
const clientDir = join(sb.root, 'client');
mkdirSync(clientDir, { recursive: true });
let code = 1;
try {
  code = await new Promise((res) => {
    const child = spawn(join(APP, 'node_modules/.bin/electron'), [APP], {
      env: {
        ...process.env,
        BINARY_HOME: sb.home,
        BINARY_ELECTRON_DIR: clientDir,
        BINARY_ELECTRON_BACKGROUND: '1',
        BINARY_ELECTRON_E2E: join(HERE, 'drive.cjs'),
        E2E_LONG: sb.ids.long,
        E2E_CHAT: sb.ids.chat,
        E2E_CLIENT_DIR: clientDir,
        E2E_SHOTS: process.env.E2E_SHOTS ?? '',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const out = (d) => {
      for (const line of String(d).split('\n')) if (line.trim() && !/rendezvous|shared_memory_switch/.test(line)) console.log(line);
    };
    child.stdout.on('data', out);
    child.stderr.on('data', out);
    const t = setTimeout(() => child.kill('SIGKILL'), 180_000);
    child.on('exit', (c) => (clearTimeout(t), res(c ?? 1)));
  });
} finally {
  await sb.stop();
}
console.log(code === 0 ? 'E2E PASSED' : `E2E FAILED (${code})`);
process.exit(code);
