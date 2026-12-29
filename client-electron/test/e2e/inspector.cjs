// Drives the inspector package for test/e2e/run.mjs against the sandbox
// binaryd (E2E_URL / E2E_TOKEN for the driver's own requests; the page never
// sees the token). Native menus are answered here, as in sidebar.cjs.
//
// End to end: the inspector toggled with the sessionInfo action and its
// width dragged and kept; cards and their order; pin, archive and a group
// from the Organize card, confirmed on the server; a child session listed
// and opened; the subagent of a synthetic transcript opened from Subtasks,
// its conversation shown and refreshed (⌘R action) after the transcript
// grew; task output from a transcript notification; a background task from
// the fake agent: its row, its output, Stop with the spinner until it goes;
// plan usage read from the sandbox (the fake agent's /usage), the hover panel
// and Refresh. With fake events: usage and agentUsage events into the store.
// Render counts: a summary change re-renders only the rows it changes;
// scrolling the transcript re-renders nothing.

const fs = require('node:fs');
const path = require('node:path');
const { ipcMain } = require('electron');

exports.run = async ({ win, evaluate }) => {
  const wc = win.webContents;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const log = (...a) => console.log('[inspector-e2e]', ...a);
  const shots = process.env.E2E_SHOTS;
  const shot = async (name) => {
    if (!shots) return;
    fs.mkdirSync(shots, { recursive: true });
    fs.writeFileSync(path.join(shots, 'inspector-' + name + '.png'), (await wc.capturePage()).toPNG());
  };
  const js = (code) => evaluate(`(() => { const B = window.__binary; ${code} })()`);
  async function until(what, code, ms = 15000) {
    const t0 = Date.now();
    for (;;) {
      const v = await js(code);
      if (v) return v;
      if (Date.now() - t0 > ms) {
        await shot('failed-' + what.replace(/\W+/g, '-'));
        throw new Error('timed out waiting for ' + what);
      }
      await sleep(50);
    }
  }
  async function click(selectorCode, o = {}) {
    const r = await js(`const el = ${selectorCode}; if (!el) return null; if (${o.scroll !== false}) el.scrollIntoView({ block: 'nearest' }); const b = el.getBoundingClientRect(); return { x: Math.round(b.left + Math.min(b.width / 2, 60)), y: Math.round(b.top + b.height / 2) };`);
    if (!r) throw new Error('nothing to click: ' + selectorCode);
    wc.sendInputEvent({ type: 'mouseMove', x: r.x, y: r.y });
    wc.sendInputEvent({ type: 'mouseDown', x: r.x, y: r.y, button: 'left', clickCount: 1 });
    wc.sendInputEvent({ type: 'mouseUp', x: r.x, y: r.y, button: 'left', clickCount: 1 });
    await sleep(80);
  }
  const key = (keyCode, modifiers = []) => {
    wc.sendInputEvent({ type: 'keyDown', keyCode, modifiers });
    if (keyCode.length === 1 || keyCode === 'Return') wc.sendInputEvent({ type: 'char', keyCode: keyCode === 'Return' ? '\r' : keyCode, modifiers });
    wc.sendInputEvent({ type: 'keyUp', keyCode, modifiers });
  };
  async function api(method, p, body) {
    const r = await fetch(process.env.E2E_URL + '/api/v1' + p, { method, headers: { Authorization: 'Bearer ' + process.env.E2E_TOKEN, 'X-Binary-Agents': '1', ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return r.json();
  }
  async function serverUntil(what, f, ms = 15000) {
    const t0 = Date.now();
    for (;;) {
      const v = await f();
      if (v) return v;
      if (Date.now() - t0 > ms) throw new Error('timed out waiting on the server for ' + what);
      await sleep(100);
    }
  }
  // Native menus: answered with a scripted pick.
  let answer = () => null;
  ipcMain.removeHandler('ui:menu');
  let lastMenu = null;
  ipcMain.handle('ui:menu', (_e, items) => {
    lastMenu = items;
    const id = answer(items);
    answer = () => null;
    return id;
  });
  const pick = (label) => (answer = (items) => items.find((it) => it.label === label && it.id !== undefined)?.id ?? null);
  const titles = `[...document.querySelectorAll('.inspector .icard-title')].map((e) => e.textContent)`;
  const card = (title) => `[...document.querySelectorAll('.inspector .icard')].find((e) => e.querySelector('.icard-title').textContent === ${JSON.stringify(title)})`;
  const rowValue = (label) => `[...document.querySelectorAll('.inspector .irow')].find((e) => e.querySelector('.irow-label')?.textContent === ${JSON.stringify(label)})?.querySelector('.irow-value, .irow-field')?.textContent`;

  const server = await until('server online', `const s = B.servers.value[0]; return s?.status.kind === 'online' && s.view.id`);
  await until('sessions listed', `const s = B.list.server(${JSON.stringify(server)}); return s && s.nodes.size > 1000`);
  const agents = process.env.E2E_AGENTS;
  const S = (id) => JSON.stringify(id);

  // 1. The inspector is on by default; it shows for an open session, active work first, metadata initially folded.
  await js(`B.select({ server: ${S(server)}, session: ${S(agents)} }); return true`);
  await until('inspector column', `return !!document.querySelector('.app > .inspector')`);
  await until('session card', `return ${titles}.includes('Usage')`);
  const order = await js(`return ${titles}`);
  if (order.join() !== 'Subtasks,Session,Usage,Organize') throw new Error('card order ' + order.join());
  const head = (title) => `${card(title)}?.querySelector('.icard-head')`;
  const expanded = (title) => `${head(title)}?.getAttribute('aria-expanded')`;
  if (!await js(`return ${expanded('Session')} === 'false' && ${expanded('Usage')} === 'false' &&
    ${expanded('Organize')} === 'false' && ${expanded('Subtasks')} === 'true' &&
    getComputedStyle(document.querySelector('.icard')).borderWidth === '0px' &&
    getComputedStyle(document.querySelector('.inspector-bar')).borderBottomWidth === '0px' &&
    getComputedStyle(document.querySelector('.detail .toolbar')).borderBottomWidth === '0px' &&
    getComputedStyle(B.transcript().scroller).maskImage.includes('linear-gradient')`)) throw new Error('inspector layout');
  log('sections:', order.join(' · '));
  await until('loaded subtask', `return !!document.querySelector('.itask-title')`);
  await shot('1-cards');
  await click(head('Session'));
  await until('session metadata', `return ${expanded('Session')} === 'true'`);
  if (await js(`return !!(${rowValue('Server')} || ${rowValue('Agent')} || ${rowValue('Turn')})`)) throw new Error('duplicate metadata');
  await shot('1-details');
  // Exercise both kinds of feedback without touching the system clipboard.
  let copied = '';
  ipcMain.removeHandler('composer:copy');
  ipcMain.handle('composer:copy', (_e, text) => { copied = text; });
  await click(`document.querySelector('.inspector [aria-label="Copy session ID"]')`);
  await until('copy checkmark', `return !!document.querySelector('.inspector [aria-label="Copied"] svg')`);
  if (copied !== agents) throw new Error('wrong copied session ID');
  pick('Copy Working Directory');
  await click(`document.querySelector('.toolbar .title-btn')`);
  await until('copy notice', `return document.querySelector('.copy-notice')?.textContent === 'Copied' &&
    !!document.querySelector('.inspector [aria-label="Copy session ID"]')`);
  if (copied !== await js('return B.inspector.inspected.value.cwd')) throw new Error('wrong copied directory');
  await until('copy notice dismissed', `return !document.querySelector('.copy-notice')`, 3000);
  // The sandbox transcript was created by a different process. Reading it
  // must preserve its source and keep the actual state idle.
  await until('Claude import source', `return ${rowValue('Source')} === 'another app' && B.inspector.inspected.value?.state === 'idle'`);
  await js(`B.sidebar.organizer.set('hideRunningElsewhere', true); return true`);
  await until('import hidden without closing it', `return B.list.indexOf(B.selection.value) < 0 && B.session()?.id === ${S(agents)}`);
  await js(`B.sidebar.organizer.set('hideRunningElsewhere', false); return true`);
  await until('import restored', `return B.list.indexOf(B.selection.value) >= 0`);
  log('idle Claude import is marked as another app, hidden and restored without takeover');

  // Fold choices are independent of whether the whole inspector is mounted.
  await click(head('Session'));
  await click(head('Usage'));
  const customized = `return ${expanded('Session')} === 'false' && ${expanded('Usage')} === 'true'`;
  await until('customized inspector cards', customized);

  // 2. Toggled with the sessionInfo action (the setting, persisted in appearance.json), on again.
  await js(`B.runAction('sessionInfo'); return true`);
  await until('inspector hidden', `return !document.querySelector('.app > .inspector')`);
  const appearanceFile = path.join(process.env.E2E_CLIENT_DIR, 'appearance.json');
  for (let i = 0; i < 40 && JSON.parse(fs.readFileSync(appearanceFile, 'utf8')).inspector !== false; i++) await sleep(50);
  if (JSON.parse(fs.readFileSync(appearanceFile, 'utf8')).inspector !== false) throw new Error('inspector setting not saved');
  await js(`B.runAction('sessionInfo'); return true`);
  await until('inspector shown again', `return !!document.querySelector('.app > .inspector')`);
  if (!await js(customized)) throw new Error('inspector forgot card choices after hiding');
  await click(head('Session'));
  log('sessionInfo hides and shows the column without resetting open or folded cards');

  // 3. The divider drags the width (240–440), kept in localStorage and across hiding.
  const w0 = await js(`return document.querySelector('.app > .inspector').getBoundingClientRect().width`);
  const d = await js(`const b = document.querySelector('.inspector-divider').getBoundingClientRect(); const x = Math.floor(b.left + b.width / 2), y = Math.round(b.top + b.height / 2); return { x, y, hit: document.elementFromPoint(x, y)?.className }`);
  if (!String(d.hit).includes('inspector-divider')) throw new Error('divider not under the pointer: ' + d.hit);
  wc.sendInputEvent({ type: 'mouseMove', x: d.x, y: d.y });
  wc.sendInputEvent({ type: 'mouseDown', x: d.x, y: d.y, button: 'left', clickCount: 1 });
  for (let i = 1; i <= 6; i++) {
    await sleep(20);
    wc.sendInputEvent({ type: 'mouseMove', x: d.x - i * 10, y: d.y, modifiers: ['leftButtonDown'] });
  }
  await sleep(20);
  wc.sendInputEvent({ type: 'mouseUp', x: d.x - 60, y: d.y, button: 'left', clickCount: 1 });
  const saved = await until('width saved', `return Number(localStorage.getItem('inspectorWidth'))`);
  const w1 = await js(`return document.querySelector('.app > .inspector').getBoundingClientRect().width`);
  if (Math.abs(w1 - (w0 + 60)) > 3 || Math.abs(saved - w1) > 1) throw new Error(`width ${w0} -> ${w1}, saved ${saved}`);
  await js(`B.runAction('sessionInfo'); return true`);
  await until('hidden', `return !document.querySelector('.app > .inspector')`);
  await js(`B.runAction('sessionInfo'); return true`);
  const w2 = await until('shown', `return document.querySelector('.app > .inspector')?.getBoundingClientRect().width`);
  if (Math.abs(w2 - w1) > 1) throw new Error('width not kept: ' + w2);
  log(`divider: ${Math.round(w0)} -> ${Math.round(w1)} px, saved and kept`);

  // Switch with shared GitHub lookups still in flight. The returning session
  // also has a positive subagent count before its roster becomes available.
  await js(`const net = window.__binaryNet, invoke = net.invoke.bind(net);
    const p = window.__panels = { attempts: 0, issues: 0, count: 241, restore: () => net.invoke = invoke };
    const gate = new Promise(resolve => p.release = resolve);
    const tail = new Promise(resolve => p.finish = resolve);
    p.preview = () => [...document.querySelectorAll('.gh-num')].slice(0, 5).map(el => el.textContent).join(',');
    net.invoke = async (method, args) => {
      if (method === 'githubReferences') return { needsHistory: false, references: Array.from({ length: p.count },
        (_, i) => ({ repository: 'test/inspector', number: String(i + 1), kind: 'Issue' })) };
      if (method === 'githubIssue') {
        p.issues++;
        await gate;
        const n = Number(args[2]);
        if (n > 24) await tail;
        const open = [6, 17, 29, 100, 206, 242].includes(n);
        return { title: 'Resolved ' + n, state: open ? 'open' : 'closed', updated_at: new Date((open ? 0 : 1000) + n).toISOString() };
      }
      if (method === 'subagents' && args[1] === ${S(agents)}) {
        p.attempts++;
        if (p.attempts === 1) throw new Error('temporary network failure');
        if (p.attempts === 2 || p.empty) return [];
      }
      return invoke(method, args);
    };
    B.select({ server: ${S(server)}, session: ${S(process.env.E2E_ROWS)} });
    return true`);
  await until('first lookup batch', `return window.__panels.issues === 4`);
  await js(`B.list.server(${S(server)}).subagents.delete(${S(agents)});
    B.select({ server: ${S(server)}, session: ${S(agents)} });
    return true`);
  await until('pending rows after switch', `return window.__panels.attempts && document.querySelectorAll('.gh-row').length === 5`);
  await js(`window.__panels.release(); return true`);
  await until('resolved GitHub titles after switch', `return window.__panels.issues === 28 &&
    [...document.querySelectorAll('.gh-title')].filter(e => e.textContent.startsWith('Resolved ')).length === 5`, 5000);
  if (await js('return window.__panels.preview()') !== '#1,#2,#3,#4,#5') throw new Error('partial responses reshuffled the preview');
  await js(`document.querySelector('.gh-list').dispatchEvent(new MouseEvent('mouseenter'));
    window.__panels.finish(); return true`);
  await until('resolved while hovering', 'return window.__panels.issues === 241');
  if (await js('return window.__panels.preview()') !== '#1,#2,#3,#4,#5') throw new Error('links moved under pointer');
  await js(`document.querySelector('.gh-list').dispatchEvent(new MouseEvent('mouseleave')); return true`);
  await until('status then updated across all references', "return window.__panels.preview() === '#206,#100,#29,#17,#6'");
  await js("document.querySelector('.gh-more').click(); return true");
  await until('expanded keeps preview', `return document.querySelectorAll('.gh-row').length === 241 &&
    window.__panels.preview() === '#206,#100,#29,#17,#6'`);
  await js("document.querySelector('.gh-more').click(); return true");
  await until('collapsed to preview', "return document.querySelectorAll('.gh-row').length === 5");
  log('241 shared lookups: stable during loading and hover, same top five when expanded');
  await js(`window.__panels.count++;
    window.__panels.updates = setInterval(() => B.session().rowsVersion.value++, 80);
    return true`);
  await until('new reference during continuous updates', `return window.__panels.issues === 242 &&
    window.__panels.preview() === '#242,#206,#100,#29,#17' &&
    document.querySelector('.gh-refs')?.closest('.icard').querySelector('.icard-count')?.textContent === '242'`, 3000);
  await js(`clearInterval(window.__panels.updates); return true`);
  log('new references appear during continuous transcript updates');
  await until('subtasks recovered without toggling', `return !!document.querySelector('.inspector .itask-title')`, 8000);
  log('subtasks recovered from a failed request and an empty roster');
  await click(head('Issues'));
  await click(head('Subtasks'));
  await until('dynamic cards folded', `return ${expanded('Issues')} === 'false' && ${expanded('Subtasks')} === 'false'`);
  await js(`window.__panels.empty = true;
    window.__panels.beforeReturn = window.__panels.attempts;
    B.select({ server: ${S(server)}, session: ${S(process.env.E2E_ROWS)} }); return true`);
  await until('left the roster', `return !${titles}.includes('Subtasks')`);
  await js(`B.list.server(${S(server)}).subagents.delete(${S(agents)});
    B.select({ server: ${S(server)}, session: ${S(agents)} }); return true`);
  await until('dynamic cards remounted', `return ${titles}.includes('Subtasks') && ${titles}.includes('Issues')`);
  if (!await js(`return ${expanded('Issues')} === 'false' && ${expanded('Subtasks')} === 'false'`))
    throw new Error('async cards reopened after session switch');
  // Wait for each section to settle before targeting the next header.
  await click(head('Subtasks'));
  await until('Subtasks reopened', `return ${expanded('Subtasks')} === 'true'`);
  await click(head('Issues'));
  await until('Issues reopened', `return ${expanded('Issues')} === 'true'`);
  log('GitHub and Subtasks keep their folds when switching away and back');
  const retry = `${card('Subtasks')}?.querySelector('.k-btn')`;
  await until('roster refreshed after quick return', `return window.__panels.attempts > window.__panels.beforeReturn`, 3000);
  await until('retry after persistent empty results', `return ${retry}?.textContent === 'Refresh'`, 9000);
  await js(`window.__panels.restore(); delete window.__panels; return true`);
  await click(retry);
  await until('manual roster refresh', `return !!document.querySelector('.inspector .itask-title')`);
  log('persistent empty results offer a working Refresh button');

  // 4. A subagent of the synthetic transcript, from Subtasks: its conversation, the Subagent inspector, Refresh.
  const agentId = process.env.E2E_AGENT;
  await until('subagent in Subtasks', `return [...document.querySelectorAll('.inspector .itask-title')].some((e) => e.textContent.length > 0) && B.inspector.subagentsOf(${S(server)}, ${S(agents)})?.length === 1`);
  await click(`[...document.querySelectorAll('.inspector .itask')].find((e) => !e.querySelector('.itask-dot'))`);
  await until('subagent selected', `return B.selection.value?.agent === ${S(agentId)}`);
  const rows0 = await until('subagent rows', `const t = B.transcript(); return B.inspector.shownSubagent.value?.loaded.value && t.count > 0 && t.count`);
  const footer = await js(`return document.querySelector('.subagent-footer-text')?.textContent`);
  if (!footer?.startsWith('Read-only: subagents are driven by their parent session.')) throw new Error('footer ' + footer);
  await until('subagent inspector', `return ${titles}.join() === 'Subagent,Usage,Prompt'`);
  const msgs = await until('messages counted', `return ${rowValue('Messages')}`);
  if (await js(`return !!document.querySelector('.composer, .composer-bar')`)) throw new Error('a composer under a subagent');
  log(`subagent opened from Subtasks: ${rows0} rows, inspector Subagent / Usage (${msgs} messages) / Prompt; footer "${footer}"`);
  if (await js(`return B.runAction('togglePin')`)) throw new Error('pinning a subagent would change its parent');
  await shot('2-subagent');
  // The subagent goes on; Refresh (the refreshSubagent action) shows the new rows.
  const lines = fs.readFileSync(process.env.E2E_AGENT_FILE, 'utf8').trim().split('\n');
  const last = JSON.parse(lines[lines.length - 1]);
  fs.appendFileSync(process.env.E2E_AGENT_FILE, JSON.stringify({ ...last, parentUuid: last.uuid, uuid: require('node:crypto').randomUUID(), timestamp: new Date().toISOString(), message: { id: 'msg_more', model: 'fake-model', role: 'assistant', content: [{ type: 'text', text: 'One more finding after the refresh.' }] } }) + '\n');
  if (!(await js(`return B.runAction('refreshSubagent')`))) throw new Error('refreshSubagent not registered');
  const rows1 = await until('rows after refresh', `const t = B.transcript(); return t.count > ${rows0} && t.count`);
  await until('messages updated', `return ${rowValue('Messages')} === ${S(String(Number(msgs) + 1))}`);
  log(`refreshSubagent: ${rows0} -> ${rows1} rows`);
  // Even at the minimum inspector width the icon stays visible and only the
  // parent title is truncated. The title bar provides a way back on its own.
  const parentTitle = '父会话长标题测试 · Browser integration tests（进行中） ' + 'LongTitle'.repeat(8);
  await api('PATCH', `/sessions/${agents}`, { title: parentTitle });
  await js(`B.inspector.savedWidth.value = 240; return true`);
  await until('long parent title', `const btn = document.querySelector('.iback');
    const label = btn?.querySelector('.iback-title');
    if (!label || label.textContent !== ${S(parentTitle)} || !btn.title.includes(label.textContent)) return false;
    return label.scrollWidth > label.clientWidth && getComputedStyle(label).textOverflow === 'ellipsis' &&
      btn.scrollWidth <= btn.clientWidth && btn.offsetWidth <= btn.parentElement.clientWidth &&
      btn.querySelector('.icon-box').getBoundingClientRect().left >= btn.getBoundingClientRect().left;`);
  await shot('subagent-long-parent');
  await click(`document.querySelector('.iback')`);
  const returned = `return B.selection.value?.session === ${S(agents)} && !B.selection.value.agent && !!B.session() && !document.querySelector('.subagent-back')`;
  await until('inspector back', returned);
  const reopen = async () => {
    await js(`B.select({ server: ${S(server)}, session: ${S(agents)}, agent: ${S(agentId)} }); return true`);
    await until('subagent header', `return !!document.querySelector('.detail .toolbar .subagent-back + .heading')`);
  };
  await reopen();
  await js(`B.runAction('sessionInfo'); return true`);
  await until('inspector closed', `return !document.querySelector('.inspector')`);
  await click(`document.querySelector('.toolbar .subagent-back')`);
  await until('title bar back', returned);
  await js(`B.inspector.savedWidth.value = ${saved}; B.runAction('sessionInfo'); return true`);
  await reopen();
  log('long parent title fits the narrow inspector, both inspector and header return to the parent');
  await click(`[...document.querySelectorAll('.subagent-footer .k-btn')].find((e) => e.textContent.includes('Back to Parent Session'))`);
  await until('back to the parent', `return B.selection.value?.session === ${S(agents)} && !B.selection.value.agent && !!B.session()`);

  // 5. Task output from a transcript notification ("View output", Transcript.hooks.viewOutput).
  await until('notification row', `return !!document.querySelector('.transcript [data-act="output"]')`);
  await click(`document.querySelector('.transcript [data-act="output"]')`);
  await until('task output sheet', `return document.querySelector('.task-output .to-text')?.textContent.includes('BUILD OK')`);
  await click(`document.querySelector('.task-output [aria-label="Copy"]')`);
  await until('output copied', `return !!document.querySelector('.task-output [aria-label="Copied"] svg')`);
  if (!copied.includes('BUILD OK')) throw new Error('wrong copied output');
  const atEnd = await js(`const b = document.querySelector('.task-output .to-body'); return b.scrollHeight - b.scrollTop - b.clientHeight < 4`);
  if (!atEnd) throw new Error('output not tailed from the bottom');
  log('task output from a notification: "Command output", tailed to "BUILD OK"');
  await shot('3-output');
  key('Escape');
  await until('sheet closed', `return !document.querySelector('.task-output')`);

  // 6. Organize: pin, archive and a group, each confirmed on the server.
  const rows = process.env.E2E_ROWS;
  await js(`B.select({ server: ${S(server)}, session: ${S(rows)} }); return true`);
  await until('rows session inspector', `return B.inspector.inspected.value?.id === ${S(rows)} && ${titles}.includes('Organize')`);
  await click(head('Organize'));
  await until('organize open', `return ${expanded('Organize')} === 'true' && !!document.querySelector('.inspector .iaction')`);
  const sw = (label) => `[...document.querySelectorAll('.inspector .itoggle')].find((e) => e.textContent.includes(${S(label)})).querySelector('input')`;
  // Toggle each from whatever an earlier run left, and back; the server's layout follows.
  const layout = async () => (await api('GET', '/layout')).layout;
  const pinned0 = await js(`return ${sw('Pinned')}.checked`);
  // Pin while the editor owns focus. Plain text, IME and repeats must not toggle it.
  const cmd = process.platform === 'darwin' ? 'meta' : 'control';
  const editor = `document.querySelector('.composer textarea')`;
  await until('composer for pin test', `return !!${editor}`);
  await js(`const el = ${editor}; el.focus(); el.select(); return true`);
  key('p');
  await until('literal p in composer', `return ${editor}.value === 'p'`);
  const runs = () => js(`return B.dispatched.filter(d => d.id === 'togglePin' && d.ran).length`);
  await js(`const press = (el, opts = {}) => el.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'p', code: 'KeyP', bubbles: true, cancelable: true, ...opts
    }));
    press(document.body);
    press(document.querySelector('.sb-top input'));
    const mod = ${cmd === 'meta' ? '{ metaKey: true }' : '{ ctrlKey: true }'};
    press(${editor}, { ...mod, isComposing: true });
    press(${editor}, { ...mod, repeat: true });
    return true`);
  if (await runs()) throw new Error('pin triggered by plain P, IME or repeat');
  key('P', [cmd]);
  await serverUntil('⌘P toggled pin', async () => (await layout()).pinned.includes(rows) === !pinned0);
  key('P', [cmd]);
  await serverUntil('⌘P restored pin', async () => (await layout()).pinned.includes(rows) === pinned0);
  if (await runs() !== 2 || !await js(`return document.activeElement === ${editor} && ${editor}.value === 'p'`))
    throw new Error('pin shortcut changed draft or focus, or ran more than once');
  log('⌘P toggles only the open session with composer focus and text intact');
  await click(sw('Pinned'));
  await serverUntil('pin toggled', async () => (await layout()).pinned.includes(rows) === !pinned0);
  if (pinned0) {
    await click(sw('Pinned'));
    await serverUntil('pinned again', async () => (await layout()).pinned.includes(rows));
  }
  // Pinned now. Archiving unpins (the organizer's rule): both switches follow.
  await click(sw('Archived'));
  await serverUntil('archived and unpinned', async () => {
    const l = await layout();
    return l.archived.includes(rows) && !l.pinned.includes(rows);
  });
  await until('Pinned switch off', `return !${sw('Pinned')}.checked && ${sw('Archived')}.checked`);
  await click(sw('Archived'));
  await serverUntil('unarchived', async () => !(await layout()).archived.includes(rows));
  pick('New Group…');
  await click(`document.querySelector('.inspector .igroup-btn')`);
  await until('group prompt', `return !!document.querySelector('.k-alert input')`);
  await js(`const i = document.querySelector('.k-alert input'); const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; set.call(i, 'Inspector Group'); i.dispatchEvent(new Event('input', { bubbles: true })); return true`);
  // Return creates only once the prompt has taken the name (its Create button is enabled after the next render).
  await until('Create enabled', `const b = [...document.querySelectorAll('.k-alert button')].find((x) => x.textContent === 'Create'); return !!b && !b.disabled`);
  key('Return');
  await serverUntil('tag on the server', async () => (await api('GET', `/sessions/${rows}`))?.tag === 'Inspector Group').catch(async (err) => {
    log('menu offered:', JSON.stringify(lastMenu), 'tag:', (await api('GET', `/sessions/${rows}`))?.tag, 'alert:', await js(`return document.querySelector('.k-alert')?.outerHTML?.slice(0, 300) ?? null`));
    throw err;
  });
  await until('group shown', `return document.querySelector('.inspector .igroup-btn')?.textContent.includes('Inspector Group')`);
  pick('Remove from Group');
  await click(`document.querySelector('.inspector .igroup-btn')`);
  await until('group removed', `return document.querySelector('.inspector .igroup-btn')?.textContent.includes('None')`);
  log('Organize: pinned, archived (unpinning it) and back, in the server layout; New Group… and Remove from Group as the session tag');

  // 7. Render counts: a summary change re-renders only the rows that read the changed fields.
  await sleep(800);
  const before = await js(`return { ...B.inspector.renders }`);
  await api('PATCH', `/sessions/${rows}`, { effort: 'high' });
  await until('effort update arrived', `return B.inspector.inspected.value?.effort === 'high'`);
  await sleep(300);
  const after = await js(`return { ...B.inspector.renders }`);
  const changed = Object.keys(after).filter((k) => after[k] !== before[k]);
  const extra = changed.filter((k) => k !== 'row:Effort' && k !== 'row:Updated');
  if (!changed.includes('row:Effort') || extra.length) throw new Error('an effort change re-rendered: ' + changed.join());
  log('an effort change re-rendered only:', changed.join(', '));
  // Scrolling the transcript re-renders nothing here.
  const long = process.env.E2E_LONG;
  await js(`B.select({ server: ${S(server)}, session: ${S(long)} }); return true`);
  await until('long transcript', `const t = B.transcript(); return t && t.count > 20 && B.session()?.loaded.value`, 30000);
  await sleep(500);
  const s0 = await js(`return JSON.stringify(B.inspector.renders)`);
  for (let i = 0; i < 30; i++) {
    await js(`const t = B.transcript(); t.scroller.scrollTop = Math.max(0, t.scroller.scrollTop - 400); return true`);
    await sleep(16);
  }
  await sleep(200);
  if ((await js(`return JSON.stringify(B.inspector.renders)`)) !== s0) throw new Error('the inspector re-rendered while the transcript scrolled');
  log('scrolling the transcript: no inspector render');

  // 8. A child session: created with parentId on the server, listed in Subtasks, opened from there.
  const child = await api('POST', '/sessions', { cwd: process.env.E2E_PROJECT, prompt: 'hello from the child', parentId: rows, title: 'Inspector child' });
  if (!child?.id) throw new Error('child not created: ' + JSON.stringify(child));
  await js(`B.select({ server: ${S(server)}, session: ${S(rows)} }); return true`);
  await until('child listed', `return [...document.querySelectorAll('.inspector .itask-title')].some((e) => e.textContent === 'Inspector child')`);
  await click(`[...document.querySelectorAll('.inspector .itask')].find((e) => e.querySelector('.itask-title').textContent === 'Inspector child')`);
  await until('child selected', `return B.selection.value?.session === ${S(child.id)}`);
  log('child session listed in Subtasks and opened from there');

  // 9. A background task from the fake agent: its row, View output, Stop (spinner until the row goes).
  const chat = process.env.E2E_CHAT;
  await js(`B.select({ server: ${S(server)}, session: ${S(chat)} }); return true`);
  await until('chat open', `return B.session()?.loaded.value`);
  await js(`void B.session().send('start a background task'); return true`);
  await until('process card with the task', `return [...document.querySelectorAll('.inspector .ibg-title')].some((e) => e.textContent === 'npm run dev')`, 30000);
  const taskOrder = await js(`return [...document.querySelectorAll('.inspector .ibg-title')].map((e) => e.textContent)`);
  if (taskOrder.join() !== 'npm run dev,file watcher') throw new Error('task order ' + taskOrder.join());
  fs.mkdirSync(process.env.E2E_CHAT_TASKS, { recursive: true });
  fs.writeFileSync(path.join(process.env.E2E_CHAT_TASKS, 'bash_1.output'), 'ready on http://localhost:5173\n');
  const bg = `[...document.querySelectorAll('.inspector .ibg')].find((e) => e.textContent.includes('npm run dev'))`;
  await click(`${bg}.querySelector('[aria-label="View output"]')`);
  await until('live task output', `return document.querySelector('.task-output .to-text')?.textContent.includes('ready on')`);
  fs.appendFileSync(path.join(process.env.E2E_CHAT_TASKS, 'bash_1.output'), 'compiled in 120 ms\n');
  await until('output refetched', `return document.querySelector('.task-output .to-text')?.textContent.includes('compiled in')`, 6000);
  log('background task: row, View output, refetched while running');
  await shot('4-task');
  key('Escape');
  await until('sheet closed', `return !document.querySelector('.task-output')`);
  if (await js(`return !!${bg}.querySelector('.ibg-stop') === false`)) throw new Error('no Stop for a Claude task');
  if ((await js(`return getComputedStyle(${bg}.querySelector('.ibg-stop')).opacity`)) !== '0.35') log('note: Stop opacity is not 0.35 (the pointer is over the row)');
  await click(`${bg}.querySelector('.ibg-stop')`);
  await until('task gone after Stop', `return ![...document.querySelectorAll('.inspector .ibg-title')].some((e) => e.textContent === 'npm run dev')`, 15000);
  log('Stop: POST tasks/{task}/stop; the row went');

  // 10. Plan usage: the sandbox's own (the fake agent's /usage), then fake events, the hover panel and Refresh.
  const real = await until('usage footer from the server', `return document.querySelector('.uf-ring')?.ariaLabel`, 20000).catch(() => null);
  log('usage footer from the sandbox:', real ?? '(none read)');
  const at = new Date().toISOString();
  const reset = new Date(Date.now() + 72 * 60 * 1000).toISOString();
  await js(`B.inspector.feedUsage({ t: 'global', server: ${S(server)}, ev: { type: 'usage', usage: { available: true, at: ${S(at)}, plan: 'max', windows: [{ kind: 'five_hour', percent: 62, resetsAt: ${S(reset)} }, { kind: 'seven_day', percent: 85 }] } } }); return true`);
  await until('split usage ring', `return document.querySelector('.uf-ring .uf-week.warn') && document.querySelector('.uf-ring .uf-five:not(.warn)') !== null`);
  const originalStyle = await js(`const root = document.documentElement, style = root.dataset.style; root.dataset.style = 'primary';
    document.querySelector('.app').style.setProperty('--sidebar-w', '460px'); return style`);
  const ringPositions = `[...document.querySelectorAll('.uf-dial')].map(d => d.getBoundingClientRect().left)`;
  const firstLeft = await js(`return ${ringPositions}[0]`);
  await js(`B.inspector.feedUsage({ t: 'global', server: ${S(server)}, ev: { type: 'agentUsage', agent: 'codex', usage: { available: true, at: ${S(at)}, windows: [{ kind: 'seven_day', percent: 32 }, { kind: 'five_hour', percent: 38 }] } } });
    return true`);
  const pair = await until('compact pair at 460px', `const f = document.querySelector('.usage-footer'), x = ${ringPositions};
    return f.clientWidth === 460 && f.offsetHeight <= 44 && x.length === 2 &&
      x[0] === ${firstLeft} && x[0] < 70 && x[1] - x[0] <= 40 && x`);
  // Allow Chromium to present the resized sidebar before capturing or sending pointer input.
  const painted = () => js(`return new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done(true))))`);
  await painted();
  await shot('5-rings-wide');
  await js(`B.inspector.feedUsage({ t: 'global', server: ${S(server)}, ev: { type: 'agentUsage', agent: 'agy', usage: { available: true, at: ${S(at)}, windows: [{ kind: 'seven_day', percent: 54 }] } } });
    document.querySelector('.app').style.setProperty('--sidebar-w', '240px'); return true`);
  await until('three rings at 240px', `const f = document.querySelector('.usage-footer');
    const x = ${ringPositions};
    return f.clientWidth === 240 && f.scrollWidth === 240 && !f.textContent.trim() &&
      f.querySelectorAll('button').length === 1 && f.querySelectorAll('.uf-ring').length === 3 &&
      x[0] === ${pair[0]} && x[1] === ${pair[1]} && x[2] - x[1] === x[1] - x[0] &&
      [...f.querySelectorAll('.uf-dial')].map(d => d.querySelectorAll('g').length).join() === '2,2,1' &&
      f.querySelector('.uf-target:last-child .uf-ring circle').getAttribute('stroke-dasharray') === '360 360' &&
      f.querySelector('.uf-five circle').pathLength.baseVal === 360`);
  await painted();
  await shot('5-rings');
  const ring = await js(`const r = document.querySelector('.uf-ring').getBoundingClientRect(); return { x: Math.round(r.left + r.width/2), y: Math.round(r.top + r.height/2) }`);
  wc.sendInputEvent({ type: 'mouseMove', ...ring });
  await until('usage tooltip', `const t = document.querySelector('.uf-tip');
    return t && ['Claude Code','5 hours','62% used','resets','Week','85% used'].every(v => t.textContent.includes(v)) &&
      t.getBoundingClientRect().left >= 0 && t.getBoundingClientRect().right <= 240 && t.scrollWidth <= t.clientWidth`);
  await js(`return Promise.all(document.querySelector('.uf-tip').getAnimations().map(a => a.finished)).then(() => true)`);
  await painted();
  await shot('5-usage-hover');
  // Move through the padding one pixel at a time, then across the panel.
  const refresh = `document.querySelector('.uf-tip [aria-label="Refresh"]')`;
  const bottom = await js(`return Math.floor(document.querySelector('.uf-tip').getBoundingClientRect().bottom)`);
  for (let y = ring.y; y >= bottom - 8; y--) {
    wc.sendInputEvent({ type: 'mouseMove', x: ring.x, y });
    await sleep(10);
  }
  // A diagonal move to Refresh may pass over another ring on its way up.
  const end = await js(`const r = ${refresh}.getBoundingClientRect(); return { x: r.left + r.width/2, y: r.top + r.height/2 }`);
  for (let i = 0; i <= 24; i++) {
    wc.sendInputEvent({ type: 'mouseMove', x: Math.round(ring.x + (end.x - ring.x) * i / 24), y: Math.round(ring.y + (end.y - ring.y) * i / 24) });
    await sleep(10);
  }
  await sleep(200);
  if (!await js(`return document.querySelector('.uf-tip')?.textContent.includes('Claude Code')`)) throw new Error('diagonal movement switched rings');
  await click(refresh);
  await until('hover refresh updated the Claude reading', `return !!${refresh} && document.querySelector('.uf-tip').textContent.includes('37% used')`, 20000);
  wc.sendInputEvent({ type: 'mouseMove', x: 500, y: 100 });
  await until('usage tooltip gone', `return !document.querySelector('.uf-tip')`);
  // The sandbox window stays in the background. Chromium withholds focus events until activation.
  await js(`const btn = document.querySelectorAll('.uf-ring')[2];
    btn.focus();
    if (document.activeElement !== btn) throw new Error('ring is not focusable');
    if (!document.hasFocus()) btn.dispatchEvent(new FocusEvent('focus'));
    return true`);
  await until('usage focus', `const t = document.querySelector('.uf-tip'); return t?.textContent.includes('Antigravity') && t.textContent.includes('54%') && !t.textContent.includes('5 hours')`);
  await js(`const resetIn = minutes => new Date(Date.now() + minutes * 60_000).toISOString();
    B.inspector.feedUsage({ t: 'global', server: ${S(server)}, ev: { type: 'agentUsage', agent: 'agy',
      usage: { available: true, at: ${S(at)}, plan: 'Google AI Ultra', windows: [
        { kind: 'five_hour', percent: 0, resetsAt: resetIn(293) },
        { kind: 'seven_day', percent: 6, resetsAt: resetIn(5 * 1440 + 18 * 60 + 1) },
        { kind: '3p-5h', percent: 0 },
        { kind: '3p-weekly', percent: 100, resetsAt: resetIn(1441) },
      ] } } }); return true`);
  await until('weekly quota before five-hour quota', `const t = document.querySelector('.uf-tip');
    return t && [...t.querySelectorAll('th[scope=rowgroup]')].map(el => el.textContent).join() === 'Week,5 hours'
      && [...t.querySelectorAll('th[scope=row]')].map(el => el.textContent).join() === 'Gemini,Claude & GPT,Gemini,Claude & GPT'
      && t.querySelector('td.warn')?.textContent === '100%' && !t.textContent.includes('3p-')
      && t.querySelector('td.warn').parentElement.title.includes('resets')
      && t.scrollWidth <= t.clientWidth && t.getBoundingClientRect().right <= 240`);
  await js(`return Promise.all(document.querySelector('.uf-tip').getAnimations().map(a => a.finished)).then(() => true)`);
  await painted();
  if (shots) {
    const rect = await js(`const r = document.querySelector('.uf-tip').getBoundingClientRect();
      return { x: 0, y: Math.floor(r.top) - 8, width: 240, height: Math.ceil(r.height) + 16 }`);
    fs.writeFileSync(path.join(shots, 'inspector-5-agy.png'), (await wc.capturePage(rect)).toPNG());
  }
  await js(`document.documentElement.dataset.style = ${S(originalStyle)}; return true`);
  await js(`const button = ${refresh};
    if (!document.hasFocus()) document.activeElement.dispatchEvent(new FocusEvent('blur', { relatedTarget: button }));
    button.focus();
    if (document.activeElement !== button) throw new Error('refresh lost focus');
    button.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    document.querySelector('.app').style.setProperty('--sidebar-w', '320px'); return true`);
  await until('Escape returns to ring', `return !document.querySelector('.uf-tip') && document.activeElement.matches('.uf-ring')`);
  await click(`document.querySelector('.uf-ring')`);
  await until('ring click keeps only one agent visible', `const t = document.querySelector('.uf-tip');
    return t?.textContent.includes('Claude Code') && !t.textContent.includes('Codex') && !document.querySelector('.usage-detail')`);
  await click(`document.querySelector('.usage-footer [aria-haspopup="menu"]')`);
  if (!lastMenu?.some(m => m.label === 'Follow Selected Session')) throw new Error('missing usage server selector');
  await click(`document.querySelectorAll('.uf-ring')[1]`);
  await until('Codex hover', `return document.querySelector('.uf-tip')?.textContent.includes('Codex') && !document.querySelector('.usage-detail')`);
  await shot('5-usage');
  wc.sendInputEvent({ type: 'mouseMove', x: 500, y: 100 });
  await until('panel closes after click and mouse leave', `return !document.querySelector('.uf-tip')`);

  // No rings yet: hover the server icon to refresh the selected server.
  await js(`const usage = { available: false, at: ${S(at)}, windows: [] };
    for (const agent of ['claude', 'codex', 'agy']) {
      const ev = agent === 'claude' ? { type: 'usage', usage } : { type: 'agentUsage', agent, usage };
      B.inspector.feedUsage({ t: 'global', server: ${S(server)}, ev });
    }
    return true`);
  const empty = await until('empty usage footer', `const f = document.querySelector('.usage-footer');
    const b = f.querySelector('button').getBoundingClientRect();
    return !f.querySelector('.uf-ring') && { x: Math.round(b.left + b.width/2), y: Math.round(b.top + b.height/2) }`);
  wc.sendInputEvent({ type: 'mouseMove', ...empty });
  await until('empty usage hover', `return document.querySelector('.uf-tip')?.textContent.includes('No plan usage')`);
  await sleep(160);
  await click(refresh);
  await until('refresh restores ring', `return document.querySelector('.uf-ring')?.ariaLabel.includes('37%')`, 20000);
  log('usage: split and weekly rings, hover refresh, focus, Escape, server menu, empty state');

  // A long swarm roster and a simultaneous activity label.
  await js(`const s = B.inspector.inspected.value;
    const net = window.__binaryNet, invoke = net.invoke.bind(net);
    const workers = Array.from({ length: 359 }, (_, i) => ({
      id: 'worker-' + i, title: 'Swarm Worker (worker-' + i + ')', entries: 4, swarmState: i < 10 ? 'waiting' : 'stopped'
    }));
    net.invoke = (method, args) => method === 'subagents' && args[1] === s.id ? Promise.resolve(workers) : invoke(method, args);
    B.list.upsert(${S(server)}, { ...s, live: true, state: 'running', activity: 'Thinking...', subagentCount: 359,
      swarm: { running: 0, waiting: 10, stopped: 349, idle: 0, waitSince: 2026, boardSeq: 227, lastReadSeq: 220 } });
    B.scheduleList(); return true`);
  await until('Swarm process notice', `return document.querySelector('.iswarm')?.textContent.includes('10 waiting') &&
    document.querySelector('.inspector .ierror')?.textContent.includes('#2026')`);
  await until('10 parked workers share one status', `const group = document.querySelector('.itask-group');
    return group?.querySelector('.inote')?.textContent === 'Waiting for messages · 10' &&
      group.querySelectorAll('.itask').length === 10 && !group.querySelector('.itask-detail')`);
  await js(`document.querySelector('.iswarm').scrollIntoView(); return true`);
  await shot('6-swarm');
  const alignment = await js(`const status = document.querySelector('.ipill .status-pill');
    const activity = document.querySelector('.ipill .iactivity');
    const mid = el => { const b = el.getBoundingClientRect(); return b.top + b.height / 2; };
    return { text: status.textContent, activity: activity.textContent,
      centers: [mid(status.firstElementChild), mid(status.lastElementChild), mid(activity)] };`);
  if (alignment.text !== 'Running' || alignment.activity !== 'Thinking...' ||
      Math.max(...alignment.centers) - Math.min(...alignment.centers) > 0.5)
    throw new Error('status alignment ' + JSON.stringify(alignment));
  log('status and activity aligned', alignment.centers);
  const more = `document.querySelector('.inspector .ishow-all')`;
  const initial = await js(`const b = ${more}; b.scrollIntoView({ block: 'nearest' }); return b.getBoundingClientRect().top`);
  await click(more);
  await until('359 subagents expanded in place', `const b = ${more}; return b.ariaExpanded === 'true' &&
    Math.abs(b.getBoundingClientRect().top - ${initial}) <= 1 &&
    b.closest('.icard').querySelectorAll('.itask').length === 359`);
  await js(`document.querySelectorAll('.inspector .itask')[199].scrollIntoView({ block: 'center' });
    return new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))));`);
  await until('sticky collapse control', `const b = ${more}, box = b.getBoundingClientRect();
    const panel = b.closest('.inspector-scroll');
    return panel.scrollTop > 3000 && Math.abs(box.top - panel.getBoundingClientRect().top) <= 1 &&
      b.contains(document.elementFromPoint(box.left + 40, box.top + box.height / 2));`);
  await shot('7-collapse');
  await click(more, { scroll: false });
  await until('returned to 10 parked workers', `const b = ${more}; return b.ariaExpanded === 'false' &&
    Math.abs(b.getBoundingClientRect().top - ${initial}) <= 1 &&
    b.closest('.icard').querySelectorAll('.itask').length === 10`);
  log('359 subagents: expand in place, scroll deep, collapse and restore preview');
};
