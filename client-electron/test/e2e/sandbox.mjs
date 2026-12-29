#!/usr/bin/env node
// A sandbox binaryd for development and end-to-end tests: its own home,
// port, HOME and CLAUDE_CONFIG_DIR seeded with synthetic transcripts, and
// the test suite's fake Claude Code (server/test/fake-claude.mjs), so nothing
// real runs, nothing is billed and no real session or setting is touched.
//
//   node test/e2e/sandbox.mjs [--port 7399] [--sessions 1500] [--keep]
//
// prints the URL, token and the BINARY_HOME to point the app at, and runs
// until interrupted. Needs the server built (cd ../server && npm ci && npm run build)
// and the benchmark fixtures (node ../bench/fixtures/generate.mjs mixed-5k).

import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { crc32, deflateSync } from 'node:zlib';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '../../..');
const SERVER = join(REPO, 'server');
const FAKE = join(SERVER, 'test/fake-claude.mjs');
const FIXTURE = join(REPO, 'bench/fixtures/out/mixed-5k.json');

function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const dashed = (cwd) => cwd.replace(/[^a-zA-Z0-9]/g, '-');

/** Writes a transcript as Claude Code does: one JSON line per message, chained by parentUuid. */
function writeTranscript(configDir, cwd, id, messages, mtime) {
  const dir = join(configDir, 'projects', dashed(cwd));
  mkdirSync(dir, { recursive: true });
  let parent = null;
  let t = mtime - messages.length * 1000;
  const lines = messages.map((m) => {
    const uuid = randomUUID();
    const { role, message, ...extra } = m;
    const line = { parentUuid: parent, isSidechain: false, userType: 'external', cwd, sessionId: id, version: '9.9.9', type: role, uuid, timestamp: new Date((t += 1000)).toISOString(), message, ...extra };
    parent = uuid;
    return JSON.stringify(line);
  });
  const file = join(dir, `${id}.jsonl`);
  writeFileSync(file, lines.join('\n') + '\n');
  utimesSync(file, new Date(mtime), new Date(mtime));
  return file;
}

/** A 48×32 PNG (a gradient), for a message with an image. */
function gradientPng(w = 48, h = 32) {
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(td));
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr.set([8, 2, 0, 0, 0], 8); // 8-bit RGB
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w * 3 + 1)] = 0;
    for (let x = 0; x < w; x++) raw.set([Math.round((x / w) * 255), Math.round((y / h) * 255), 160], y * (w * 3 + 1) + 1 + x * 3);
  }
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]).toString('base64');
}

/** A subagent's transcript next to its parent's, as Claude Code writes it (projects/<cwd>/<session>/subagents/agent-<id>.jsonl). */
function writeSubagent(configDir, cwd, session, agentId, messages, mtime) {
  const dir = join(configDir, 'projects', dashed(cwd), session, 'subagents');
  mkdirSync(dir, { recursive: true });
  let parent = null;
  let t = mtime - messages.length * 1000;
  const lines = messages.map((m) => {
    const uuid = randomUUID();
    const line = { parentUuid: parent, isSidechain: true, userType: 'external', cwd, sessionId: session, agentId, version: '9.9.9', type: m.role, uuid, timestamp: new Date((t += 1000)).toISOString(), message: m.message };
    parent = uuid;
    return JSON.stringify(line);
  });
  const file = join(dir, `agent-${agentId}.jsonl`);
  writeFileSync(file, lines.join('\n') + '\n');
  return file;
}

/** Appends messages to a transcript as Claude Code would (chained to its last line). */
export function appendTranscript(file, messages) {
  const lines = readFileSync(file, 'utf8').trim().split('\n');
  const last = JSON.parse(lines[lines.length - 1]);
  let parent = last.uuid;
  let t = Date.now();
  const out = messages.map((m) => {
    const uuid = randomUUID();
    const line = { ...last, parentUuid: parent, type: m.role, uuid, timestamp: new Date((t += 1000)).toISOString(), message: m.message };
    parent = uuid;
    return JSON.stringify(line);
  });
  appendFileSync(file, out.join('\n') + '\n');
}

const user = (content, extra = {}) => ({ role: 'user', message: { role: 'user', content }, ...extra });
const asst = (content) => ({ role: 'assistant', message: { id: 'msg_' + randomUUID().slice(0, 12), model: 'fake-model', role: 'assistant', content } });

/** The benchmark fixture as a real transcript: user, assistant, thinking, tool calls and results. */
function fixtureMessages(rows) {
  const out = [];
  for (const r of rows) {
    if (r.kind === 'user') out.push(user(r.text));
    else if (r.kind === 'assistant') out.push(asst([{ type: 'text', text: r.text }]));
    else if (r.kind === 'thinking') out.push(asst([{ type: 'thinking', thinking: r.text, signature: '' }]));
    else if (r.kind === 'tool') {
      const id = 'toolu_' + r.id;
      out.push(asst([{ type: 'tool_use', id, name: r.name, input: r.input }]));
      if (r.result) out.push(user([{ type: 'tool_result', tool_use_id: id, content: r.result.text, is_error: r.result.isError }]));
    }
  }
  return out;
}


/** One of every row kind the transcript draws (system rows come from the CLI's tags). */
function rowKinds() {
  const long = Array.from({ length: 40 }, (_, i) => `Line ${i + 1} of a long message, long enough to be cut at 1600 characters.`).join('\n') + '\nTHE END OF THE LONG MESSAGE';
  return [
    user([{ type: 'text', text: 'Here is a screenshot' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: gradientPng() } }]),
    asst([{ type: 'thinking', thinking: 'Considering the screenshot carefully.', signature: '' }]),
    asst([{ type: 'text', text: 'It shows **a gradient**. See [the docs](https://example.com/docs).' }]),
    user(long),
    asst([{ type: 'tool_use', id: 'toolu_rows1', name: 'Bash', input: { command: 'ls -la /tmp/some/really/long/path/that/goes/on/and/on/and/on/and/on/and/on/and/on/file.txt', description: 'List the files in a very long directory path that needs to be cut in the middle somewhere' } }]),
    user([{ type: 'tool_result', tool_use_id: 'toolu_rows1', content: 'total 0\nfile.txt', is_error: false }]),
    asst([{ type: 'tool_use', id: 'toolu_rows2', name: 'Read', input: { file_path: '/etc/hosts' } }]),
    user([{ type: 'tool_result', tool_use_id: 'toolu_rows2', content: 'No such file', is_error: true }]),
    asst([{ type: 'tool_use', id: 'toolu_rows3', name: 'TodoWrite', input: { todos: [{ content: 'Write the tests', status: 'completed', activeForm: 'Writing the tests' }, { content: 'Ship it', status: 'in_progress', activeForm: 'Shipping it' }, { content: 'Celebrate', status: 'pending', activeForm: 'Celebrating' }] } }]),
    user('<task-notification><task-id>b1</task-id><status>completed</status><summary>Background agent finished</summary><result>**All** checks passed.</result></task-notification>'),
    user('<local-command-stdout>Compacted the conversation</local-command-stdout>'),
    user('[Request interrupted by user]'),
    user('Summary of the earlier conversation: the user asked for row kinds.', { isCompactSummary: true }),
    user('Find the needle in this message'),
    asst([{ type: 'text', text: 'The needle is here, and another needle there.' }]),
  ];
}

/**
 * One call of every tool the cards draw, with results, and a Markdown answer
 * with a code block and file links (in a paragraph, a quote and a table) to
 * files written into `dir` (an HTML page with relative assets, Markdown, a
 * Word file), for tools.cjs.
 */
function toolKinds(dir, port) {
  mkdirSync(join(dir, 'site/img'), { recursive: true });
  // The page reports what it could reach: its own assets yes; the app, its bridge and the network no.
  writeFileSync(join(dir, 'site/index.html'), '<!doctype html><html><head><meta charset="utf-8"><title>Preview page</title><link rel="stylesheet" href="style.css"></head>' +
    '<body><h1 id="t">Preview page</h1><img id="logo" src="img/logo.svg" width="20" height="20"><script src="app.js"></script></body></html>');
  writeFileSync(join(dir, 'site/style.css'), '#t { color: rgb(1, 2, 3); }');
  writeFileSync(join(dir, 'site/img/logo.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"><rect width="20" height="20" fill="red"/></svg>');
  writeFileSync(join(dir, 'site/app.js'), `
    const r = { origin: window.origin, ownBridge: typeof window.binary };
    try { r.parent = typeof window.parent.document; } catch { r.parent = 'blocked'; }
    try { r.parentBridge = typeof window.parent.binary; } catch { r.parentBridge = 'blocked'; }
    r.css = getComputedStyle(document.getElementById('t')).color;
    const img = document.getElementById('logo');
    const done = () => { r.img = img.complete && img.naturalWidth > 0; window.__probe = r; };
    fetch('http://127.0.0.1:${port}/healthz').then(() => (r.net = 'reached'), () => (r.net = 'blocked')).finally(() => (img.complete ? done() : (img.onload = img.onerror = done)));
  `);
  writeFileSync(join(dir, 'notes.md'), '# Notes\n\nSome **markdown** source.\n');
  writeFileSync(join(dir, 'report.docx'), 'PK not really a docx');
  const md = [
    '## Results',
    '::browser-complete{title="Checked browser output"}',
    'Tracking octo/repo#12 and [the PR](https://github.com/octo/repo/pull/34).',
    'The page is at [the site](site/index.html) and the notes at [notes](notes.md:3).',
    '',
    '- [x] built',
    '- [ ] shipped',
    '  ```bash',
    '  echo one \\',
    '    --first',
    '',
    '  echo two',
    '  ```',
    '- Review `results`',
    '> Quoted: see [the notes](notes.md#top)',
    '',
    '| File | Kind |',
    '|---|---|',
    '| [missing](missing.txt) | text |',
    '| [report](report.docx) | Word |',
    '',
    'And [the web](https://example.com/web). 见https://example.com/raw?a=1&b=2。',
  ].join('\n');
  const calls = [
    ['Bash', { command: 'npm test', description: 'Run the tests' }, 'ok 12 tests', false],
    ['Read', { file_path: join(dir, 'notes.md') }, '# Notes', false],
    ['Write', { file_path: join(dir, 'out.txt'), content: 'written content' }, 'File created', false],
    ['Edit', { file_path: join(dir, 'notes.md'), old_string: 'old line', new_string: 'new line' }, 'Edited', false],
    ['MultiEdit', { file_path: join(dir, 'notes.md'), edits: [{ old_string: 'a', new_string: 'b' }, { old_string: 'c', new_string: 'd' }] }, 'Edited', false],
    ['NotebookEdit', { notebook_path: join(dir, 'n.ipynb'), new_source: 'print(1)' }, 'Edited', false],
    ['Grep', { pattern: 'TODO', path: dir }, 'notes.md', false],
    ['Glob', { pattern: '**/*.md' }, 'notes.md', false],
    ['WebFetch', { url: 'https://example.com/page', prompt: 'Summarize' }, 'A page', false],
    ['WebSearch', { query: 'binary electron' }, 'Results', false],
    ['Task', { description: 'Explore the code', prompt: 'Look at **the parser** and report.', subagent_type: 'Explore' }, 'Done exploring', false],
    ['Skill', { skill: 'pdf' }, 'Loaded', false],
    ['AskUserQuestion', { questions: [{ header: 'Lib', question: 'Which library?', multiSelect: false, options: [{ label: 'Preact', description: 'small' }, { label: 'React' }] }], answers: { 'Which library?': 'Preact' } }, 'Answered', false],
    ['ExitPlanMode', { plan: '### Plan\n1. Port the cards\n2. Test them' }, 'Approved', false],
    ['mcp__github__get_issue', { owner: 'o', repo: 'r', issue_number: 1 }, '{}', false],
    ['SomethingElse', { zeta: 1, alpha: 'first' }, 'Failed badly', true],
    ['mcp__codex_app__set_thread_title', { title: 'Verify package' }, 'OK', false],
    ['Bash', { command: 'git status' }, 'clean', false],
    ['run_command', { CommandLine: 'node --version' }, 'v22', false],
    ['Bash', { command: 'npm run build' }, 'built', false],
    ['Bash', { command: 'npm test' }, '1 failed', true],
  ];
  const out = [user('Show me every tool'), asst([{ type: 'text', text: md }])];
  calls.forEach(([name, input, result, isError], i) => {
    const id = 'toolu_tools' + i;
    out.push(asst([{ type: 'tool_use', id, name, input }]));
    out.push(user([{ type: 'tool_result', tool_use_id: id, content: result, is_error: isError }]));
  });
  out.push(asst([{ type: 'text', text: 'All tools shown.' }]));
  return out;
}

export async function startSandbox({ port = 7399, sessions = 1500, inbox = false, log = () => {} } = {}) {
  if (!existsSync(join(SERVER, 'dist/src/main.js'))) throw new Error('build the server first: cd server && npm ci && npm run build');
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'binary-electron-sandbox-')));
  const home = join(root, 'binaryd');
  const userHome = join(root, 'home');
  const configDir = join(root, 'claude');
  const work = join(root, 'work');
  for (const d of [home, userHome, join(configDir, 'projects'), join(configDir, 'sessions'), work]) mkdirSync(d, { recursive: true });
  const token = 'bin_sandbox_' + randomBytes(12).toString('hex');
  writeFileSync(join(home, 'server.json'), JSON.stringify({
    name: 'Sandbox', listen: `127.0.0.1:${port}`, token, claudePath: FAKE, idleTimeoutMinutes: 30, allowBypassPermissions: false,
    defaultPermissionMode: 'default', desktopLinks: false, chrome: false, agents: { claude: true, codex: false, agy: false },
    // Task output is read from CLAUDE_CODE_TMPDIR (the sandbox's own), which binaryd drops unless kept.
    keepEnv: ['CLAUDE_CODE_TMPDIR'],
  }, null, 2), { mode: 0o600 });

  // Projects (folders that exist) and sessions spread over the last ten days.
  const rand = rng(7);
  const projects = ['alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta'].map((p) => {
    const dir = join(work, p);
    mkdirSync(dir, { recursive: true });
    return dir;
  });
  const now = Date.now();
  const titles = ['Fix the login redirect', 'Speed up the sidebar', '[waiting on review] PR 1271', 'Refactor the cache', '[done] Update docs',
    'Investigate flaky test', '修复滚动时的跳动', 'Add dark mode', 'Write the migration', 'Profile startup'];
  const ids = { long: randomUUID(), chat: randomUUID(), image: randomUUID(), rows: randomUUID(), agents: randomUUID(), tools: randomUUID() };
  if (inbox) {
    // Separate from the sessions opened by earlier drivers in the same sandbox.
    ids.direct = randomUUID();
    ids.fromBell = randomUUID();
    ids.fromAlert = randomUUID();
    for (const id of [ids.direct, ids.fromBell, ids.fromAlert]) {
      writeTranscript(configDir, projects[1], id, [user('Review this notification')], now - 86_400_000);
    }
    const targets = [ids.fromBell, ids.fromBell, ids.fromBell, ids.fromAlert, ids.direct, ids.direct, randomUUID()];
    const unread = targets.map((session, i) => ({
      title: 'Review ' + i, id: i === 3 ? 'notify-test' : randomUUID(), message: 'Open the session to review the results.',
      priority: i === 0 ? 'high' : 'normal', session, at: now - i * 90_000,
    }));
    writeFileSync(join(home, 'sessions.json'), JSON.stringify({ sessions: {}, unread }));
  }
  const files = {};
  if (existsSync(FIXTURE)) {
    const rows = JSON.parse(readFileSync(FIXTURE, 'utf8')).rows;
    writeTranscript(configDir, projects[0], ids.long, fixtureMessages(rows), now - 60_000);
  } else log('no fixture; run node bench/fixtures/generate.mjs mixed-5k for a long transcript');
  files.chat = writeTranscript(configDir, projects[1], ids.chat, [user('Say hello'), asst([{ type: 'text', text: 'Hello! **How can I help?**' }])], now - 30_000);
  writeTranscript(configDir, projects[2], ids.image, [
    user([{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: gradientPng() } }, { type: 'text', text: 'What is in this picture?' }]),
    asst([{ type: 'text', text: 'A small gradient.' }]),
  ], now - 40_000);
  writeTranscript(configDir, projects[3], ids.rows, rowKinds(), now - 20_000);
  // A session that ran a subagent (a Task call and its result), with the subagent's own transcript.
  const agentPrompt = 'Find every TODO in the sources';
  writeTranscript(configDir, projects[4], ids.agents, [
    user('Look for TODOs with a subagent'),
    asst([{ type: 'tool_use', id: 'toolu_agent1', name: 'Task', input: { description: 'Find TODOs', prompt: agentPrompt, subagent_type: 'general-purpose' } }]),
    user([{ type: 'tool_result', tool_use_id: 'toolu_agent1', content: 'Found 3 TODOs.' }]),
    asst([{ type: 'text', text: 'The subagent found 3 TODOs.' }]),
    user('<task-notification><task-id>b7</task-id><output-file>/tmp/claude/tasks/b7.output</output-file><status>completed</status><summary>Build finished</summary></task-notification>'),
  ], now - 25_000);
  ids.agent = 'a' + randomBytes(8).toString('hex');
  files.agent = writeSubagent(configDir, projects[4], ids.agents, ids.agent, [
    user(agentPrompt),
    asst([{ type: 'text', text: 'Searching the sources for TODO markers.' }]),
    asst([{ type: 'tool_use', id: 'toolu_sub1', name: 'Grep', input: { pattern: 'TODO' } }]),
    user([{ type: 'tool_result', tool_use_id: 'toolu_sub1', content: 'a.ts:1 TODO\nb.ts:2 TODO\nc.ts:3 TODO' }]),
    asst([{ type: 'text', text: 'Found 3 TODOs.' }]),
  ], now - 26_000);
  // Background task output where binaryd reads it (CLAUDE_CODE_TMPDIR/<cwd>/<session>/tasks/<task>.output): that session's notification task b7.
  const tmp = join(root, 'tmp');
  const taskDir = join(tmp, dashed(projects[4]), ids.agents, 'tasks');
  mkdirSync(taskDir, { recursive: true });
  writeFileSync(join(taskDir, 'b7.output'), Array.from({ length: 80 }, (_, i) => `build step ${i + 1}`).join('\n') + '\nBUILD OK\n');
  writeTranscript(configDir, projects[4], ids.tools, toolKinds(projects[4], port), now - 10_000);
  for (let i = 0; i < sessions; i++) {
    const cwd = projects[Math.floor(rand() * projects.length)];
    const title = titles[i % titles.length] + (i >= titles.length ? ` #${i}` : '');
    const age = Math.floor(rand() * rand() * 10 * 86_400_000) + 120_000;
    writeTranscript(configDir, cwd, randomUUID(), [user(title + '\n\nDetails for this synthetic session.'), asst([{ type: 'text', text: `Working on it (${i}).` }])], now - age);
  }

  // A gh that always fails comes first on binaryd's PATH: GET /github/issue never reaches GitHub from a test.
  const fakeBin = join(root, 'bin');
  mkdirSync(fakeBin, { recursive: true });
  writeFileSync(join(fakeBin, 'gh'), '#!/bin/sh\necho "gh is disabled in the sandbox" >&2\nexit 1\n', { mode: 0o755 });
  const env = { PATH: fakeBin + ':' + process.env.PATH, HOME: userHome, CLAUDE_CONFIG_DIR: configDir, BINARY_HOME: home, LANG: 'en_US.UTF-8', CLAUDE_CODE_TMPDIR: join(root, 'tmp') };
  const url = `http://127.0.0.1:${port}`;
  let child;
  async function up() {
    child = spawn(process.execPath, [join(SERVER, 'dist/src/main.js'), 'serve', '--home', home], { env, cwd: work, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.on('data', (d) => log(String(d).trimEnd()));
    child.stderr.on('data', (d) => log(String(d).trimEnd()));
    for (let i = 0; ; i++) {
      try {
        const r = await fetch(url + '/healthz');
        if (r.ok) break;
      } catch {}
      if (child.exitCode !== null) throw new Error('sandbox binaryd exited');
      if (i > 100) throw new Error('sandbox binaryd did not start');
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  async function down() {
    if (child.exitCode !== null) return;
    child.kill('SIGTERM');
    await new Promise((r) => {
      const t = setTimeout(() => (child.kill('SIGKILL'), r()), 5000);
      child.once('exit', () => (clearTimeout(t), r()));
    });
  }
  await up();
  return {
    url, token, root, home, ids, projects, files, tmp: join(root, 'tmp'), dashed,
    get pid() {
      return child.pid;
    },
    /** Stops binaryd, keeping its home and transcripts (resume() starts it again on the same port). */
    pause: down,
    resume: up,
    async stop(keep = false) {
      await down();
      if (!keep) rmSync(root, { recursive: true, force: true });
    },
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const arg = (n, d) => {
    const i = process.argv.indexOf(n);
    return i >= 0 ? process.argv[i + 1] : d;
  };
  const sb = await startSandbox({ port: Number(arg('--port', 7399)), sessions: Number(arg('--sessions', 1500)), log: (s) => console.log('[binaryd]', s) });
  console.log(`sandbox binaryd (pid ${sb.pid}) at ${sb.url}\n  token: ${sb.token}\n  run the app against it:\n    BINARY_HOME=${sb.home} BINARY_ELECTRON_DIR=${sb.root}/client npm start`);
  const stop = async () => {
    await sb.stop(process.argv.includes('--keep'));
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}
