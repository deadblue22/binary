// Drives the app window for test/e2e/run.mjs (loaded by the main process
// through BINARY_ELECTRON_E2E). Each step waits for what a user would see.

const fs = require('node:fs');
const path = require('node:path');

exports.run = async ({ win, evaluate }) => {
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
      if (Date.now() - t0 > ms) throw new Error('timed out waiting for ' + what);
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
  // Open a tool card by clicking its line.
  await click(`[...document.querySelectorAll('.transcript .row.tool')].find((e) => { const b = e.getBoundingClientRect(); return b.top > 120 && b.bottom < innerHeight - 200; })?.firstChild`);
  await until('a tool card opens', `return !!document.querySelector('.transcript .row.tool.open .card')`);
  log('tool card opens on click');
  await shot('3-paged');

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
  await until('stream tail gone', `return !B.transcript().tail`, 5000);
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
  await until('tool result attached', `const t = B.transcript(); return t.rows.some((r) => r.meta.k === 3 && r.meta.name === 'Write' && r.meta.status === 0)`, 20000);
  await until('reply after permission', `return [...document.querySelectorAll('.transcript .row.md')].some((e) => e.textContent.includes('echo: please ask permission'))`, 20000);
  log('allowed: the Write row got its result, the turn finished');
  await shot('6-allowed');

  // 6. Interrupt a slow turn with the stop button.
  await js(`const ta = document.querySelector('.composer textarea'); const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set; set.call(ta, 'be slow'); ta.dispatchEvent(new Event('input', { bubbles: true })); return true`);
  await sleep(100);
  await click(`document.querySelector('.composer .round.send')`);
  await until('stop button', `return !!document.querySelector('.composer .round.stop')`, 10000);
  await click(`document.querySelector('.composer .round.stop')`);
  await until('interrupted', `return [...document.querySelectorAll('.transcript .row')].some((e) => /interrupted/i.test(e.textContent))`, 15000);
  log('interrupted a running turn');

  // 7. Search narrows the list.
  await js(`const i = document.querySelector('.search input'); i.value = 'Say hello'; i.dispatchEvent(new Event('input', { bubbles: true })); return true`);
  const found = await until('search results', `const r = B.list.rows(0, B.list.count()).filter((x) => x.t === 'session'); return r.length >= 1 && r.length`);
  log(`search "Say hello": ${found} row(s)`);
  await shot('7-search');
};
