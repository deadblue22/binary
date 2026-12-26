// Drives the app shell for test/e2e/run.mjs: menus and their enabled
// states, configurable shortcuts (changed in Settings, then used), key
// dispatch rules (Latin layout, input-method composition), notifications
// and the badge (recorded by the test hook, never posted), the main window
// closed with the streams still running and reopened, and a second launch
// focusing this one. Loaded by the main process through BINARY_ELECTRON_E2E.

const fs = require('node:fs');
const path = require('node:path');
const { Menu } = require('electron');

exports.run = async ({ win: first, shell, openSettings }) => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const log = (...a) => console.log('[e2e shell]', ...a);
  const clientDir = process.env.E2E_CLIENT_DIR;
  const signals = process.env.E2E_SIGNALS;
  const chat = process.env.E2E_CHAT;
  let win = first;
  const js = (code, w = win) => w.webContents.executeJavaScript(`(() => { const B = window.__binary; ${code} })()`);
  async function until(what, fn, ms = 15000) {
    const t0 = Date.now();
    for (;;) {
      const v = await fn();
      if (v) return v;
      if (Date.now() - t0 > ms) throw new Error('timed out waiting for ' + what);
      await sleep(50);
    }
  }
  const page = (what, code, ms, w) => until(what, () => js(code, w), ms);
  const item = (id) => Menu.getApplicationMenu().getMenuItemById(id);
  const readJson = (f) => {
    try {
      return JSON.parse(fs.readFileSync(path.join(clientDir, f), 'utf8'));
    } catch {
      return undefined;
    }
  };
  /** A key press through the window's input pipeline (as typed). */
  const press = (w, keyCode, modifiers) => {
    w.webContents.sendInputEvent({ type: 'keyDown', keyCode, modifiers });
    w.webContents.sendInputEvent({ type: 'keyUp', keyCode, modifiers });
  };
  const cmd = process.platform === 'darwin' ? 'meta' : 'control';
  const sel = (w) => js(`return B.selection.value && B.selection.value.session`, w);
  const shot = async (name, w = win) => {
    if (!process.env.E2E_SHOTS) return;
    fs.mkdirSync(process.env.E2E_SHOTS, { recursive: true });
    await sleep(300);
    fs.writeFileSync(path.join(process.env.E2E_SHOTS, 'shell-' + name + '.png'), (await w.webContents.capturePage()).toPNG());
  };

  // 1. The menus: items of actions with a handler are enabled, the others wait for one.
  await page('server online', `return B.servers.value[0]?.status.kind === 'online'`);
  await page('sessions listed', `const s = B.list.server(B.servers.value[0].view.id); return s && s.nodes.size > 1000`);
  await until('menu states from the page', () => item('action:previousSession')?.enabled);
  for (const id of ['previousSession', 'nextSession', 'newSession', 'searchSessions', 'biggerText', 'smallerText', 'defaultTextSize']) {
    if (!item('action:' + id).enabled) throw new Error(`menu ${id} disabled`);
  }
  for (const id of ['togglePin', 'find', 'lowerEffort', 'raiseEffort', 'lowerEffort:2', 'previousModel', 'nextModel']) {
    if (item('action:' + id).enabled) throw new Error(`menu ${id} enabled without a handler`);
  }
  // A view registering a handler enables its item; unregistering disables it again.
  await js(`window.__offFind = B.registerAction('find', { run: () => (window.__found = (window.__found || 0) + 1) }); return true`);
  await until('Find enabled', () => item('action:find').enabled);
  item('action:find').click();
  await page('Find ran from the menu', `return window.__found === 1`);
  await js(`window.__offFind(); return true`);
  await until('Find disabled again', () => !item('action:find').enabled);
  // Session Info: only with a session open.
  await js(`B.select(null); return true`);
  if (await js(`return B.runAction('sessionInfo')`)) throw new Error('Session Info ran with no session open');
  log('menus: handled actions enabled, others disabled until a handler registers (Find: registered, run from the menu, unregistered)');

  // 2. Previous / Next by key and by menu over the visible order.
  const order = await js(`const out = []; for (const r of B.list.rows(0, 40)) if (r.t === 'session') out.push(r.node.s.id); return out`);
  press(win, 'Down', [cmd, 'alt']);
  await until('first session selected by ⌥⌘↓', async () => (await sel()) === order[0]);
  press(win, 'Down', [cmd, 'alt']);
  await until('second session', async () => (await sel()) === order[1]);
  press(win, 'Up', [cmd, 'alt']);
  await until('back to the first', async () => (await sel()) === order[0]);
  item('action:nextSession').click();
  await until('next by the menu', async () => (await sel()) === order[1]);
  const runs = await js(`return B.dispatched.filter((d) => d.id === 'nextSession' || d.id === 'previousSession').map((d) => d.source + ':' + d.ran)`);
  if (runs.filter((r) => r.endsWith(':true')).length !== 4) throw new Error('step runs ' + JSON.stringify(runs));
  log('Previous / Next: ⌥⌘↓ ⌥⌘↓ ⌥⌘↑ and the menu moved the selection once per press', JSON.stringify(runs));

  // 3. Toggle Sidebar (⌘B): typed; not while an input method composes; on another script's layout.
  const hidden = () => js(`return document.querySelector('.app').classList.contains('no-sidebar')`);
  press(win, 'B', [cmd]);
  await until('sidebar hidden', hidden);
  await shot('1-no-sidebar');
  const synth = (o) => js(`window.dispatchEvent(new KeyboardEvent('keydown', Object.assign({ bubbles: true, cancelable: true }, ${JSON.stringify(o)}))); return true`);
  const mod = process.platform === 'darwin' ? { metaKey: true } : { ctrlKey: true };
  await synth({ key: 'b', code: 'KeyB', isComposing: true, ...mod });
  await sleep(100);
  if (!(await hidden())) throw new Error('⌘B ran while an input method composed');
  await synth({ key: 'и', code: 'KeyB', ...mod });
  await until('sidebar shown by ⌘B on a Cyrillic layout', async () => !(await hidden()));
  if ((await js(`return localStorage.getItem('showSidebar')`)) !== 'true') throw new Error('showSidebar not saved');
  await shot('0-with-sidebar');
  log('Toggle Sidebar: ⌘B typed, ignored while composing, works on a Cyrillic layout; saved');

  // 4. Window minimum sizes follow the inspector setting (Session Info ⌥⌘I toggles it).
  const [mw0] = win.getMinimumSize();
  press(win, 'I', [cmd, 'alt']);
  await until('inspector off', () => readJson('appearance.json')?.inspector === false);
  await until('min width without the inspector', () => win.getMinimumSize()[0] === 760);
  press(win, 'I', [cmd, 'alt']);
  await until('min width with the inspector', () => win.getMinimumSize()[0] === 1040);
  if (mw0 !== 1040 || win.getMinimumSize()[1] !== 560) throw new Error('minimum size ' + win.getMinimumSize());
  log('Session Info: ⌥⌘I flips the inspector setting; minimum width 1040 / 760, height 560');

  // 5. Change a shortcut in Settings → Shortcuts, then use it; the menu follows.
  const sw = openSettings('shortcuts');
  await new Promise((r) => (sw.webContents.isLoading() ? sw.webContents.once('did-finish-load', r) : r()));
  const S = (code) => js(code, sw);
  await page('shortcuts tab', `return document.querySelectorAll('.sc-row').length === 20 && document.querySelector('.sc-row[data-action="togglePin"] .sc-key')?.textContent === '${process.platform === 'darwin' ? '⌘P' : 'Ctrl+P'}'`, 15000, sw);
  const row = (a) => `document.querySelector('.sc-row[data-action="${a}"]')`;
  await S(`${row('nextSession')}.querySelector('.sc-key').click(); return true`);
  await page('recording', `return ${row('nextSession')}.querySelector('.sc-key.recording') !== null`, 5000, sw);
  await until('menu keys dropped while recording', () => !item('action:find').accelerator);
  sw.webContents.focus();
  press(sw, 'J', [cmd]);
  await until('shortcuts.json saved', () => readJson('shortcuts.json')?.nextSession?.[0] === 'cmd j');
  await until('menu shows the new key', () => item('action:nextSession')?.accelerator === (process.platform === 'darwin' ? 'Command+J' : 'Control+J'));
  if (!item('action:find').accelerator) throw new Error('menu keys not back after recording');
  await page('row shows ⌘J', `return ${row('nextSession')}.querySelector('.sc-key').textContent === ${JSON.stringify(process.platform === 'darwin' ? '⌘J' : 'Ctrl+J')}`, 5000, sw);
  await page('changed count', `return document.querySelector('.sc-footer').textContent.includes('Changed: 1')`, 5000, sw);
  await shot('2-shortcuts-tab', sw);
  const before = await sel();
  press(win, 'J', [cmd]);
  await until('⌘J steps to the next session', async () => (await sel()) !== before);
  const afterJ = await sel();
  press(win, 'Down', [cmd, 'alt']);
  await sleep(300);
  if ((await sel()) !== afterJ) throw new Error('the old key still runs Next');
  // A key owned by another action: "used by" with Replace.
  await S(`${row('nextSession')}.querySelector('.sc-key').click(); return true`);
  await page('recording again', `return !!document.querySelector('.sc-key.recording')`, 5000, sw);
  press(sw, 'K', [cmd]);
  await shot('3-recording', sw);
  await page('used by Search Sessions', `return ${row('nextSession')}.querySelector('.sc-message')?.textContent.includes('is used by “Search Sessions”')`, 5000, sw);
  await shot('4-used-by', sw);
  await S(`[...${row('nextSession')}.querySelectorAll('.sc-message button')].find((b) => b.textContent === 'Replace').click(); return true`);
  await until('taken from Search Sessions', () => JSON.stringify(readJson('shortcuts.json')) === JSON.stringify({ nextSession: ['cmd k'], searchSessions: [] }));
  await page('Search Sessions Off', `return ${row('searchSessions')}.textContent.includes('Off')`, 5000, sw);
  // Reserved, and the ⌘+arrow switch.
  await S(`${row('find')}.querySelector('.sc-key').click(); return true`);
  await page('recording Find', `return !!document.querySelector('.sc-key.recording')`, 5000, sw);
  press(sw, 'Q', [cmd]);
  await page('reserved', `return ${row('find')}.querySelector('.sc-message')?.textContent.includes('is reserved')`, 5000, sw);
  await S(`document.querySelector('.sc-arrows input').click(); return true`);
  await until('⌘+arrows off', () => readJson('shortcuts.json')?.previousModel?.length === 0);
  if (item('action:lowerEffort:2')) throw new Error('second effort item left with ⌘← off');
  await S(`[...document.querySelectorAll('.sc-footer button')].find((b) => b.textContent === 'Restore Defaults').click(); return true`);
  await until('defaults again', () => JSON.stringify(readJson('shortcuts.json')) === '{}');
  await until('menu back to ⌥⌘↓', () => item('action:nextSession')?.accelerator === (process.platform === 'darwin' ? 'Command+Alt+Down' : 'Control+Alt+Down') && !!item('action:lowerEffort:2'));
  log('Shortcuts: recorded ⌘J for Next (menu and keys follow), took ⌘K from Search Sessions with Replace, ⌘Q reserved, ⌘+arrows off, Restore Defaults');
  // A key pressed in Settings runs in the main window.
  const s0 = await sel();
  sw.webContents.focus();
  press(sw, 'Down', [cmd, 'alt']);
  await until('forwarded from Settings', async () => (await sel()) !== s0);
  sw.close();
  log('a shortcut typed in the Settings window runs in the main window');

  // 6. Notifications (recorded by the hook) and the badge.
  const sink = shell.sink;
  sink.active = false;
  const servers = readJson('servers.json');
  const api = async (method, p, body) => {
    const r = await fetch(`${servers[0].url}/api/v1${p}`, { method, headers: { Authorization: `Bearer ${servers[0].token}`, 'Content-Type': 'application/json', 'X-Binary-Agents': '1' }, body: body ? JSON.stringify(body) : undefined });
    if (!r.ok) throw new Error(`${method} ${p}: ${r.status} ${await r.text()}`);
    return r.json();
  };
  await js(`B.select({ server: B.servers.value[0].view.id, session: ${JSON.stringify(chat)} }); return true`);
  await page('chat open', `return B.session()?.loaded.value`);
  await api('POST', `/sessions/${chat}/messages`, { text: 'please ask permission', steer: false });
  const approval = await until('Needs approval note', () => sink.notes.find((n) => n.id === `${chat}-Needs approval`));
  if (!approval.title.startsWith('Needs approval · ') || !/ · /.test(approval.subtitle) || !approval.body) throw new Error('note ' + JSON.stringify(approval));
  await until('badge 1', () => sink.badge === 1);
  await page('permission card', `return !!document.querySelector('.perm-card')`, 20000);
  await js(`[...document.querySelectorAll('.perm-card button')].find((b) => b.textContent === 'Allow').click(); return true`);
  const finished = await until('Finished note', () => sink.notes.find((n) => n.id === `${chat}-Finished`), 30000);
  await until('badge 0', () => sink.badge === 0);
  log(`notifications: "${approval.title}" / "${approval.subtitle}" / "${approval.body}"; then "${finished.title}"; badge 1 then 0`);
  // While active nothing is posted.
  sink.active = true;
  const n0 = sink.notes.length;
  await api('POST', `/sessions/${chat}/messages`, { text: 'hello while active', steer: false });
  await page('reply while active', `return [...document.querySelectorAll('.transcript .row.md')].some((e) => e.textContent.includes('echo: hello while active'))`, 20000);
  await sleep(800);
  if (sink.notes.length !== n0) throw new Error('posted while active: ' + JSON.stringify(sink.notes.slice(n0)));
  sink.active = false;
  // A click selects the session (and brings the app forward).
  await js(`B.select(null); return true`);
  if (!shell.notifier.click(approval.id)) throw new Error('no note to click');
  await until('clicked note selected its session', async () => (await sel()) === chat);
  log('notifications: none while active; a click selected the session');

  await js('B.select(null); return true');
  await until('no selected session', async () => !(await sel()));
  shell.notifier.watch.handle({ t: 'global', server: servers[0].id, ev: {
    type: 'agentNotification', id: 'notify-test', session: chat, title: 'Review', message: 'Decision pending', priority: 'normal',
  } });
  const proactive = sink.notes.find(n => n.kind === 'Agent update');
  if (!proactive || proactive.body.includes('Decision') || !shell.notifier.click(proactive.id)) throw new Error('agent notification');
  await until('agent notification opens its session', async () => (await sel()) === chat);
  log('agent notification hides private text and opens the right session');

  // 7. The main window closed: the app runs on, its streams too (a notification arrives); the Dock icon reopens it on the same session.
  const closed = new Promise((r) => win.once('closed', r));
  win.close();
  await closed;
  if (shell.mainWindow()) throw new Error('main window still there');
  const frame = JSON.parse(fs.readFileSync(path.join(clientDir, 'window.json'), 'utf8'));
  if (!frame.bounds || frame.bounds.width < 760) throw new Error('window.json ' + JSON.stringify(frame));
  if (item('action:nextSession').enabled) throw new Error('Next enabled with no window');
  if (!item('action:biggerText').enabled) throw new Error('Bigger Text disabled with no window');
  await api('POST', `/sessions/${chat}/messages`, { text: 'please ask permission again', steer: false });
  const again = await until('a note with no window open', () => sink.notes.find((n) => n.id === `${chat}-Needs approval` && n !== approval), 20000);
  await until('badge with no window', () => sink.badge === 1);
  log('window closed: the app stays, window.json saved', JSON.stringify(frame.bounds), '; streams alive:', again.title);
  require('electron').app.emit('activate');
  win = await until('main window again', () => shell.mainWindow());
  await new Promise((r) => (win.webContents.isLoading() ? win.webContents.once('did-finish-load', r) : r()));
  await page('reopened on the same session', `return B.selection.value?.session === ${JSON.stringify(chat)} && B.session()?.loaded.value`, 20000);
  await page('permission card after reopening', `return !!document.querySelector('.perm-card')`, 20000);
  await js(`[...document.querySelectorAll('.perm-card button')].find((b) => b.textContent === 'Allow').click(); return true`);
  await until('badge 0 again', () => sink.badge === 0, 30000);
  await until('menu states from the new window', () => item('action:nextSession')?.enabled);
  log('reopened: same session selected, permission allowed, menus enabled again');

  // 8. A second launch focuses this one and ends.
  fs.writeFileSync(path.join(signals, 'second'), '');
  const code = await until('second instance done', () => {
    try {
      return { code: Number(fs.readFileSync(path.join(signals, 'second-done'), 'utf8')) };
    } catch {
      return null;
    }
  }, 30000);
  if (code.code !== 0) throw new Error('second instance exit ' + code.code);
  if (shell.secondInstances() !== 1) throw new Error('second-instance events ' + shell.secondInstances());
  if (!shell.mainWindow()) throw new Error('no main window after a second launch');
  log('a second launch exited (0) and brought this instance forward');
};
