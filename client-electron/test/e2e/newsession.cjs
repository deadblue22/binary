// The new-session screen, projects, the directory browser and Agent settings
// end to end, against the sandbox's fake Claude Code (it answers "echo: …").
// A throwaway git repository is made inside the sandbox's home for the
// branch menu. Cases the sandbox can't produce are driven with fake events
// and say so: an agent update in progress (POST /agents/{a}/upgrade would
// install software, so it is never called).

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

exports.run = async ({ win, openSettings }) => {
  const wc = win.webContents;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const log = (...a) => console.log('[e2e new-session]', ...a);
  const mac = process.platform === 'darwin';
  const CMD = mac ? 'meta' : 'control';
  const js = (code) => wc.executeJavaScript(`(async () => { const B = window.__binary; const P = window.__binaryProjects; const N = window.__binaryNet; const m = B.newSession(); ${code} })()`);
  async function until(what, code, ms = 15000) {
    const t0 = Date.now();
    for (;;) {
      const v = await js(code);
      if (v) return v;
      if (Date.now() - t0 > ms) throw new Error('timed out waiting for ' + what);
      await sleep(50);
    }
  }
  async function click(selectorCode, clickCount = 1) {
    const r = await js(`const el = ${selectorCode}; if (!el) return null; el.scrollIntoView({ block: 'nearest' }); const b = el.getBoundingClientRect(); return { x: Math.round(b.left + Math.min(b.width / 2, 60)), y: Math.round(b.top + b.height / 2) };`);
    if (!r) throw new Error('nothing to click: ' + selectorCode);
    wc.sendInputEvent({ type: 'mouseMove', x: r.x, y: r.y });
    for (let i = 1; i <= clickCount; i++) {
      wc.sendInputEvent({ type: 'mouseDown', x: r.x, y: r.y, button: 'left', clickCount: i });
      wc.sendInputEvent({ type: 'mouseUp', x: r.x, y: r.y, button: 'left', clickCount: i });
    }
  }
  const key = (keyCode, modifiers = []) => {
    wc.sendInputEvent({ type: 'keyDown', keyCode, modifiers });
    if (keyCode === 'Return' && !modifiers.length) wc.sendInputEvent({ type: 'char', keyCode: '\r' });
    wc.sendInputEvent({ type: 'keyUp', keyCode, modifiers });
  };
  const box = `document.querySelector('.ns-composer textarea')`;
  const type = async (text) => {
    wc.insertText(text);
    await sleep(40);
  };
  const shot = async (name) => {
    if (!process.env.E2E_SHOTS) return;
    fs.mkdirSync(process.env.E2E_SHOTS, { recursive: true });
    fs.writeFileSync(path.join(process.env.E2E_SHOTS, 'new-session-' + name + '.png'), (await wc.capturePage()).toPNG());
  };
  const work = process.env.E2E_WORK;
  const home = process.env.E2E_USER_HOME;

  await until('server online', `return B.servers.value[0]?.status.kind === 'online' && B.list.server(B.servers.value[0].view.id)?.nodes.size > 0`, 30000);
  const server = await js(`return B.servers.value[0].view.id`);

  // 1. ⌘N: the screen starts in the latest session's folder (no projects yet), focus in the box.
  await js(`B.runAction('newSession'); return true`);
  await until('screen', `return !!m && !!m.target.value && document.activeElement === ${box}`);
  const start = await js(`return m.target.value`);
  if (!start.folder.startsWith(work)) throw new Error('start folder ' + JSON.stringify(start));
  log('opens in the latest session’s folder, focused:', start.folder);

  // 2. A session for the fake agent in a sandbox folder: created, selected and streaming.
  const alpha = path.join(work, 'alpha');
  await js(`m.pickFolder(${JSON.stringify(server)}, ${JSON.stringify(alpha)}); return true`);
  await until('placeholder', `return document.querySelector('.ns-composer .composer-placeholder')?.textContent === 'Message Claude Code…'`);
  await js(`${box}.focus(); return true`);
  await type('first from new session');
  if (await js(`return document.querySelector('.ns-composer .round.send').disabled`)) throw new Error('send disabled');
  // Hold each network phase separately so the optimistic row must survive both.
  await js(`const invoke = N.invoke.bind(N);
    window.__starts = 0;
    N.invoke = (method, args) => {
      if (method === 'createSession') {
        window.__starts++;
        return new Promise((resolve, reject) => {
          window.__start = () => resolve(invoke(method, args));
          window.__fail = () => reject(new Error('fake start failure'));
        });
      }
      if (method === 'openSession') return new Promise((resolve) => {
        window.__open = () => { N.invoke = invoke; resolve(invoke(method, args)); };
      });
      return invoke(method, args);
    }; return true`);
  const pending = `document.querySelector('.ns-pending .utext')?.textContent === 'first from new session' && !!document.querySelector('.ns-pending .activity .shimmer')`;
  await js(`m.attachments.set([{ id:'doc', name:'test.txt', data:'QQ==', mediaType:'text/plain', size:1 }]); return true`);
  key('Return');
  await until('pending with attachment', `return document.querySelector('.ns-pending .utext')?.textContent.includes('test.txt') && !!window.__fail`);
  await js(`window.__fail(); return true`);
  await until('failed start restores the entire draft', `return ${box}.value === 'first from new session' && m.attachments.list.value[0]?.name === 'test.txt' && !!document.querySelector('.ns-error')`);
  await js(`m.attachments.clear(); ${box}.focus(); return true`);
  key('Return');
  await until('optimistic message', `return ${pending} && !${box}.value && document.activeElement === ${box}`);
  await shot('pending');
  await type('next draft');
  key('Return');
  await js(`await m.create(); if (window.__starts !== 2 || !document.querySelector('.ns-composer .round.send').disabled) throw new Error('duplicate creation'); window.__start(); return true`);
  const created = await until('selected', `const s = B.selection.value; return s && !B.newSession() && s.session`, 20000);
  await until('message survives selection', `return !!window.__open && document.querySelector('.transcript .row.user.outgoing')?.textContent.includes('first from new session')`);
  if (!await js(`const field = document.querySelector('.composer textarea'); return field && document.activeElement === field && field.value === 'next draft'`)) throw new Error('follow-up lost focus or text on selection');
  wc.insertText(' continued');
  await js(`window.__open(); return true`);
  await until('follow-up draft', `return document.querySelector('.composer textarea')?.value === 'next draft continued'`);
  await until('reply streamed', `return [...document.querySelectorAll('.transcript .row.md')].some((e) => e.textContent.includes('echo: first from new session'))`, 25000);
  await until('exactly one settled first message', `return !document.querySelector('.transcript .row.user.outgoing') && document.querySelectorAll('.transcript .row.user').length === 1`);
  log('failed draft restored, first row visible during create and open, follow-up kept, settled once');
  const memory = JSON.parse(fs.readFileSync(path.join(process.env.E2E_CLIENT_DIR, 'new-session.json'), 'utf8'));
  if (memory.last?.folder !== alpha) throw new Error('remembered place ' + JSON.stringify(memory));
  log('created', created, 'selected, reply streamed; new-session.json remembers the place');

  // A background success must not navigate away from a different new session.
  await js(`B.runAction('newSession'); return true`);
  await until('fresh draft', `return !!m?.target.value && !${box}.value`);
  await js(`m.setModel('fake'); return true`);
  const fast = `document.querySelector('.ns-composer .ctl-fast')`;
  await until('new draft offers Fast', `return ${fast}?.ariaPressed === 'false'`);
  await click(fast);
  await until('Fast selected', `return ${fast}?.ariaPressed === 'true'`);
  await js(`const invoke = N.invoke.bind(N);
    N.invoke = (method, args) => method !== 'createSession' ? invoke(method, args) : new Promise(resolve => {
      window.__speed = args[1].fastMode;
      window.__finish = () => { N.invoke = invoke; resolve(invoke(method, args)); };
    });
    m.buffer.replace('background'); window.__background = m.create(); return true`);
  await until('background start', `return !!window.__finish && !!document.querySelector('.ns-pending')`);
  await js(`B.runAction('newSession'); return true`);
  await until('second new draft', `return !!m?.target.value && !m.creating.value && !${box}.value`);
  if (!await js(`return window.__speed === true && !m.fastMode.value`)) throw new Error('Fast must apply to this request only');
  log('Fast is included in creation and resets on a new draft');
  await js(`m.buffer.replace('another'); window.__finish(); await window.__background; return true`);
  if (!await js(`return !B.selection.value && ${box}?.value === 'another' && m.canSend.value`)) throw new Error('background create stole focus or draft');
  // The second creation fails after leaving the screen. Recover on a blank ⌘N.
  await js(`const invoke = N.invoke.bind(N);
    N.invoke = (method, args) => method !== 'createSession' ? invoke(method, args) : new Promise((resolve, reject) => {
      window.__abort = () => { N.invoke = invoke; reject(new Error('background failure')); };
    });
    window.__background = m.create(); m.buffer.replace('follow-up');
    B.select({ server: ${JSON.stringify(server)}, session: ${JSON.stringify(created)} }); return true`);
  await until('back to original', `return !m && !!document.querySelector('.composer textarea')`);
  await js(`window.__abort(); await window.__background; return true`);
  if (!await js(`return B.selection.value?.session === ${JSON.stringify(created)}`)) throw new Error('background failure stole focus');
  await js(`B.runAction('newSession'); return true`);
  await until('recover failed background draft', `return m?.error.value === 'background failure' && ${box}.value === 'another\\nfollow-up'`);
  await js(`m.buffer.replace(''); B.select({ server: ${JSON.stringify(server)}, session: ${JSON.stringify(created)} }); return true`);
  await until('original after recovery', `return !m && !!document.querySelector('.composer textarea')`);
  log('background success and failure left selection untouched, failed draft recovered');

  // 3. A child session: the chip, no agent cards, parentId on the new session.
  await js(`B.startNewSession({ parent: { server: ${JSON.stringify(server)}, session: ${JSON.stringify(created)} } }); return true`);
  await until('child chip', `return document.querySelector('.ns-chip')?.textContent.includes('Child of') && !document.querySelector('.agc') && document.querySelector('.new-session .toolbar .title').textContent === 'New Child Session'`);
  await until('focus', `return document.activeElement === ${box}`);
  await type('child please');
  key('Return');
  const child = await until('child selected', `const s = B.selection.value; return s && !B.newSession() && s.session !== ${JSON.stringify(created)} && s.session`, 20000);
  await until('child summary', `const s = B.list.server(${JSON.stringify(server)}).nodes.get(${JSON.stringify(child)})?.s; return s && s.parentId === ${JSON.stringify(created)}`, 15000);
  // The screen came after a session was shown: the child's transcript shows in the window (it was once left detached and empty).
  await until('child transcript shown', `const t = B.transcript(); return t.scroller.isConnected && t.scroller.clientHeight > 0 && [...document.querySelectorAll('.transcript .row.user')].some((e) => e.textContent.includes('child please'))`, 20000);
  await js(`B.select({ server: ${JSON.stringify(server)}, session: ${JSON.stringify(created)} }); return true`);
  await until('first session shown again', `return [...document.querySelectorAll('.transcript .row.md')].some((e) => e.textContent.includes('echo: first from new session'))`, 15000);
  log('child session', child, 'has parentId', created, '; transcripts show after the new-session screen');

  // 4. ⌥⌘0: a new project with an environment variable (an invalid name blocks Save).
  await js(`B.runAction('newSession'); return true`);
  await until('screen again', `return !!m && m.target.value?.folder === ${JSON.stringify(alpha)}`);
  await sleep(200);
  key('0', ['alt', CMD]);
  await until('editor', `return !!document.querySelector('.pe')`);
  const nameNow = await js(`return document.querySelector('.pe input').value`);
  if (nameNow !== 'alpha') throw new Error('new project name ' + nameNow);
  await click(`document.querySelector('.pe-env-head')`);
  await until('env body', `return !!document.querySelector('.pe-add')`);
  await click(`document.querySelector('.pe-add')`);
  await until('env row', `return !!document.querySelector('.pe-env-key')`);
  await js(`document.querySelector('.pe-env-key').focus(); return true`);
  await type('9BAD');
  await until('bad name blocks Save', `return !!document.querySelector('.pe-note.danger') && [...document.querySelectorAll('.pe-foot .k-btn')].at(-1).disabled`);
  await js(`const k = document.querySelector('.pe-env-key'); k.select(); return true`);
  await type('E2E_VAR');
  await js(`document.querySelector('.pe-env-value').focus(); return true`);
  await type('42');
  await until('Save enabled', `return ![...document.querySelectorAll('.pe-foot .k-btn')].at(-1).disabled`);
  await shot('editor');
  await click(`[...document.querySelectorAll('.pe-foot .k-btn')].at(-1)`);
  await until('saved', `return !document.querySelector('.pe') && P.projects.some((p) => p.name === 'alpha' && p.env[0]?.key === 'E2E_VAR' && p.env[0]?.value === '42') && m.project.value?.name === 'alpha'`);
  const pj = JSON.parse(fs.readFileSync(path.join(process.env.E2E_CLIENT_DIR, 'projects.json'), 'utf8'));
  if (pj[0]?.env?.[0]?.key !== 'E2E_VAR') throw new Error('projects.json ' + JSON.stringify(pj));
  // The create request carries the project's variables.
  const env = await js(`return { env: Object.fromEntries(m.project.value.env.map((v) => [v.key, v.value])) }`);
  if (env.env.E2E_VAR !== '42') throw new Error('env ' + JSON.stringify(env));
  // The server took the project (layout sync).
  await until('server has the project', `const l = await N.call.putLayout(${JSON.stringify(server)}, {}); return l.projects?.some((p) => p.name === 'alpha' && p.env?.[0]?.key === 'E2E_VAR')`, 10000);
  log('project saved with E2E_VAR (invalid name blocked Save first); synced to the server’s layout');

  // 5. The picker: star the project with ⌘S, then ⌥⌘1 picks it from another folder.
  await click(`document.querySelector('.ns-project')`);
  await until('picker', `return !!document.querySelector('.pk') && !!document.activeElement?.closest('.pk')`);
  await until('recent folders', `return document.querySelectorAll('.pk-row').length >= 3`);
  key('Down');
  await until('cursor', `return !!document.querySelector('.pk-row.on')`);
  key('s', [CMD]);
  await until('starred', `return P.favorites[0]?.name === 'alpha' && document.querySelector('.pk-header')?.textContent === 'Starred' && !!document.querySelector('.pk-key')`);
  await shot('picker');
  key('Escape');
  await until('picker closed', `return !document.querySelector('.pk')`);
  // Another folder; then search moves the cursor to the first match and ↩ picks it.
  await js(`m.pickFolder(${JSON.stringify(server)}, ${JSON.stringify(path.join(work, 'beta'))}); return true`);
  await until('beta', `return m.folder.value.endsWith('/beta') && !m.project.value`);
  await click(`document.querySelector('.ns-project')`);
  await until('picker', `return !!document.activeElement?.closest('.pk')`);
  await type('alp');
  await until('search', `const rows = [...document.querySelectorAll('.pk-list .pk-row')]; return rows.length === 1 && rows[0].classList.contains('on')`);
  key('Return');
  await until('picked alpha', `return !document.querySelector('.pk') && m.project.value?.name === 'alpha'`);
  await js(`m.pickFolder(${JSON.stringify(server)}, ${JSON.stringify(path.join(work, 'beta'))}); return true`);
  await until('beta again', `return !m.project.value`);
  key('1', ['alt', CMD]);
  await until('⌥⌘1', `return m.project.value?.name === 'alpha'`);
  log('picker: ↓ then ⌘S starred, search + ↩ picked the match, ⌥⌘1 picked the starred project from another folder');

  // 6. Open Folder…: browse, New Folder (selected after the reload), Choose.
  await click(`document.querySelector('.ns-project')`);
  await until('picker', `return !!document.querySelector('.pk-footer')`);
  await click(`[...document.querySelectorAll('.pk-footer .pk-row')][0]`);
  await until('browser', `return document.querySelector('.db-path')?.value === ${JSON.stringify(alpha)} && document.querySelector('.db-empty')?.textContent === 'No subfolders'`);
  await until('up enabled', `return !document.querySelector('.db-toolbar .k-icon-btn').disabled`);
  await click(`document.querySelector('.db-toolbar .k-icon-btn')`);
  await until('up to work', `return document.querySelector('.db-path').value === ${JSON.stringify(work)}`);
  await click(`[...document.querySelectorAll('.db-foot .k-btn')][0]`);
  await until('prompt', `return !!document.querySelector('.k-alert input')`);
  await type('made-by-e2e');
  key('Return');
  const made = path.join(work, 'made-by-e2e');
  await until('new folder selected', `return document.querySelector('.db-row.on')?.textContent === 'made-by-e2e' && document.querySelector('.db-foot .k-primary').textContent === 'Choose'`);
  await shot('browser');
  if (!fs.statSync(made).isDirectory()) throw new Error('folder not made');
  await click(`document.querySelector('.db-foot .k-primary')`);
  await until('chosen', `return !document.querySelector('.db') && m.folder.value === ${JSON.stringify(made)}`);
  log('directory browser: up, New Folder made and selected after the reload, Choose');

  // 7. A git folder: the branch menu, and the warning color for a dirty folder switched to another branch.
  const repo = path.join(home, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  const git = (...a) => execFileSync('git', ['-C', repo, ...a], { env: { ...process.env, HOME: home, GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'e2e', GIT_AUTHOR_EMAIL: 'e2e@example.invalid', GIT_COMMITTER_NAME: 'e2e', GIT_COMMITTER_EMAIL: 'e2e@example.invalid' }, stdio: 'pipe' });
  git('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n');
  git('add', '.');
  git('commit', '-qm', 'one');
  git('branch', 'dev');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'two\n');
  await js(`m.pickFolder(${JSON.stringify(server)}, ${JSON.stringify(repo)}); return true`);
  await until('branch menu', `return document.querySelector('.ns-branch .ctl-value')?.textContent === 'main' && m.git.value?.branches.includes('dev') && m.git.value.dirty`);
  await js(`m.config.value = { ...m.config.value, branch: 'dev' }; return true`);
  await until('warning', `const b = document.querySelector('.ns-branch'); return b.style.color.includes('--warning') && b.title.startsWith('Switches the folder to dev')`);
  await js(`m.config.value = { ...m.config.value, worktree: true }; return true`);
  await until('worktree label', `return document.querySelector('.ns-branch .ctl-value').textContent === 'worktree · dev'`);
  await shot('git');
  log('git folder: branch menu from /fs/git, dirty-folder warning, worktree label');
  await js(`m.config.value = { ...m.config.value, worktree: false, branch: undefined }; return true`);

  // 8. Agent cards: Codex is disabled in the sandbox, so its card says so and opens Agent settings as a sheet.
  await until('cards', `return document.querySelectorAll('.agc-card').length === 3`);
  const sub = await js(`return document.querySelector('.agc-card[data-agent="codex"] .agc-sub').textContent`);
  if (sub !== 'Disabled') throw new Error('codex card ' + sub);
  await click(`document.querySelector('.agc-card[data-agent="codex"]')`);
  await until('agent sheet', `return document.querySelectorAll('.as-sheet .as-row').length === 3`);
  key('Escape');
  await until('sheet closed', `return !document.querySelector('.as-sheet')`);
  log('agent cards: Codex "Disabled" opens Agent settings');

  // 9. Settings → Agents: the sandbox's agents, a refresh, and (fake events) an update in progress with its log.
  const sw = openSettings('agents');
  await new Promise((r) => sw.webContents.once('did-finish-load', r));
  const S = (code) => sw.webContents.executeJavaScript(`(async () => { const B = window.__binary; const N = window.__binaryNet; ${code} })()`);
  async function suntil(what, code, ms = 15000) {
    const t0 = Date.now();
    for (;;) {
      const v = await S(code);
      if (v) return v;
      if (Date.now() - t0 > ms) throw new Error('timed out waiting for ' + what);
      await sleep(50);
    }
  }
  await suntil('agents tab', `return document.querySelectorAll('.as-row').length === 3`);
  const rows = await S(`return [...document.querySelectorAll('.as-row')].map((r) => r.dataset.agent + ': ' + r.querySelector('.as-detail span').textContent)`);
  log('agents tab:', rows.join(' | '));
  if (!rows[0].startsWith('claude: 9.9.9') || !await S(`return B.servers.value[0].info.agents.find(a => a.id === 'claude').status === 'ready'`) || !rows[1].endsWith('Disabled')) throw new Error('rows ' + rows);
  const agents = await S(`return (await N.call.configureAgent(B.servers.value[0].view.id, 'codex', null)).map((a) => a.id + ':' + a.status)`);
  if (!agents.includes('codex:disabled')) throw new Error('refresh ' + agents);
  // Simulate the managed gateway's SDK state. The sandbox itself uses an external fake Claude.
  await S(`const s = B.servers.value[0]; const agents = s.info.agents.map(a => a.id === 'claude' ?
    { ...a, upgrade: { supported: true, status: 'idle', sdkVersion: '0.3.358', sdkBase: '0.3.355', autoUpdate: true } } : a);
    B.servers.value = [{ ...s, info: { ...s.info, agents } }, ...B.servers.value.slice(1)]; return true`);
  await suntil('managed SDK controls', `const row = document.querySelector('.as-sdk');
    return row?.querySelector('input[role=switch]')?.checked && row.querySelector('button')?.textContent === 'Restore 0.3.355' &&
      row.closest('.as-row').querySelector('.as-detail').textContent.includes('SDK 0.3.358') && row.scrollWidth <= row.clientWidth`);
  // Fake: an update in progress, as the server's `agents` event would bring it.
  await S(`const s = B.servers.value[0]; const agents = s.info.agents.map((a) => a.id === 'claude' ? { ...a, upgrade: { supported: true, status: 'upgrading', output: 'l1\\nl2\\nl3\\nl4\\nl5\\nl6\\n' } } : a);
    B.servers.value = [{ ...s, info: { ...s.info, agents } }, ...B.servers.value.slice(1)]; return true`);
  await suntil('updating', `const r = document.querySelector('.as-row[data-agent="claude"]'); return !!r.querySelector('.as-updating') && r.querySelector('.as-log-btn')?.textContent === 'Show log'`);
  await S(`document.querySelector('.as-log-btn').click(); return true`);
  const tail = await suntil('log', `return document.querySelector('.as-log-text')?.textContent`);
  if (tail !== 'l2\nl3\nl4\nl5\nl6') throw new Error('log tail ' + JSON.stringify(tail));
  // A single JSON record from the Codex installer can be much wider than Settings.
  await S(`const s = B.servers.value[0]; const agents = s.info.agents.map(a => a.id === 'codex' ?
    { ...a, status: 'ready', version: '0.179.0', upgrade: { supported: true, status: 'upgrading',
      startedAt: new Date(Date.now() - 65000).toISOString(), output: JSON.stringify({ stage: 'installer_fetch', details: 'x'.repeat(2000) }) } } : a);
    B.servers.value = [{ ...s, info: { ...s.info, agents } }, ...B.servers.value.slice(1)]; return true`);
  await suntil('Codex log button', `const row = document.querySelector('.as-row[data-agent="codex"]');
    return row.querySelector('.as-updating button[aria-label="Cancel"]') && row.querySelector('.as-updating').textContent.includes('1m') && !!row.querySelector('.as-log-btn')`);
  await S(`document.querySelector('.as-row[data-agent="codex"] .as-log-btn').click(); return true`);
  await suntil('Codex log wraps, scrolls to the tail and stays inside the row', `
    const el = document.querySelector('.as-row[data-agent="codex"] .as-log-text');
    return el && el.scrollWidth <= el.clientWidth && el.scrollTop > 0 &&
      el.scrollHeight - el.clientHeight - el.scrollTop <= 1 &&
      el.getBoundingClientRect().right <= el.closest('.as-row').getBoundingClientRect().right;`);
  if (process.env.E2E_SHOTS) fs.writeFileSync(path.join(process.env.E2E_SHOTS, 'codex-log.png'), (await sw.webContents.capturePage()).toPNG());
  await S(`document.querySelector('.as-row[data-agent="codex"] .as-updating button').click(); return true`);
  await suntil('cancel returned actual agent state', `return !document.querySelector('.as-row[data-agent="codex"] .as-updating')`);
  await S(`const s = B.servers.value[0]; const agents = s.info.agents.map((a) => a.id === 'claude' ? { ...a, version: '2', upgrade: { supported: true, status: 'done', updateAvailable: false, fromVersion: '1', toVersion: '2' } } : a);
    B.servers.value = [{ ...s, info: { ...s.info, agents } }, ...B.servers.value.slice(1)]; return true`);
  if (process.env.E2E_SHOTS) fs.writeFileSync(path.join(process.env.E2E_SHOTS, 'new-session-agents.png'), (await sw.webContents.capturePage()).toPNG());
  await suntil('done', `return document.querySelector('.as-row[data-agent="claude"] .as-detail span')?.textContent === '2 · Up to date'`);
  // Project defaults edited here reach the main window's store (projects.json).
  await suntil('project defaults', `return !!document.querySelector('.as .ad')`);
  sw.close();
  log('Settings → Agents: rows, a refresh (POST /agents/codex/refresh), fake upgrade progress with the 5-line log, "2 · Up to date"');

  // 10. Size: the picker with 1,000 projects and the browser with 3,000 folders (opening and typing, measured in the page).
  const many = path.join(work, 'many');
  fs.mkdirSync(many, { recursive: true });
  for (let i = 0; i < 3000; i++) fs.mkdirSync(path.join(many, 'dir-' + String(i).padStart(4, '0')), { recursive: true });
  await js(`const list = Array.from({ length: 1000 }, (_, i) => ({ id: 'P' + i, name: 'project ' + i, folder: '/srv/p' + i, worktree: false, env: [], model: '', effort: '', permissionMode: '', starred: i % 50 === 0, lastUsed: i }));
    P.replaceOn('perf-server', []); window.__perfSaved = P.projects.filter((p) => p.server === ${JSON.stringify(server)});
    P.replaceOn(${JSON.stringify(server)}, list); return true`);
  const frame = `new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)))`;
  const perf = await js(`
    const t0 = performance.now();
    m.picking.value = true;
    while (!document.querySelector('.pk-row')) await ${frame};
    const open = performance.now() - t0;
    const rows = document.querySelectorAll('.pk-row').length;
    const input = document.querySelector('.pk-search input');
    const typing = [];
    let q = '';
    for (const ch of 'project 99') {
      q += ch;
      const t = performance.now();
      input.value = q;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await ${frame};
      typing.push(Math.round(performance.now() - t));
    }
    m.picking.value = false;
    return { open: Math.round(open), rows, typing };`);
  log('picker with 1,000 projects: open', perf.open, 'ms,', perf.rows, 'rows; typing per keystroke (ms):', perf.typing.join(' '));
  await js(`const saved = window.__perfSaved; P.replaceOn(${JSON.stringify(server)}, saved.map((p) => ({ id: p.id, name: p.name, folder: p.folder, worktree: p.worktree, env: p.env, model: p.model, effort: p.effort, permissionMode: p.permissionMode, starred: p.starred, lastUsed: p.lastUsed, preferredAgent: p.preferredAgent, agentDefaults: p.agentDefaults, branch: p.branch }))); return true`);
  const db = await js(`
    const t0 = performance.now();
    m.browsing.value = { server: ${JSON.stringify(server)}, initial: ${JSON.stringify(many)}, onPick: () => {} };
    while (!document.querySelector('.db-row')) await ${frame};
    const open = performance.now() - t0;
    const list = document.querySelector('.db-list');
    const scroll = [];
    for (let i = 1; i <= 10; i++) {
      const t = performance.now();
      list.scrollTop = i * 7000;
      list.dispatchEvent(new Event('scroll'));
      await ${frame};
      scroll.push(Math.round(performance.now() - t));
    }
    const n = document.querySelectorAll('.db-row').length;
    m.browsing.value = null;
    return { open: Math.round(open), inDom: n, scroll };`);
  log('directory browser with 3,000 folders: open', db.open, 'ms (request included),', db.inDom, 'rows in the DOM; scroll steps (ms):', db.scroll.join(' '));
  if (perf.typing.some((t) => t > 200) || db.scroll.some((t) => t > 200)) throw new Error('too slow');
  log('done');
};
