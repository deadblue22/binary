// The second end-to-end run (test/e2e/run.mjs): the app starts on the
// settings folder of the first run while binaryd is stopped. It shows the
// saved session list and transcripts offline, catches up once binaryd is
// back (a message was added meanwhile), pages history from a trimmed saved
// copy, shows an outgoing message until its copy arrives, and shows a user
// message's image through the app://app/image/… route.

const fs = require('node:fs');
const path = require('node:path');

exports.run = async ({ win, evaluate }) => {
  const wc = win.webContents;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const log = (...a) => console.log('[e2e cache]', ...a);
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
  const select = (id) => js(`B.select({ server: B.servers.value[0].view.id, session: ${JSON.stringify(id)} }); return true`);
  const rowText = (text) => `[...document.querySelectorAll('.transcript .row')].some((e) => e.textContent.includes(${JSON.stringify(text)}))`;
  const uniqueRows = async () => {
    const r = await js(`const t = B.transcript(); const ids = []; for (let i = 0; i < t.total; i++) { const r = t.row(i); if (r.zone === 1 && !r.hidden) ids.push(r.meta.id); } return [ids.length, new Set(ids).size]`);
    if (r[0] !== r[1]) throw new Error(`duplicate rows: ${r[0]} rows, ${r[1]} ids`);
    return r[0];
  };
  const mode = (p) => fs.statSync(p).mode & 0o777;

  // 1. Offline: the saved list shows; the cache's files are private.
  await until('server offline', `return B.servers.value[0]?.status.kind === 'offline'`, 20000);
  const n = await until('saved session list', `const s = B.list.server(B.servers.value[0].view.id); return s && s.nodes.size > 1000 && s.nodes.size`);
  const serverId = await js(`return B.servers.value[0].view.id`);
  const cache = path.join(process.env.E2E_CLIENT_DIR, 'cache');
  const dir = path.join(cache, serverId);
  const transcripts = fs.readdirSync(path.join(dir, 'transcripts'));
  for (const p of [cache, dir, path.join(dir, 'transcripts')]) if (mode(p) !== 0o700) throw new Error(`${p} mode ${mode(p).toString(8)}`);
  for (const p of [path.join(dir, 'sessions.json'), ...transcripts.map((f) => path.join(dir, 'transcripts', f))]) if (mode(p) !== 0o600) throw new Error(`${p} mode ${mode(p).toString(8)}`);
  const longFile = JSON.parse(fs.readFileSync(path.join(dir, 'transcripts', process.env.E2E_LONG.replace(/[^A-Za-z0-9_-]/g, '_') + '.json'), 'utf8'));
  if (longFile.entries.length !== 200 || !longFile.hasMore) throw new Error(`long transcript on disk: ${longFile.entries.length} entries, hasMore ${longFile.hasMore}`);
  log(`offline: ${n} sessions from the saved list; ${transcripts.length} saved transcripts (the long one trimmed to 200 entries), files 0600 in 0700 folders`);

  // 2. Open the chat offline: the saved copy, the hint, the lost-link icon.
  await select(process.env.E2E_CHAT);
  const rows = await until('saved copy shown', `const c = B.session(); return c && c.loaded.value && c.refreshing.value && B.transcript().count >= 4 && B.transcript().count`);
  await until('offline hint', `return document.querySelector('.saved-copy')?.textContent === 'Offline · saved copy'`);
  await until('lost-link icon', `return !!document.querySelector('.toolbar .link-lost')`);
  if (await js(`return ${rowText('Caught up after reconnecting.')}`)) throw new Error('the new message showed before reconnecting');
  log(`chat opened offline from the saved copy: ${rows} rows, "Offline · saved copy", lost-link icon`);
  await shot('c1-offline');
  fs.writeFileSync(path.join(process.env.E2E_SIGNALS, 'offline-ok'), '');

  // 3. binaryd is back: the view catches up with what was written meanwhile.
  await until('server online', `return B.servers.value[0]?.status.kind === 'online'`, 40000);
  await until('caught up', `const c = B.session(); return !c.refreshing.value && c.connected.value && ${rowText('Caught up after reconnecting.')}`, 30000);
  await until('hint and icon gone', `return !document.querySelector('.saved-copy') && !document.querySelector('.toolbar .link-lost')`);
  const caught = await uniqueRows();
  log(`reconnected and caught up: ${caught} rows (the message written meanwhile is shown, no row twice)`);
  await shot('c2-caught-up');

  // 4. Send: the outgoing row shows until the server's copy arrives.
  await js(`window.__out = []; const t = B.transcript(); const o = t.setOutgoing.bind(t); t.setOutgoing = (l) => { window.__out.push(l.map((x) => x.text + '|' + x.sent)); return o(l); }; return true`);
  await js(`const ta = document.querySelector('.composer textarea'); const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set; set.call(ta, 'an outgoing message'); ta.dispatchEvent(new Event('input', { bubbles: true })); return true`);
  await sleep(100);
  await js(`document.querySelector('.composer .round.send').click(); return true`);
  await until('outgoing row drawn', `return !!document.querySelector('.transcript .row.user.outgoing') || window.__out.length >= 3`, 5000);
  await until('the copy arrived', `return ${rowText('echo: an outgoing message')} && !document.querySelector('.transcript .row.outgoing') && [...document.querySelectorAll('.transcript .row.user:not(.outgoing)')].some((e) => e.textContent.includes('an outgoing message'))`, 20000);
  const out = await js(`return window.__out`);
  if (JSON.stringify(out[0]) !== JSON.stringify(['an outgoing message|false']) || out[out.length - 1].length !== 0) throw new Error('outgoing states: ' + JSON.stringify(out));
  await uniqueRows();
  log(`sent: the outgoing row went ${out.map((l) => (l.length ? l[0].split('|')[1] === 'true' ? 'Sent' : 'Sending…' : 'settled')).join(' → ')}`);

  // 5. The long session from its trimmed saved copy: paging continues past it.
  await select(process.env.E2E_LONG);
  await until('long saved copy', `const c = B.session(); return c && c.loaded.value && B.transcript().count > 0`);
  await until('long refreshed', `const c = B.session(); return !c.refreshing.value && c.connected.value && c.hasMore.value`, 20000);
  let before = await uniqueRows();
  for (let i = 0; i < 2; i++) {
    await js(`const t = B.transcript(); t.scroller.scrollTop = 0; return true`);
    await until('an older page', `return B.transcript().count > ${before}`, 15000);
    const now = await uniqueRows();
    log(`long session page ${i + 1}: ${before} -> ${now} rows`);
    before = now;
    await sleep(200);
  }
  await shot('c3-long');

  // 6. An image in a user message, fetched through the network process.
  await select(process.env.E2E_IMAGE);
  await until('image shown', `const i = document.querySelector('.transcript .row.user .thumb img'); return i && i.complete && i.naturalWidth === 48 && i.naturalHeight === 32`, 15000);
  const src = await js(`return document.querySelector('.transcript .row.user .thumb img').getAttribute('src')`);
  if (!src.startsWith('app://app/image/')) throw new Error('image src ' + src);
  let images = [];
  for (let i = 0; i < 60 && !images.length; i++, await sleep(50)) images = fs.existsSync(path.join(dir, 'images')) ? fs.readdirSync(path.join(dir, 'images')) : [];
  if (!images.length) throw new Error('image not cached on disk');
  log(`image shown (48×32) from ${src.replace(/[^/]+\/[^/]+$/, '…')}, cached as ${images[0]}`);
  await shot('c4-image');
};
