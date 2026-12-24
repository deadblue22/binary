// Drives the app window for test/e2e/run.mjs (loaded by the main process
// through BINARY_ELECTRON_E2E). Each step waits for what a user would see.

const fs = require('node:fs');
const path = require('node:path');

exports.run = async ({ win, evaluate, openSettings }) => {
  const wc = win.webContents;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const log = (...a) => console.log('[e2e]', ...a);
  const shots = process.env.E2E_SHOTS;
  const shot = async (name) => {
    if (!shots) return;
    fs.mkdirSync(shots, { recursive: true });
    fs.writeFileSync(path.join(shots, name + '.png'), (await wc.capturePage()).toPNG());
  };
  const js = (code) => evaluate(`(() => { const B = window.__binary; ${code} })()`);
  async function until(what, code, ms = 15000) {
    const t0 = Date.now();
    for (;;) {
      const v = await js(code);
      if (v) return v;
      if (Date.now() - t0 > ms) {
        await shot('failed');
        throw new Error('timed out waiting for ' + what);
      }
      await sleep(50);
    }
  }
  async function click(selectorCode) {
    const r = await js(`const el = ${selectorCode}; if (!el) return null; el.scrollIntoView({ block: 'nearest' }); const b = el.getBoundingClientRect(); return { x: Math.round(b.left + Math.min(b.width / 2, 60)), y: Math.round(b.top + b.height / 2) };`);
    if (!r) throw new Error('nothing to click: ' + selectorCode);
    wc.sendInputEvent({ type: 'mouseMove', x: r.x, y: r.y });
    wc.sendInputEvent({ type: 'mouseDown', x: r.x, y: r.y, button: 'left', clickCount: 1 });
    wc.sendInputEvent({ type: 'mouseUp', x: r.x, y: r.y, button: 'left', clickCount: 1 });
  }
  const rowEl = (id) => `[...document.querySelectorAll('.lrow.session')].find((e) => e._row && e._row.node.s.id === ${JSON.stringify(id)})`;

  // 1. "This Mac" found from the sandbox's server.json; the list arrives.
  const settings = JSON.parse(fs.readFileSync(path.join(process.env.E2E_CLIENT_DIR, 'servers.json'), 'utf8'));
  if (settings.length !== 1 || settings[0].name !== 'This Mac' || !settings[0].local) throw new Error('local server not discovered: ' + JSON.stringify(settings));
  const mode = fs.statSync(path.join(process.env.E2E_CLIENT_DIR, 'servers.json')).mode & 0o777;
  if (mode !== 0o600) throw new Error('servers.json mode ' + mode.toString(8));
  await until('server online', `return B.servers.value[0]?.status.kind === 'online'`);
  const n = await until('sessions listed', `const s = B.list.server(B.servers.value[0].view.id); return s && s.nodes.size > 1000 && s.nodes.size`);
  const rows = await js(`return B.list.count()`);
  log(`server online, ${n} sessions, ${rows} rows in the grouped Recent list`);
  // The token never reaches the page.
  const leaked = await js(`return JSON.stringify(B.servers.value).includes(${JSON.stringify(settings[0].token)}) || document.documentElement.outerHTML.includes(${JSON.stringify(settings[0].token)})`);
  if (leaked) throw new Error('token visible in the renderer');
  await shot('1-list');

  // 2. Open the long session by clicking its row; the snapshot shows, at the end.
  const long = process.env.E2E_LONG;
  await until('long session row', `return !!${rowEl(long)}`);
  await click(rowEl(long));
  await until('long session selected', `return B.selection.value?.session === ${JSON.stringify(long)}`);
  const first = await until('transcript rows', `const t = B.transcript(); return t && t.count > 0 && B.session()?.loaded.value && t.count`);
  await sleep(500);
  const atEnd = await js(`const t = B.transcript(); return Math.abs(t.top - t.maxTop()) < 2`);
  if (!atEnd) throw new Error('transcript did not open at the end');
  log(`opened the long session: ${first} rows, at the end`);
  await shot('2-long');

  // 3. Page history: scroll to the top a few times; older pages arrive above.
  let before = await js(`return B.transcript().count`);
  for (let i = 0; i < 4; i++) {
    await js(`const t = B.transcript(); t.scroller.scrollTop = 0;`);
    await until('an older page', `return B.transcript().count > ${before}`, 10000);
    const now = await js(`return B.transcript().count`);
    log(`page ${i + 1}: ${before} -> ${now} rows`);
    before = now;
    await sleep(200);
  }
  // Paging kept the rows in view where they were (anchor): the view is not at the top any more.
  const top = await js(`return B.transcript().top`);
  if (!(top > 0)) throw new Error('view not anchored after paging');
  // Hover a real rail stop, bookmark it, then navigate by message identity.
  const mark = await until('turn rail after paging', `const ticks = document.querySelectorAll('.turn-tick');
    if (!ticks.length || ticks.length > 64 || ticks[0].getBoundingClientRect().height < 10) return false;
    const el = ticks[Math.floor(ticks.length / 2)]; if (!el) return false;
    const b = el.getBoundingClientRect(); return { id: el.dataset.turn, x: Math.round(b.left+12), y: Math.round(b.top+b.height/2) }`);
  wc.sendInputEvent({ type: 'mouseMove', x: mark.x, y: mark.y });
  await until('turn preview', `return document.querySelector('.turn-card strong')?.textContent === document.querySelector('.turn-tick.peek')?.getAttribute('aria-label') && !!document.querySelector('.turn-pin')`);
  await sleep(200);
  await shot('2b-turn');
  await click(`document.querySelector('.turn-pin')`);
  await until('bookmarked turn', `return document.querySelector('.turn-tick.saved')?.dataset.turn === ${JSON.stringify(mark.id)}`);
  await click(`document.querySelector('.turn-jump')`);
  await until('jump to user prompt', `const t=B.transcript(), r=t.rowById(${JSON.stringify(mark.id)});
    return !!r?.el && r.el.classList.contains('flash') && !t.follow && Math.abs(t.rowTop(t.indexOf(r))-t.top) < 30`);
  wc.sendInputEvent({type:'mouseMove', x: 45, y: 120});
  await until('turn preview dismissed', `return !document.querySelector('.turn-card')`);
  log('turn rail: hover, bookmark and jump to a paged user message');
  // Open a tool card by clicking its line.
  // Depending on how many pages were prefetched, the anchor may be in a
  // long text block. Bring a mounted tool into view before the real click.
  const visibleTool = `[...document.querySelectorAll('.transcript .row.tool')].find((e) => { const b = e.getBoundingClientRect(); return b.top > 120 && b.bottom < innerHeight - 200; })`;
  await js(`if (!${visibleTool}) document.querySelector('.transcript .row.tool')?.scrollIntoView({ block: 'center' }); return true`);
  await until('tool card in view', `return !!${visibleTool}`);
  await click(`${visibleTool}?.firstChild`);
  await until('a tool card opens', `return !!document.querySelector('.transcript .row.tool.open .cbody')`);
  log('tool card opens on click');
  await shot('3-paged');

  // 3b. Find with older pages: ⌘F, a word from the oldest message; every page loads, matches newest first.
  const fixture = JSON.parse(fs.readFileSync(path.join(__dirname, '../../../bench/fixtures/out/mixed-5k.json'), 'utf8'));
  const oldest = fixture.rows.find((r) => r.kind === 'user').text.trim().split('\n')[0].slice(0, 24);
  wc.sendInputEvent({ type: 'keyDown', keyCode: 'F', modifiers: ['meta'] });
  wc.sendInputEvent({ type: 'keyUp', keyCode: 'F', modifiers: ['meta'] });
  await until('find bar', `return B.pane().find.isOpen && document.activeElement === document.querySelector('.find-bar input')`);
  // Frames 40 ms late, as on a busy machine: the last page's rows are still queued for the next frame
  // when find reports the match, and the jump must wait for them (it used to give up, leaving the match unseen).
  await js(`window.__raf = window.requestAnimationFrame.bind(window); window.requestAnimationFrame = (f) => window.__raf((t) => setTimeout(() => f(t), 40)); return 1`);
  await js(`B.pane().find.setQuery(${JSON.stringify(oldest)}); return 1`);
  await until('every older page loaded', `const f = B.pane().find; return !B.transcript().hasMore && !f.finding && f.matches.length > 0`, 60000);
  const fnd = await js(`const f = B.pane().find; return { n: f.matches.length, sel: f.selected, first: f.matches[0], count: document.querySelector('.find-bar .count').textContent, note: !!document.querySelector('.find-bar .note') }`);
  if (fnd.sel !== fnd.first || fnd.count !== `1 / ${fnd.n}` || fnd.note) throw new Error('find state ' + JSON.stringify(fnd));
  await until('selected match revealed and marked', `const r = B.transcript().rowById(B.pane().find.selected); if (!r || !r.el) return false; const b = r.el.getBoundingClientRect(), v = B.transcript().scroller.getBoundingClientRect(); return r.el.classList.contains('marked') && b.bottom > v.top && b.top < v.bottom && !!r.el.querySelector('mark.hl.sel')`, 10000);
  await js(`window.requestAnimationFrame = window.__raf; return 1`);
  if (fnd.n > 1) {
    wc.sendInputEvent({ type: 'keyDown', keyCode: 'G', modifiers: ['meta'] });
    wc.sendInputEvent({ type: 'keyUp', keyCode: 'G', modifiers: ['meta'] });
    await until('next match', `return document.querySelector('.find-bar .count').textContent === '2 / ${fnd.n}'`);
  }
  log(`find "${oldest}": loaded every page (${await js('return B.transcript().count')} rows), ${fnd.n} matches, the newest selected and shown`);
  await shot('3b-find');
  await js(`document.querySelector('.find-bar input').focus(); return 1`);
  wc.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
  wc.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
  await until('find closed, marks cleared', `return !B.pane().find.isOpen && !document.querySelector('.transcript mark.hl, .transcript .row.marked')`);

  // 3c. Jump to a message that is not loaded: reopen the session (tail only), jump to an early row.
  const early = await js(`const t = B.transcript(); for (let i = 20; i < t.total; i++) { const r = t.row(i); if (r.meta.k === 0) return r.meta.id; } return null`);
  await click(`[...document.querySelectorAll('.lrow.session')].find((e) => e._row && e._row.node.s.id === ${JSON.stringify(process.env.E2E_CHAT)})`);
  await until('chat open', `return B.selection.value?.session === ${JSON.stringify(process.env.E2E_CHAT)} && B.session()?.loaded.value`);
  if (await js(`return !!document.querySelector('.turn-edge.bookmarks')`)) throw new Error('bookmarks leaked to a different session');
  await click(rowEl(long));
  await until('long session reopened', `return B.selection.value?.session === ${JSON.stringify(long)} && B.session()?.loaded.value && B.transcript().count > 0 && !B.transcript().rowById(${JSON.stringify(early)})`);
  await js(`B.sidebar.jump.value = { ref: B.selection.value, uuid: ${JSON.stringify(early)}, serial: 1000 }; return 1`);
  await until('jumped: row centered and flashing', `const t = B.transcript(); const r = t.rowById(${JSON.stringify(early)}); if (!r || !r.el) return false; const b = r.el.getBoundingClientRect(), v = t.scroller.getBoundingClientRect(); const mid = (b.top + Math.min(b.bottom, b.top + v.height)) / 2; return r.el.classList.contains('flash') && Math.abs(mid - (v.top + v.height / 2)) < v.height / 2 && !t.follow`, 30000);
  log('jumped to an early message: older pages loaded, the row centered and flashed');
  await shot('3c-jump');
  await sleep(200);
  await click(`document.querySelector('.turn-edge.bookmarks')`);
  await until('bookmarked prompt restored', `return !!B.transcript().rowById(${JSON.stringify(mark.id)})?.el?.classList.contains('flash')`);
  await sleep(200);

  // 4. The short chat: send a message to the fake agent, watch the reply stream in.
  const chat = process.env.E2E_CHAT;
  await click(rowEl(chat));
  await until('chat open', `return B.selection.value?.session === ${JSON.stringify(chat)} && B.session()?.loaded.value && B.transcript().count >= 2`);
  await js(`window.__e2eStream = []; const t = B.transcript(); const orig = t.stream.bind(t); t.stream = (k, text, ...r) => { window.__e2eStream.push(text); return orig(k, text, ...r); }; return true`);
  await js(`const ta = document.querySelector('.composer textarea'); const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set; set.call(ta, 'hello from the e2e test'); ta.dispatchEvent(new Event('input', { bubbles: true })); return true`);
  await sleep(100);
  await click(`document.querySelector('.composer .round.send')`);
  await until('the reply row', `return [...document.querySelectorAll('.transcript .row.md')].some((e) => e.textContent.includes('echo: hello from the e2e test'))`, 20000);
  const streamed = await js(`return window.__e2eStream`);
  if (!streamed.length) throw new Error('no streaming partial was shown');
  const userRow = await js(`return [...document.querySelectorAll('.transcript .row.user')].some((e) => e.textContent.includes('hello from the e2e test'))`);
  if (!userRow) throw new Error('sent message not in the transcript');
  await until('stream row gone', `return !B.transcript().streaming`, 5000);
  log(`sent a message; partials streamed (${streamed.length}: ${JSON.stringify(streamed.slice(-2))}); final reply row shown`);
  await shot('4-sent');

  // 5. A permission request (the fake agent asks for Write when the prompt says "permission").
  await js(`const ta = document.querySelector('.composer textarea'); const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set; set.call(ta, 'please ask permission'); ta.dispatchEvent(new Event('input', { bubbles: true })); return true`);
  await click(`document.querySelector('.composer textarea')`);
  await sleep(100);
  wc.sendInputEvent({ type: 'keyDown', keyCode: 'Return' });
  wc.sendInputEvent({ type: 'char', keyCode: '\r' });
  wc.sendInputEvent({ type: 'keyUp', keyCode: 'Return' });
  await until('permission card', `return !!document.querySelector('.perm-card')`, 20000);
  await shot('5-permission');
  const sidebarPending = await until('pending badge in the sidebar', `return !!${rowEl(chat)}?.querySelector('.ind.badge')`, 5000);
  log('permission card shown (Write), sidebar shows the pending badge:', sidebarPending);
  await click(`[...document.querySelectorAll('.perm-card button')].find((b) => b.textContent === 'Allow')`);
  await until('card gone', `return !document.querySelector('.perm-card')`);
  await until('tool result attached', `const t = B.transcript(); for (let i = 0; i < t.total; i++) { const r = t.row(i); if (r.meta.k === 3 && r.meta.name === 'Write' && r.meta.status === 0) return true; } return false`, 20000);
  await until('reply after permission', `return [...document.querySelectorAll('.transcript .row.md')].some((e) => e.textContent.includes('echo: please ask permission'))`, 20000);
  log('allowed: the Write row got its result, the turn finished');
  await shot('6-allowed');

  // 6. Interrupt a slow turn with the stop button.
  await js(`const ta = document.querySelector('.composer textarea'); const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set; set.call(ta, 'be slow'); ta.dispatchEvent(new Event('input', { bubbles: true })); return true`);
  await sleep(100);
  await click(`document.querySelector('.composer .round.send')`);
  // The interrupt must reach the agent after the turn started: one sent earlier can overtake the
  // message in the agent's input and be forgotten when the turn begins (the step used to be flaky).
  await until('the slow turn started', `return [...document.querySelectorAll('.transcript .row.user:not(.outgoing)')].some((e) => e.textContent.includes('be slow'))`, 15000);
  await until('stop button', `return !!document.querySelector('.composer .round.stop')`, 10000);
  await until('status on the agent icon', `const row = ${rowEl(chat)};
    return row?.querySelector('.agent')?.style.color === 'var(--running)' && !row.querySelector('.slot')`);
  await js(`B.sidebar.organizer.set('showAgentIcons', false); return true`);
  await until('status dot without icons', `const row = ${rowEl(chat)};
    return row && !row.querySelector('.agent') && !!row.querySelector('.slot')`);
  await js(`B.sidebar.organizer.set('showAgentIcons', true); return true`);
  await click(`document.querySelector('.composer .round.stop')`);
  await until('interrupted', `return [...document.querySelectorAll('.transcript .row')].some((e) => /interrupted/i.test(e.textContent))`, 15000);
  log('interrupted a running turn');

  // Simulate a slow history sync arriving between send acknowledgement and live echo.
  await js(`B.session().showOutgoing({ text: 'sent during refresh', sent: true }); return true`);
  await until('sent row visible', `return !!document.querySelector('.row.user.outgoing')`);
  const userEntry = (uuid, text) => JSON.stringify(JSON.stringify([{ seq: 1, uuid, kind: 'user', blocks: [{ type: 'text', text }] }]));
  await js(`const c = B.session(); c.handle({ type: 'snapshot', gen: 'refresh-test', hasMore: false,
    session: c.summary.value, permissions: [], partial: null, entriesJson: ${userEntry('old', 'older prompt')} }); return true`);
  await until('history refreshed', `return document.querySelector('.row.user:not(.outgoing) .utext')?.textContent === 'older prompt'`);
  if (!await js(`return document.querySelector('.row.user.outgoing .utext')?.textContent === 'sent during refresh'`))
    throw new Error('refresh dropped the sent row before its echo');
  await js(`B.session().handle({ type: 'entries', gen: 'refresh-test', entriesJson: ${userEntry('new', 'sent during refresh')} }); return true`);
  await until('one copy after refresh', `return !document.querySelector('.row.user.outgoing') &&
    [...document.querySelectorAll('.row.user .utext')].filter(e => e.textContent === 'sent during refresh').length === 1`);

  // 6b. Every row kind: user images and the viewer, a long message, cards, notifications, find in one session.
  const rowsId = process.env.E2E_ROWS;
  await click(rowEl(rowsId));
  await until('rows session open', `return B.selection.value?.session === ${JSON.stringify(rowsId)} && B.session()?.loaded.value && B.transcript().count >= 10`);
  await sleep(300);
  // Kinds drawn: task notification, pills (local command on the left), summary capsule, TodoWrite card, result marks.
  const kinds = await js(`return { note: !!document.querySelector('.row.note'), pillLeft: !!document.querySelector('.row.pill-row.left'), pill: document.querySelectorAll('.row.pill-row').length, summary: !!document.querySelector('.row.summary .capsule'), todo: !!document.querySelector('.row.tool.card .todos'), err: !!document.querySelector('.row.tool .st.err'), ok: !!document.querySelector('.row.tool .st.ok') }`);
  if (!kinds.note || !kinds.pillLeft || kinds.pill < 2 || !kinds.summary || !kinds.todo || !kinds.err || !kinds.ok) throw new Error('row kinds ' + JSON.stringify(kinds));
  // A task notification opens its body; the summary capsule opens its card.
  await click(`document.querySelector('.row.note .nhit')`);
  await until('notification body', `return /All checks passed/.test(document.querySelector('.row.note.open .nbody')?.textContent ?? '')`);
  await click(`document.querySelector('.row.summary .capsule')`);
  await until('summary card', `return !!document.querySelector('.row.summary.open .scard')`);
  // Links go through the hook (never navigate the page).
  await js(`B.transcript().hooks.link = (href) => { window.__link = href; }; return 1`);
  await click(`document.querySelector('.row.md a[href]')`);
  await until('link hook', `return window.__link === 'https://example.com/docs'`);
  // The long message: cut with "Show all"; opening keeps the rows above in place.
  const longSel = `[...document.querySelectorAll('.row.user')].find((e) => e.querySelector('[data-act=more]'))`;
  const cut = await js(`const e = ${longSel}; return { text: e.querySelector('.utext').textContent, btn: e.querySelector('[data-act=more]').textContent }`);
  if (cut.text.includes('THE END') || !cut.text.endsWith('…') || cut.btn !== 'Show all') throw new Error('long message not cut: ' + JSON.stringify(cut.btn));
  await js(`const e = ${longSel}; e.scrollIntoView({ block: 'end' }); return 1`);
  await sleep(200);
  const aboveBefore = await js(`const e = ${longSel}; const t = B.transcript(); const above = t.row(t.indexOf(e._row) - 1); return above.el.getBoundingClientRect().top`);
  await click(`${longSel}.querySelector('[data-act=more]')`);
  await until('whole message', `const e = [...document.querySelectorAll('.row.user')].find((x) => x.querySelector('[data-act=more]')); return e && e.querySelector('.utext').textContent.includes('THE END') && e.querySelector('[data-act=more]').textContent === 'Collapse'`);
  const aboveAfter = await js(`const e = ${longSel}; const t = B.transcript(); const above = t.row(t.indexOf(e._row) - 1); return above.el.getBoundingClientRect().top`);
  if (Math.abs(aboveAfter - aboveBefore) > 1) throw new Error(`row above moved by ${aboveAfter - aboveBefore}`);
  // Open and close a tool card in place: laid out at its height in the frame it opens.
  await click(`document.querySelector('.row.tool:not(.card) .hdr')`);
  await until('card open at its height', `const e = document.querySelector('.row.tool.open'); if (!e) return false; const t = B.transcript(); return Math.abs(e.getBoundingClientRect().height - e._row.h) < 0.5 && !!e.querySelector('.dresult')`);
  await click(`document.querySelector('.row.tool.open .hdr')`);
  await until('card closed', `return !document.querySelector('.row.tool.open')`);
  // Check the rendered mask too: the composer's dropdown used to override the right arrow.
  const thinkingArrow = (open) => until(open ? 'thinking arrow down' : 'thinking arrow right', `
    const el = document.querySelector('.row.thinking .hdr .i-chevron-right');
    if (!el) return false;
    const style = getComputedStyle(el);
    if (style.maskImage !== style.getPropertyValue('--icon').trim()) return false;
    return style.transform === '${open ? 'matrix(0, 1, -1, 0, 0, 0)' : 'none'}';
  `, 2000);
  const todo = `document.querySelector('.row.tool.card .hdr')`;
  await click(todo);
  await until('todo details open', `return !!document.querySelector('.row.tool.card.open .cbody')`);
  await click(todo);
  await until('todo list still visible', `return !!document.querySelector('.row.tool.card .todo-only')`);
  await thinkingArrow(false);
  await click(`document.querySelector('.row.thinking .hdr')`);
  await until('thinking open', `return /Considering/.test(document.querySelector('.row.thinking.open .think-text')?.textContent ?? '')`);
  await thinkingArrow(true);
  await shot('6b-rows');
  // The image viewer: thumbnail, viewer with the size, Done.
  await js(`document.querySelector('.thumb').scrollIntoView({ block: 'center' }); return 1`);
  await until('thumbnail loaded', `return !!document.querySelector('.thumb.loaded img')`);
  await click(`document.querySelector('.thumb.loaded')`);
  await until('image viewer', `return document.querySelector('.image-viewer .iv-size')?.textContent === '48 × 32'`);
  await shot('6c-viewer');
  wc.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
  wc.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
  await until('viewer closed', `return !document.querySelector('.image-viewer')`);
  // Find within the session: two matches, newest first, highlighted.
  await js(`B.pane().find.open(); B.pane().find.setQuery('needle'); return 1`);
  await until('needle matches', `const f = B.pane().find; return f.matches.length === 2 && !f.finding && document.querySelector('.find-bar .count').textContent === '1 / 2'`);
  const matchKinds = await js(`const f = B.pane().find; return f.matches.map((id) => B.transcript().rowById(id).meta.k)`);
  if (matchKinds[0] !== 1 || matchKinds[1] !== 0) throw new Error('match order ' + matchKinds);
  await until('highlights', `return document.querySelectorAll('.transcript mark.hl.sel').length === 2 && document.querySelectorAll('.transcript mark.hl:not(.sel)').length === 1`);
  await js(`B.pane().find.close(); return 1`);
  log('rows: notification, pills, summary, TodoWrite, links, long message, card and thinking open in place, image viewer, find in one session');

  // 7. Search narrows the list.
  await js(`const i = document.querySelector('.sb-top input'); i.value = 'Say hello'; i.dispatchEvent(new Event('input', { bubbles: true })); return true`);
  const found = await until('search results', `const r = B.list.rows(0, B.list.count()).filter((x) => x.t === 'session'); return r.length >= 1 && r.length`);
  log(`search "Say hello": ${found} row(s)`);
  await shot('7-search');

  // 8. Text size: the actions registry runs the appearance actions; the theme follows; the ends disable them.
  const clientDir = process.env.E2E_CLIENT_DIR;
  const readJson = (f) => { try { return JSON.parse(fs.readFileSync(path.join(clientDir, f), 'utf8')); } catch { return undefined; } };
  const baseOf = (w) => w.webContents.executeJavaScript(`getComputedStyle(document.documentElement).getPropertyValue('--base').trim()`);
  await js(`B.runAction('biggerText'); return true`);
  await until('large text', `return document.documentElement.dataset.size === 'large'`);
  if ((await baseOf(win)) !== '16px') throw new Error('--base not 16px at Large');
  await js(`B.runAction('biggerText'); return true`);
  await until('extra large text', `return document.documentElement.dataset.size === 'xlarge'`);
  if (await js(`return B.runAction('biggerText')`)) throw new Error('Bigger Text ran at the largest size');
  await shot('8-xlarge');
  await js(`B.runAction('defaultTextSize'); return true`);
  await until('default text', `return document.documentElement.dataset.size === 'medium'`);
  await until('appearance.json saved', `return true`);
  for (let i = 0; i < 40 && readJson('appearance.json')?.fontSize !== 'medium'; i++) await sleep(50);
  const ap = readJson('appearance.json');
  if (JSON.stringify(Object.keys(ap)) !== JSON.stringify(['fontSize', 'inspector', 'language', 'mode', 'performanceHUD', 'style', 'wheelGlide'])) throw new Error('appearance.json keys ' + JSON.stringify(ap));
  log('text size: Bigger Text to Extra Large (then disabled), Default Text Size back to Medium; appearance.json', JSON.stringify(ap));

  // 9. The Settings window: a window of its own on the same page, with its own port to the network process.
  const sw = openSettings('appearance');
  await new Promise((r) => sw.webContents.once('did-finish-load', r));
  for (let i = 0; i < 100 && !sw.isVisible(); i++) await sleep(50);
  await sleep(300);
  const S = (code) => sw.webContents.executeJavaScript(`(() => { const B = window.__binary; ${code} })()`);
  async function suntil(what, code, ms = 15000) {
    const t0 = Date.now();
    for (;;) {
      const v = await S(code);
      if (v) return v;
      if (Date.now() - t0 > ms) throw new Error('timed out waiting for ' + what);
      await sleep(50);
    }
  }
  async function sclick(selectorCode) {
    const r = await S(`const el = ${selectorCode}; if (!el) return null; el.scrollIntoView({ block: 'nearest' }); const b = el.getBoundingClientRect(); return { x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2) };`);
    if (!r) throw new Error('nothing to click in Settings: ' + selectorCode);
    sw.webContents.sendInputEvent({ type: 'mouseMove', x: r.x, y: r.y });
    sw.webContents.sendInputEvent({ type: 'mouseDown', x: r.x, y: r.y, button: 'left', clickCount: 1 });
    sw.webContents.sendInputEvent({ type: 'mouseUp', x: r.x, y: r.y, button: 'left', clickCount: 1 });
  }
  const sshot = async (name) => {
    if (!shots) return;
    fs.writeFileSync(path.join(shots, name + '.png'), (await sw.webContents.capturePage()).toPNG());
  };
  const [sw0, sh0] = sw.getContentSize();
  if (sw0 !== 700 || sh0 !== 600 || sw.isResizable()) throw new Error(`Settings window ${sw0}x${sh0}, resizable ${sw.isResizable()}`);
  await suntil('appearance tab', `return document.querySelectorAll('.ap-card').length === 2 && document.querySelectorAll('.k-segmented').length === 3`);
  await sshot('9-settings-appearance');
  const segment = (label) => `[...document.querySelectorAll('.k-segment')].find((b) => b.textContent === ${JSON.stringify(label)})`;
  // Style and mode from Settings reach the main window.
  await sclick(`document.querySelectorAll('.ap-card')[1]`);
  await until('Primary in the main window', `return document.documentElement.dataset.style === 'primary'`);
  await sclick(segment('Dark'));
  for (let i = 0; i < 100 && require('electron').nativeTheme.themeSource !== 'dark'; i++) await sleep(50);
  await until('dark mode in the main window', `return matchMedia('(prefers-color-scheme: dark)').matches`);
  const source = require('electron').nativeTheme.themeSource;
  if (source !== 'dark') throw new Error('nativeTheme.themeSource ' + source);
  const bg = await js(`return getComputedStyle(document.body).backgroundColor`);
  log(`Settings: Primary + Dark applied in the main window (themeSource ${source}, body ${bg})`);
  await sleep(300);
  await shot('10-primary-dark');
  await sshot('10-settings-primary-dark');
  await sclick(segment('Light'));
  await until('light mode', `return !matchMedia('(prefers-color-scheme: dark)').matches`);
  await sleep(300);
  await shot('11-primary-light');
  await sshot('11-settings-primary-light');
  await sclick(segment('System'));
  await sclick(`document.querySelectorAll('.ap-card')[0]`);
  await until('Binary again', `return document.documentElement.dataset.style === 'binary'`);
  // The mouse wheel glide switch, after the text size: off in every window and in appearance.json, then on again.
  const glideSwitch = `document.querySelector('.ap-glide .k-switch input')`;
  await suntil('glide switch on, after the text size', `const g = document.querySelector('.ap-glide'); return g && g.previousElementSibling?.querySelector('.ap-size') && g.textContent.includes('Glide mouse wheel scrolling') && g.textContent.includes('Trackpads are not affected.') && ${glideSwitch}.checked`);
  await sclick(glideSwitch);
  await until('glide off in the main window', `return !document.querySelector('.transcript .column').classList.contains('glides')`);
  for (let i = 0; i < 40 && readJson('appearance.json')?.wheelGlide !== false; i++) await sleep(50);
  if (readJson('appearance.json')?.wheelGlide !== false) throw new Error('wheelGlide not saved');
  await sclick(glideSwitch);
  await until('glide on again', `return document.querySelector('.transcript .column').classList.contains('glides')`);
  log('Settings: the mouse wheel glide switched off and on (both windows, appearance.json)');

  // 10. Language: the whole UI switches; streams reconnect (the server words its text in the new language).
  await sclick(segment('中文'));
  await until('Chinese in the main window', `return document.documentElement.lang === 'zh-Hans' && document.querySelector('.sb-top input')?.placeholder === '搜索标题、目录、内容、分组'`);
  await suntil('Chinese in Settings', `return [...document.querySelectorAll('.settings-tab')].some((t) => t.textContent.includes('外观'))`);
  await until('server back online after the switch', `return B.servers.value[0]?.status.kind === 'online'`);
  await until('list again', `const s = B.list.server(B.servers.value[0].view.id); return s && s.nodes.size > 1000`);
  await sleep(300);
  await shot('12-chinese');
  await sshot('12-settings-chinese');
  await sclick(segment('English'));
  await until('English again', `return document.querySelector('.sb-top input')?.placeholder === 'Search titles, folders, content, groups'`);
  if (readJson('appearance.json')?.language !== 'en') throw new Error('language not saved');
  log('language: switched to Chinese and back; the window rebuilt, the server reconnected');

  const tab = (name) => `[...document.querySelectorAll('.settings-tab')].find(t => t.textContent === '${name}')`;
  await sclick(tab('Sidebar'));
  const elsewhere = `document.querySelector('.sidebar-settings input[aria-label="Hide Sessions from Other Apps"]')`;
  await suntil('sidebar preferences', `return document.querySelectorAll('.sidebar-settings input').length === 7 && !!${elsewhere}`);
  await S(`${elsewhere}.click(); return true`);
  await until('settings hide sessions running in other apps', `return B.sidebar.organizer.hideRunningElsewhere && !B.sidebar.organizer.hideExternalHistory`);
  await S(`${elsewhere}.click(); return true`);
  await until('settings restore sessions running in other apps', `return !B.sidebar.organizer.hideRunningElsewhere`);
  const icons = `document.querySelector('.sidebar-settings input[aria-label="Show Agent Icons"]')`;
  await S(`${icons}.click(); return true`);
  await until('settings hide agent icons', `return !B.sidebar.organizer.showAgentIcons && !document.querySelector('.lrow.session .agent')`);
  await S(`${icons}.click(); return true`);
  await until('settings restore agent icons', `return B.sidebar.organizer.showAgentIcons && !!document.querySelector('.lrow.session .agent')`);
  await sshot('12-sidebar-settings');
  // 11. Servers tab: the list, the editor, Test Connection, Save.
  await sclick(tab('Servers'));
  await suntil('servers tab', `return document.querySelectorAll('.sv-row').length === 1 && !!document.querySelector('.sv-row .sdot.online')`);
  await sshot('13-settings-servers-empty');
  await sclick(`document.querySelector('.sv-row .sv-name')`);
  await suntil('editor', `return !!document.querySelector('.sv-editor')`);
  const typeInto = (label, text) => S(`const i = document.querySelector('.sv-editor input[aria-label=${JSON.stringify(label)}]'); const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; set.call(i, ${JSON.stringify(text)}); i.dispatchEvent(new Event('input', { bubbles: true })); return true`);
  await sclick(`[...document.querySelectorAll('.sv-editor button')].find((b) => b.textContent === 'Test Connection')`);
  const result = await suntil('test result', `return document.querySelector('.sv-result.ok')?.textContent`);
  if (!/ · .*\/.* · claude /.test(result)) throw new Error('test result ' + result);
  await typeInto('Name', 'Sandbox');
  await sclick(`[...document.querySelectorAll('.sv-editor button')].find((b) => b.textContent === 'Save')`);
  for (let i = 0; i < 40 && JSON.parse(fs.readFileSync(path.join(clientDir, 'servers.json'), 'utf8'))[0].name !== 'Sandbox'; i++) await sleep(50);
  const saved = JSON.parse(fs.readFileSync(path.join(clientDir, 'servers.json'), 'utf8'));
  if (saved[0].name !== 'Sandbox' || saved[0].token !== settings[0].token) throw new Error('save: ' + JSON.stringify(saved.map((x) => x.name)));
  await until('renamed in the main window', `return B.servers.value[0]?.view.name === 'Sandbox'`);
  await until('online after the update', `return B.servers.value[0]?.status.kind === 'online'`);
  await sshot('14-settings-server-editor');
  log(`Servers: Test Connection "${result}"; renamed to Sandbox (token kept, reconnected)`);

  // 12. Add a second server (the same sandbox), then reorder by dragging, hide and remove it.
  await sclick(`document.querySelector('.sv-bar button')`);
  await suntil('new server editor', `return document.querySelector('.sv-editor input[aria-label="Address"]')?.value === 'http://'`);
  const addDisabled = await S(`return [...document.querySelectorAll('.sv-editor button')].find((b) => b.textContent === 'Add').disabled`);
  if (!addDisabled) throw new Error('Add enabled without a host and a token');
  await typeInto('Address', settings[0].url);
  await typeInto('Token', settings[0].token);
  await sclick(`[...document.querySelectorAll('.sv-editor button')].find((b) => b.textContent === 'Add')`);
  await suntil('two servers', `return document.querySelectorAll('.sv-row').length === 2`);
  await until('second server online', `return B.servers.value.length === 2 && B.servers.value[1].status.kind === 'online'`);
  const ids = await js(`return B.servers.value.map((s) => s.view.id)`);
  await S(`const rows = document.querySelectorAll('.sv-row'); const dt = new DataTransfer();
    const r0 = rows[0].getBoundingClientRect();
    rows[1].dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: dt }));
    rows[0].dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt, clientY: r0.top + 2 }));
    return true`);
  await sleep(50);
  await S(`const rows = document.querySelectorAll('.sv-row'); const dt = new DataTransfer(); const r0 = rows[0].getBoundingClientRect();
    rows[0].dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt, clientY: r0.top + 2 })); return true`);
  await until('reordered in the main window', `const v = B.servers.value.map((s) => s.view.id); return v[0] === ${JSON.stringify(ids[1])}`);
  const order = JSON.parse(fs.readFileSync(path.join(clientDir, 'servers.json'), 'utf8')).map((x) => x.id);
  if (order[0] !== ids[1]) throw new Error('servers.json order not saved');
  await sshot('15-settings-two-servers');
  // Hide the sandbox server (now second); the other can't be hidden then.
  // (A DOM click: synthetic mouse input right after the synthetic drag events above is unreliable.)
  const toggle = (i) => S(`document.querySelectorAll('.sv-row input[type=checkbox]')[${i}].click(); return true`);
  await toggle(1);
  await until('hidden from the sidebar', `return !B.list.server(${JSON.stringify(ids[0])})`);
  for (let i = 0; i < 40 && !readJson('sidebar.json')?.hiddenServers; i++) await sleep(50);
  if (JSON.stringify(readJson('sidebar.json')?.hiddenServers) !== JSON.stringify([ids[0]])) throw new Error('sidebar.json ' + JSON.stringify(readJson('sidebar.json')));
  await suntil('last visible server locked', `return document.querySelectorAll('.sv-row input[type=checkbox]')[0].disabled && document.querySelectorAll('.sv-row')[1].classList.contains('dim')`);
  await sshot('16-settings-hidden');
  await toggle(1);
  await until('shown again with its sessions', `const s = B.list.server(${JSON.stringify(ids[0])}); return s && s.nodes.size > 1000`);
  if (readJson('sidebar.json')?.hiddenServers) throw new Error('hiddenServers left in sidebar.json');
  log('Servers: added a second server, dragged it first, hid the other (sidebar.json, last one locked), showed it again');
  await sclick(`document.querySelectorAll('.sv-row .sv-name')[0]`);
  await sclick(`document.querySelectorAll('.sv-bar button')[1]`);
  await until('removed', `return B.servers.value.length === 1 && B.servers.value[0].view.id === ${JSON.stringify(ids[0])}`);
  if (JSON.parse(fs.readFileSync(path.join(clientDir, 'servers.json'), 'utf8')).length !== 1) throw new Error('servers.json after remove');
  log('Servers: removed the added one without confirmation');

  // 13. Kit: a text prompt (sheet): typing, ↩ confirms; Esc cancels and gives focus back.
  await js(`window.__p = B.kit.prompt({ title: 'Rename Session', value: 'old', confirm: 'Rename' }).then((v) => (window.__pv = v)); return true`);
  await until('prompt', `return !!document.querySelector('.k-alert') && document.activeElement?.tagName === 'INPUT'`);
  await sleep(300);
  await shot('17-prompt');
  await js(`const i = document.activeElement; const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; set.call(i, 'new name'); i.dispatchEvent(new Event('input', { bubbles: true })); return true`);
  wc.sendInputEvent({ type: 'keyDown', keyCode: 'Return' });
  wc.sendInputEvent({ type: 'keyUp', keyCode: 'Return' });
  await until('prompt confirmed', `return window.__pv === 'new name' && !document.querySelector('.k-alert')`);
  await js(`window.__pv = 'x'; B.kit.prompt({ title: 'T' }).then((v) => (window.__pv = v)); return true`);
  await until('prompt again', `return !!document.querySelector('.k-alert')`);
  wc.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
  wc.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
  await until('prompt cancelled', `return window.__pv === null && !document.querySelector('.k-alert')`);
  log('kit: prompt confirms on ↩ and cancels on Esc');
  sw.close();
};
