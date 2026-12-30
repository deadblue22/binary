// The composer, permissions and session controls end to end (test/e2e/run.mjs
// runs it twice on the same settings folder: E2E_PHASE=1, then 2 to check
// that drafts survived the restart). Against the sandbox's fake Claude Code:
// "permission" asks for approval, "slow" runs long enough to stop.
//
// Cases the fake agent cannot produce are driven at the controller's
// boundary and say so: a queued message (binaryd only queues for a live
// Claude session while another program is mid-turn) and a question card
// (AskUserQuestion comes from a real model).

const fs = require('node:fs');
const path = require('node:path');

exports.run = async ({ win, evaluate }) => {
  const wc = win.webContents;
  const phase = process.env.E2E_PHASE || '1';
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const log = (...a) => console.log(`[e2e composer${phase === '2' ? ' 2' : ''}]`, ...a);
  const shots = process.env.E2E_SHOTS;
  const shot = async (name) => {
    if (!shots) return;
    fs.mkdirSync(shots, { recursive: true });
    fs.writeFileSync(path.join(shots, name + '.png'), (await wc.capturePage()).toPNG());
  };
  const js = (code) => evaluate(`(async () => { const B = window.__binary; const C = window.__binaryComposer; const ctl = B.session(); ${code} })()`);
  async function until(what, code, ms = 15000) {
    const t0 = Date.now();
    for (;;) {
      const v = await js(code);
      if (v) return v;
      if (Date.now() - t0 > ms) throw new Error('timed out waiting for ' + what);
      await sleep(50);
    }
  }
  async function click(selectorCode, dx = 0, dy = 0) {
    const r = await js(`const el = ${selectorCode}; if (!el) return null; const b = el.getBoundingClientRect(); return { x: Math.round(b.left + Math.min(b.width / 2, 60)), y: Math.round(b.top + b.height / 2) };`);
    if (!r) throw new Error('nothing to click: ' + selectorCode);
    r.x += dx;
    r.y += dy;
    wc.sendInputEvent({ type: 'mouseMove', x: r.x, y: r.y });
    wc.sendInputEvent({ type: 'mouseDown', x: r.x, y: r.y, button: 'left', clickCount: 1 });
    wc.sendInputEvent({ type: 'mouseUp', x: r.x, y: r.y, button: 'left', clickCount: 1 });
  }
  const key = (keyCode, modifiers = []) => {
    wc.sendInputEvent({ type: 'keyDown', keyCode, modifiers });
    if (keyCode === 'Return' && !modifiers.length) wc.sendInputEvent({ type: 'char', keyCode: '\r' });
    wc.sendInputEvent({ type: 'keyUp', keyCode, modifiers });
  };
  const box = `document.querySelector('.composer textarea')`;
  const focusBox = () => js(`${box}.focus(); return true`);
  const type = async (text) => {
    await focusBox();
    wc.insertText(text);
    await sleep(30);
  };
  const clear = () => js(`const ta = ${box}; ta.focus(); ta.select(); document.execCommand('delete'); return true`);
  const value = () => js(`return ${box}.value`);
  const open = async (id) => {
    await js(`B.select({ server: B.servers.value[0].view.id, session: ${JSON.stringify(id)} }); return true`);
    await until('session open', `return ctl?.id === ${JSON.stringify(id)} && ctl.loaded.value && !!document.querySelector('.composer textarea')`);
    await sleep(350); // the box takes focus 250 ms after it appears
  };
  const draftsFile = () => {
    try {
      return JSON.parse(fs.readFileSync(path.join(process.env.E2E_CLIENT_DIR, 'drafts.json'), 'utf8'));
    } catch {
      return {};
    }
  };
  await until('server online', `return B.servers.value[0]?.status.kind === 'online'`);
  const server = await js(`return B.servers.value[0].view.id`);
  const image = process.env.E2E_IMAGE;
  const chat = process.env.E2E_CHAT;
  const long = process.env.E2E_LONG;

  if (phase === '2') {
    // Drafts from the last run: one saved after the pause, one saved by the quit flush.
    await open(image);
    const a = await until('draft restored', `return ${box}.value`);
    if (a !== 'a draft that waits for me') throw new Error('draft after restart: ' + JSON.stringify(a));
    await open(long);
    const b = await until('flushed draft restored', `return ${box}.value`);
    if (b !== 'typed just before quitting') throw new Error('flushed draft after restart: ' + JSON.stringify(b));
    log('drafts survived the restart (the timed save and the quit flush)');
    return;
  }

  // A short tool-only tail must end at the bottom even before a slow history page.
  await open(image);
  const centered = await js(`const mid = el => { const r = el.getBoundingClientRect(); return r.top + r.height / 2; };
    return Math.abs(mid(document.querySelector('.composer .attach .icon-box')) - mid(${box})) <= 0.5`);
  if (!centered) throw new Error('attachment button is not centered on the text line');
  await js(`const t = B.transcript();
    t.onNearTop = null;
    const rows = Array.from({length: 8}, (_, i) => ({ kind: 'assistant', uuid: 'tool' + i, seq: i + 1,
      blocks: [{ type: 'tool_use', name: 'swarm_wait', id: 'call' + i, input: {} }] }));
    ctl.handle({ type: 'cached', hasMore: true, count: rows.length, entriesJson: JSON.stringify(rows) }); return true`);
  await until('short tail pinned', `const t = B.transcript(), el = t.rowById('tool7-0')?.el;
    return el && t.scroller.getBoundingClientRect().bottom - el.getBoundingClientRect().bottom < 35`);
  log('attachment centered, short tool tail pinned during paging');

  // A send from scrollback during a long partial must be at the end on
  // its first painted frame, including when the next session is slow to open.
  await open(long);
  await js(`ctl.handle({ type: 'partial', partial: { type: 'text', messageId: 'long-partial', text: 'previous stream '.repeat(1200) } });
    return true`);
  await until('partial drawn', `return !!document.querySelector('.row.streaming')`);
  await js(`B.transcript().scroller.scrollTop -= 400; return true`);
  await until('away from end', `return !B.transcript().follow`);
  const tail = await js(`ctl.showOutgoing({ text: 'outgoing after partial', sent: false });
    await new Promise(requestAnimationFrame);
    const b = document.querySelector('.row.outgoing')?.getBoundingClientRect();
    const prev = document.querySelector('.row.streaming')?.getBoundingClientRect();
    const viewport = B.transcript().scroller.getBoundingClientRect();
    return !!b && !!prev && b.top >= prev.bottom && b.bottom <= viewport.bottom + 1 && b.bottom > viewport.top && B.transcript().atBottom`);
  if (!tail) throw new Error('optimistic send was not at the tail on the first frame');
  await js(`ctl.handle({ type: 'partial', partial: { type: 'text', messageId: 'new-partial', text: 'the next reply' } });
    return true`);
  await until('a new reply follows the outgoing message', `const reply = document.querySelector('.row.streaming');
    return reply?.textContent.includes('the next reply') &&
      reply.getBoundingClientRect().top >= document.querySelector('.row.outgoing')?.getBoundingClientRect().bottom`);
  await js(`const net = window.__binaryNet, invoke = net.invoke.bind(net);
    net.invoke = (method, args) => method !== 'openSession' ? invoke(method, args) : new Promise(resolve => {
      window.__finishOpen = () => { net.invoke = invoke; resolve(invoke(method, args)); };
    });
    B.select({ server: B.servers.value[0].view.id, session: ${JSON.stringify(chat)} });
    return true`);
  await until('loading without previous rows', `return !!window.__finishOpen && !!document.querySelector('.loading-view[role=status]') &&
    !document.querySelector('.transcript .row') && !document.body.textContent.includes('outgoing after partial')`);
  await js(`window.__finishOpen(); return true`);
  await until('new session replaces loading', `return ctl?.loaded.value && !document.querySelector('.loading-view') && B.transcript().count > 0`);
  log('send after partial at tail on first frame, loading while the new session is delayed');

  // Hold A's request until B is visible. A late reply must neither show A's
  // message in B nor clear B's outgoing row. A failed send belongs in A's draft.
  for (const fail of [false, true]) {
    await open(chat);
    const text = fail ? 'restore in A' : 'late send from A';
    await js(`const net = window.__binaryNet; const invoke = net.invoke.bind(net);
      window.__release = null;
      net.invoke = (method, args) => method !== 'send' ? invoke(method, args) : new Promise((resolve, reject) => {
        window.__release = () => { net.invoke = invoke;
          if (${fail}) reject(new Error('delayed failure')); else resolve(invoke(method, args));
        };
      });
      const send = ctl.send.bind(ctl);
      ctl.send = (...args) => window.__pending = send(...args);
      return true`);
    await type(text);
    key('Return');
    await until('pending in A', `return !!window.__release && !!document.querySelector('.row.user.outgoing')`);
    await open(image);
    await type('draft in B');
    await js(`ctl.showOutgoing({ text: 'outgoing in B', sent: false }); return true`);
    await until('pending in B', `return document.querySelector('.row.user.outgoing')?.textContent.includes('outgoing in B')`);
    await js(`window.__release(); await window.__pending;
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))); return true`);
    if (!await js(`return B.selection.value.session === ${JSON.stringify(image)} && ${box}.value === 'draft in B'
      && document.querySelector('.row.user.outgoing')?.textContent.includes('outgoing in B')
      && !document.querySelector('.transcript').textContent.includes(${JSON.stringify(text)})`)) throw new Error('late send updated B');
    await clear();
    if (fail) {
      await open(chat);
      await until('failed message in A only', `return ${box}.value === ${JSON.stringify(text)}`);
      await clear();
    }
  }
  log('switch during send: late success and failure leave the next session alone');
  await open(image);

  // 1. An input method composes: ↩ confirms the candidate and never sends; the placeholder hides meanwhile.
  const dbg = wc.debugger;
  dbg.attach('1.3');
  await focusBox();
  await dbg.sendCommand('Input.imeSetComposition', { text: 'ni hao', selectionStart: 6, selectionEnd: 6 });
  await until('composing', `return !document.querySelector('.composer-placeholder') && ${box}.value === 'ni hao'`);
  await js(`${box}.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 229, isComposing: true, bubbles: true, cancelable: true })); return true`);
  await dbg.sendCommand('Input.insertText', { text: '你好' });
  await sleep(200);
  const afterIme = await js(`return { v: ${box}.value, out: ctl.outgoing.value.length, placeholder: !!document.querySelector('.composer-placeholder') }`);
  if (afterIme.v !== '你好' || afterIme.out !== 0) throw new Error('IME: ' + JSON.stringify(afterIme));
  dbg.detach();
  await clear();
  await until('placeholder back', `return document.querySelector('.composer-placeholder')?.textContent === 'Message Claude… (resumes the session)'`);
  log('IME: composition hid the placeholder; ↩ while composing confirmed "你好" without sending');

  // Both newline shortcuts extend lists. An empty item exits without submitting.
  const numbers = `CSS.highlights.get('composer-number')`;
  const bullets = `CSS.highlights.get('composer-bullet')`;
  await type('1.');
  if (await js(`return ${numbers}.size !== 0`)) throw new Error('styled before whitespace');
  await type(' ');
  await until('only the marker styled', `const [r] = ${numbers}; return r?.startOffset === 0 && r.endOffset === 2 &&
    ${box}.value === '1. ' && !document.querySelector('.composer-list-hint')`);
  await shot('list-number');
  key('Backspace');
  await until('removing the space removes the style', `return ${box}.value === '1.' && !${numbers}.size`);
  await type(' ');
  dbg.attach('1.3');
  await dbg.sendCommand('Input.imeSetComposition', { text: 'di', selectionStart: 2, selectionEnd: 2 });
  await dbg.sendCommand('Input.insertText', { text: '第一项' });
  dbg.detach();
  await until('number preserved while typing', `return ${box}.value === '1. 第一项' && ${numbers}.size === 1`);
  key('Return', ['shift']);
  await until('numbered list', `return ${box}.value === '1. 第一项\\n2. ' && ${numbers}.size === 2`);
  await type('第二项');
  key('Return', ['alt']);
  await until('next number', `return ${box}.value.endsWith('2. 第二项\\n3. ') && ${numbers}.size === 3`);
  key('Return', ['shift']);
  await until('leave list', `return ${box}.value.endsWith('第二项\\n') && ${numbers}.size === 2`);
  await type('  -');
  if (await js(`return ${bullets}.size !== 0`)) throw new Error('bullet before whitespace');
  await type(' ');
  await until('bullet', `return ${bullets}.size === 1 && ${box}.value.endsWith('  - ')`);
  await shot('list-bullet');
  await type('子项');
  key('Return', ['shift']);
  await until('bullet indent', `return ${box}.value.endsWith('  - 子项\\n  - ') && ${bullets}.size === 2`);
  if (await js(`return ctl.outgoing.value.length || ${box}.selectionStart !== ${box}.value.length`)) throw new Error('list caret or submission');
  await clear();
  await until('cleared markers', `return !${numbers}.size && !${bullets}.size`);
  await type('A wrapped draft '.repeat(120) + '\n- ');
  await until('bullet in scrolled draft', `const ta = ${box}; const b = ta.getBoundingClientRect(); const [r] = ${bullets};
    const h = r?.getBoundingClientRect(); return ta.scrollTop > 0 && h && h.top > b.top && h.bottom <= b.bottom + 4`);
  await shot('list-wrapped');
  await js(`B.runAction('sessionInfo'); return true`);
  await until('bullet after resize', `const [r] = ${bullets}; return !document.querySelector('.inspector') &&
    r.getBoundingClientRect().bottom <= ${box}.getBoundingClientRect().bottom + 4`);
  await js(`B.runAction('sessionInfo'); return true`);
  await until('inspector restored', `return !!document.querySelector('.inspector')`);
  await clear();
  log('lists: only markers styled, ⇧↩ and ⌥↩ continue lists, Markdown preserved');

  // 2. Slash commands: the popup fills in a command (with its argument hint: a trailing space).
  await type('/comp');
  await until('slash popup', `return [...document.querySelectorAll('.slash-row .slash-name')].some((e) => e.textContent === '/compact')`, 20000);
  await shot('g1-slash');
  key('Return');
  await until('filled in', `return ${box}.value === '/compact '`);
  await clear();
  await type('/code');
  await until('popup again', `return document.querySelector('.slash-row.on .slash-name')?.textContent === '/code-review'`);
  key('Escape');
  await until('dismissed', `return !document.querySelector('.slash-menu')`);
  await clear();
  log('slash: "/comp" + ↩ filled "/compact ", Esc dismissed "/code"');

  // 3. Attach by paste (an image on the clipboard, no Finder files) and by a drop on the whole view (a document).
  await js(`C.setClipboardFiles(async () => []); return true`);
  const pasteImage = () => js(`
    const c = new OffscreenCanvas(300, 200); const g = c.getContext('2d'); g.fillStyle = '#3a7'; g.fillRect(0, 0, 300, 200); g.fillStyle = '#fff'; g.fillRect(40, 40, 80, 60);
    const blob = await c.convertToBlob({ type: 'image/png' });
    const dt = new DataTransfer(); dt.items.add(new File([blob], 'image.png', { type: 'image/png' }));
    const ta = ${box}; ta.focus(); ta.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true })); return true`);
  await pasteImage();
  await until('pasted image in the strip', `return document.querySelectorAll('.strip-item img').length === 1`);
  if (await value()) throw new Error('the image paste typed text');
  await pasteImage();
  await until('two attachments', `return document.querySelectorAll('.strip-item img').length === 2`);
  const remove = `document.querySelector('.strip-remove')`;
  if (!await js(`const b = ${remove}, r = b.getBoundingClientRect(), strip = b.closest('.strip').getBoundingClientRect();
    return r.width >= 30 && r.height >= 30 && r.top >= strip.top &&
      r.right <= b.closest('.strip-item').nextElementSibling.getBoundingClientRect().left &&
      parseFloat(getComputedStyle(b.querySelector('svg')).strokeWidth) > 0`))
    throw new Error('attachment remove target clipped, overlapping or missing its cross');
  // Hit the transparent padding over the image, outside the visible badge.
  await click(remove, -12, 10);
  await until('removed one image', `return document.querySelectorAll('.strip-item img').length === 1 && !document.querySelector('.image-viewer')`);
  await click(`document.querySelector('.strip-item .pending-image')`);
  await until('thumbnail center opens preview', `return !!document.querySelector('.image-viewer')`);
  key('Escape');
  await until('thumbnail preview closed', `return !document.querySelector('.image-viewer')`);
  await js(`
    const dt = new DataTransfer(); dt.items.add(new File(['# Notes\\nshort'], 'notes.md', { type: 'text/markdown' }));
    const el = document.querySelector('main.detail'); el.dispatchEvent(new DragEvent('dragenter', { dataTransfer: dt, bubbles: true, cancelable: true })); return true`);
  await until('drop overlay', `return document.querySelector('.drop-overlay')?.textContent.includes('Drop files to attach')`);
  await shot('g2-drop-overlay');
  await js(`
    const dt = new DataTransfer(); dt.items.add(new File(['# Notes\\nshort'], 'notes.md', { type: 'text/markdown' }));
    document.querySelector('main.detail').dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true })); return true`);
  await until('dropped document in the strip', `return document.querySelector('.strip-item.doc .strip-name')?.textContent === 'notes.md' && !document.querySelector('.drop-overlay')`);
  const tip = await js(`return document.querySelector('.strip-item.doc').title`);
  if (!/^notes\.md · \d+ bytes$/.test(tip)) throw new Error('document tooltip ' + tip);
  await shot('g3-strip');
  log(`attach: pasted image (thumbnail), dropped notes.md (${tip})`);

  // 4. Send with the image and the document: the outgoing row carries the preview; the server's copy has the image.
  await js(`window.__out = []; const t = B.transcript(); const o = t.setOutgoing.bind(t); t.setOutgoing = (l) => { window.__out.push(l.map((x) => (x.images || []).length)); return o(l); }; return true`);
  await js(`const net = window.__binaryNet, invoke = net.invoke.bind(net);
    net.invoke = (method, args) => method !== 'send' ? invoke(method, args) : new Promise(resolve => {
      window.__releaseImage = () => { net.invoke = invoke; resolve(invoke(method, args)); };
    }); return true`);
  await type('what about these');
  key('Return');
  await until('box cleared at once', `return ${box}.value === '' && !document.querySelector('.strip-item')`, 2000);
  await until('pending thumb', `return window.__releaseImage && !!document.querySelector('.outgoing .thumb.loaded')`);
  await click(`document.querySelector('.outgoing .thumb.loaded')`);
  await until('full local upload preview', `return document.querySelector('.image-viewer .iv-size')?.textContent === '300 × 200'`);
  await sleep(230);
  await shot('g4-upload');
  if (!await js(`const v = document.querySelector('.image-viewer');
    return v.scrollWidth <= v.clientWidth && [...v.querySelectorAll('button')].every(b =>
      b.getBoundingClientRect().left >= v.getBoundingClientRect().left && b.getBoundingClientRect().right <= v.getBoundingClientRect().right)`))
    throw new Error('preview actions clipped');
  await js(`window.__releaseImage(); return true`);
  await until('reply', `return [...document.querySelectorAll('.transcript .row.md')].some((e) => e.textContent.includes('echo: what about these'))`, 25000);
  if (!await js(`return !!document.querySelector('.image-viewer')`)) throw new Error('viewer lost when upload finished');
  key('Escape');
  await until('upload preview closed', `return !document.querySelector('.image-viewer')`);
  const out = await js(`return window.__out`);
  if (!out.some((l) => l[0] === 1)) throw new Error('outgoing preview not passed: ' + JSON.stringify(out));
  const imgs = await until('image in the sent row', `const r = B.transcript().items().reverse().find((x) => x.meta.k === 0 && x.meta.images); return r && r.meta.images.length`, 10000);
  log(`sent with an image and a document: outgoing preview passed, the server's row has ${imgs} image(s)`);

  // ⌘F right after a session opens: the message box's delayed focus leaves the find field alone.
  await js(`B.select({ server: B.servers.value[0].view.id, session: ${JSON.stringify(long)} }); return true`);
  await until('long session open', `return ctl?.id === ${JSON.stringify(long)} && !!document.querySelector('.composer textarea')`);
  await js(`B.runAction('find'); return true`);
  await until('find field focused', `return !!document.activeElement?.closest?.('.find-field')`, 2000);
  await sleep(500);
  if (!(await js(`return !!document.activeElement?.closest?.('.find-field')`))) throw new Error('the message box took the focus from the find field: ' +  (await js(`const a = document.activeElement; return a ? a.tagName + '.' + a.className : 'none'`)));
  key('Escape');
  await until('find closed', `return !B.pane().find.isOpen`, 2000);
  await open(image);
  log('find opened right after a session: its field keeps the keyboard');

  // 5. Stop: the interrupt action (the shortcut's) while a slow turn runs.
  await type('please be slow');
  key('Return');
  await until('the slow turn started', `return [...document.querySelectorAll('.transcript .row.user:not(.outgoing)')].some((e) => e.textContent.includes('please be slow'))`, 15000);
  await until('stop button and interrupt enabled', `return !!document.querySelector('.composer .round.stop') && B.runAction && document.querySelector('.composer-placeholder')?.textContent.startsWith('Claude is working')`, 10000);

  // 6. Queue while busy and edit the queued message (driven at the controller: the server queues only for another program's turn).
  await js(`window.__send = ctl.send; ctl.send = async () => ({ ok: true, queued: 'q-e2e' }); ctl.cancelQueued = async (id) => (window.__cancelled = id, true); return true`);
  await type('queued while busy');
  key('Return');
  await until('queued chip', `const c = document.querySelector('.queued-chip'); return c && c.textContent.includes('Waiting for the turn to finish') && c.textContent.includes('queued while busy')`);
  await shot('g4-queued');
  await click(`document.querySelector('.queued-chip button[title^="Edit"]')`);
  await until('back in the box', `return ${box}.value === 'queued while busy' && !document.querySelector('.queued-chip') && window.__cancelled === 'q-e2e'`);
  await js(`ctl.send = window.__send; delete ctl.cancelQueued; return true`);
  await clear();
  log('queued while busy: the chip showed; Edit took it back into the box (DELETE called)');
  await until('the first slow turn over', `return !document.querySelector('.composer .round.stop')`, 15000);
  await type('be slow again');
  key('Return');
  await until('the second slow turn started', `return [...document.querySelectorAll('.transcript .row.user:not(.outgoing)')].some((e) => e.textContent.includes('be slow again'))`, 15000);
  await until('busy again', `return !!document.querySelector('.composer .round.stop')`, 10000);
  if (!(await js(`return B.runAction('interrupt')`))) throw new Error('interrupt action not enabled while busy');
  await until('interrupted', `return [...document.querySelectorAll('.transcript .row')].some((e) => /interrupted/i.test(e.textContent))`, 15000);
  await until('idle again', `return !document.querySelector('.composer .round.stop')`, 15000);
  if (await js(`return B.runAction('interrupt')`)) throw new Error('interrupt ran while idle');
  log('stop: the interrupt action ended the slow turn; disabled when idle');

  // 7. A permission approved with ⌘↩ from the message box.
  await type('ask permission one');
  key('Return');
  await until('permission card', `return document.querySelector('.perm-card .perm-title')?.textContent === 'Write wants permission'`, 20000);
  async function checkPermissionButtons(count) {
    const aligned = await js(`const row = document.querySelector('.perm-tool .k-field-buttons');
      const buttons = [...row.querySelectorAll('button')];
      const check = () => {
        const boxes = buttons.map(b => b.getBoundingClientRect());
        return boxes.length === ${count} && Math.abs(boxes.at(-1).right - row.getBoundingClientRect().right) < 1 &&
          boxes.slice(1).every((b, i) => b.top === boxes[i].top && Math.abs(b.left - boxes[i].right - 8) < 1);
      };
      const wide = check();
      // Fit all buttons but leave less than the field's 180px minimum beside them.
      row.style.width = buttons.reduce((width, b) => width + b.offsetWidth + 8, 64) + 'px';
      const narrow = check() && buttons[0].getBoundingClientRect().top >= row.querySelector('input').getBoundingClientRect().bottom;
      row.style.removeProperty('width');
      return { wide, narrow };`);
    if (!aligned.wide || !aligned.narrow) throw new Error('permission button alignment: ' + JSON.stringify(aligned));
  }
  await checkPermissionButtons(3);
  await shot('g5-permission');
  const always = await js(`return [...document.querySelectorAll('.perm-card button')].find((b) => b.textContent === 'Always Allow')?.title`);
  if (!/Accept edits/.test(always || '')) throw new Error('Always Allow tooltip ' + always);
  await focusBox();
  key('Return', ['meta']);
  await until('card gone', `return !document.querySelector('.perm-card')`);
  await until('allowed', `return B.transcript().items().some((r) => r.meta.k === 3 && r.meta.name === 'Write' && r.meta.status === 0)`, 20000);
  await until('turn done', `return [...document.querySelectorAll('.transcript .row.md')].some((e) => e.textContent.includes('echo: ask permission one'))`, 20000);
  log(`permission: ⌘↩ allowed it (Always Allow tooltip "${always}")`);

  // 8. One denied with a reason (told to Claude).
  await type('ask permission two');
  key('Return');
  await until('second card', `return !!document.querySelector('.perm-card .perm-reason')`, 20000);
  await js(`const i = document.querySelector('.perm-card .perm-reason'); i.focus(); return true`);
  wc.insertText('not this file');
  await click(`[...document.querySelectorAll('.perm-card button')].find((b) => b.textContent === 'Deny')`);
  await until('denied with the reason', `return !document.querySelector('.perm-card') && [...document.querySelectorAll('.transcript .row.md')].some((e) => e.textContent.includes('echo: ask permission two'))`, 20000);
  // The fake agent puts the reason in the tool result: open the Write row's card.
  const lastWrite = `[...document.querySelectorAll('.transcript .row.tool')].filter((e) => e.textContent.includes('Write')).pop()`;
  const reasonShown = `[...document.querySelectorAll('.transcript .row.tool.open')].some((c) => c.textContent.includes('denied: not this file'))`;
  for (let i = 0; i < 6 && !(await js(`return ${reasonShown}`)); i++) {
    // Rows are recycled as the view scrolls: find the row again after it settles, then open it.
    await js(`${lastWrite}?.scrollIntoView({ block: 'center' }); return true`);
    await sleep(300);
    await js(`const el = ${lastWrite}; if (el && !el.classList.contains('open')) el.firstChild.click(); return true`);
    await sleep(500);
  }
  await until('the reason in the result', `return ${reasonShown}`, 3000);
  log('permission: denied with a reason ("denied: not this file" in the tool result)');

  // Bash with no Always Allow suggestion, as in the two-button tool card.
  await js(`ctl.handle({ type: 'permission', permission: { id: 'bash-layout', toolName: 'Bash',
    createdAt: new Date().toISOString(), input: { command: 'pwd' } } }); return true`);
  await until('Bash permission', `return document.querySelector('.perm-title')?.textContent === 'Bash wants permission'`);
  await checkPermissionButtons(2);
  if (shots) await js(`await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))); return true`);
  await shot('g5-bash');
  await js(`ctl.handle({ type: 'permission_resolved', id: 'bash-layout' }); return true`);

  // 9. A question card, from a fake event (the fake agent asks no questions); the answer is the decision sent.
  await js(`window.__answers = null; ctl.respond = async (req, d) => { window.__answers = d; ctl.permissions.value = ctl.permissions.value.filter((p) => p.id !== req.id); return true; };
    ctl.handle({ type: 'permission', permission: { id: 'q-e2e', toolName: 'AskUserQuestion', createdAt: new Date().toISOString(), input: { questions: [
      { question: 'Which database?', header: 'Storage', multiSelect: false, options: [{ label: 'SQLite', description: 'a file' }, { label: 'Postgres' }] },
      { question: 'Which checks?', multiSelect: true, options: [{ label: 'lint' }, { label: 'tests' }] } ] } } }); return true`);
  await until('question card', `return document.querySelector('.perm-question .perm-title')?.textContent === 'Question from Claude Code'`);
  const submit = `[...document.querySelectorAll('.perm-question button')].find((b) => b.textContent === 'Submit')`;
  if (!(await js(`return ${submit}.disabled`))) throw new Error('Submit enabled before every question has an answer');
  await click(`[...document.querySelectorAll('.perm-question .option')].find((b) => b.textContent.includes('Postgres'))`);
  await click(`[...document.querySelectorAll('.perm-question .option')].find((b) => b.textContent.includes('tests'))`);
  await until('Submit enabled', `return !${submit}.disabled`);
  await shot('g6-question');
  await focusBox();
  key('Return', ['meta']);
  const answers = await until('answered', `return window.__answers`);
  if (JSON.stringify(answers.updatedInput.answers) !== JSON.stringify({ 'Which database?': 'Postgres', 'Which checks?': 'tests' }) || answers.behavior !== 'allow') throw new Error('answers ' + JSON.stringify(answers));
  await js(`delete ctl.respond; return true`);
  log('question card (fake event): picks, Submit enabled when complete, ⌘↩ sent', JSON.stringify(answers.updatedInput.answers));

  // 10. Mode, model and effort: changed and echoed by the server into the controls bar.
  await js(`await ctl.update({ permissionMode: 'plan' }); return true`);
  await until('mode echoed', `return document.querySelector('.ctl-mode .ctl-value')?.textContent === 'Plan mode' && ctl.summary.value.permissionMode === 'plan'`);
  await js(`await ctl.update({ model: 'fake' }); return true`);
  await until('model echoed', `return document.querySelector('.ctl-model .ctl-value')?.textContent === 'Fake'`);
  const fastButton = `document.querySelector('.controls .ctl-fast')`;
  await until('Fast offered for supported model', `return ${fastButton}?.ariaPressed === 'false'`);
  for (const enabled of [true, false]) {
    await click(fastButton);
    await until('Fast setting echoed', `return ctl.summary.value.fastMode === ${enabled} && ${fastButton}?.ariaPressed === '${enabled}'`);
    if (enabled) await shot('g7-fast');
  }
  log('Fast on/off echoed by the server');
  const levels = await js(`return ctl.effortLevels.value`);
  if (!levels.length) throw new Error('no effort levels');
  await js(`B.runAction('raiseEffort'); B.runAction('raiseEffort'); return true`);
  await until('effort HUD', `return !!document.querySelector('.step-hud.in .effort-hud')`, 2000);
  await sleep(150);
  await shot('g7-effort-hud');
  const want = await js(`return ctl.steps.effort()`);
  await until('effort echoed', `return ctl.summary.value.effort === ${JSON.stringify(want)} && ctl.steps.effortDraft.value === undefined`, 5000);
  await until('HUD faded', `return !!document.querySelector('.step-hud.out')`, 3000);
  await js(`B.runAction('previousModel'); return true`);
  await until('model HUD', `return !!document.querySelector('.step-hud.in .model-hud')`, 2000);
  await sleep(150);
  await shot('g8-model-hud');
  await sleep(1600);
  // The effort panel: a popover with the title, the model, Back to Default and the slider.
  await click(`document.querySelector('.effort-btn')`);
  await until('effort panel', `return !!document.querySelector('.k-popover .effort-panel .effort-slider')`);
  await sleep(200);
  await shot('g9-effort-panel');
  key('Escape');
  await until('panel closed', `return !document.querySelector('.effort-panel')`);
  log(`controls: mode Plan mode, model Fake, effort ${want} (two raiseEffort presses) echoed; HUDs shown`);

  // 10b. /mcp: Binary's own list of the running process's MCP servers; ↩ reconnects the selected one; Esc closes.
  await type('/mcp');
  key('Return');
  await until('MCP list', `return document.querySelectorAll('.mcp-row').length === 2 && ${box}.value === ''`, 10000);
  const failed = await js(`return [...document.querySelectorAll('.mcp-row')].map((r) => r.textContent).find((t) => t.includes('linear'))`);
  if (!/Failed: ECONNREFUSED/.test(failed)) throw new Error('MCP row ' + failed);
  await shot('g10-mcp');
  key('Up');
  await until('linear selected', `return document.querySelector('.mcp-row.on')?.textContent.includes('linear')`);
  key('Return');
  await until('reconnected', `return [...document.querySelectorAll('.mcp-row')].some((r) => r.textContent.includes('linear') && r.textContent.includes('Connected · 1 tools'))`, 10000);
  key('Escape');
  await until('MCP list closed', `return !document.querySelector('.mcp-menu')`);
  log('/mcp: the servers listed (linear failed), ↑ ↩ reconnected it, Esc closed');
  const title = await js(`return document.title`);
  if (title !== 'What is in this picture?') throw new Error('window title ' + title);

  // 11. Typing in a long draft: keystroke to the next frame, and nothing else re-renders.
  await js(`const ta = ${box}; ta.focus(); ta.value = ('lorem ipsum dolor sit amet, '.repeat(9) + '\\n').repeat(200); ta.selectionStart = ta.selectionEnd = ta.value.length; ta.dispatchEvent(new Event('input', { bubbles: true }));
    window.__lat = []; window.__other = 0; const t = B.transcript(); const a = t.apply.bind(t); t.apply = (...x) => (window.__other++, a(...x));
    ta.addEventListener('input', (e) => { const t0 = e.timeStamp; requestAnimationFrame(() => requestAnimationFrame(() => window.__lat.push(performance.now() - t0))); }); return ta.value.length`);
  for (let i = 0; i < 40; i++) {
    wc.sendInputEvent({ type: 'char', keyCode: 'a' });
    await sleep(40);
  }
  await sleep(300);
  const perf = await js(`const l = window.__lat.slice().sort((a, b) => a - b); return { n: l.length, len: ${box}.value.length, median: l[Math.floor(l.length / 2)], p95: l[Math.floor(l.length * 0.95)], max: l[l.length - 1], other: window.__other }`);
  if (perf.n < 30) throw new Error('keystrokes not measured ' + JSON.stringify(perf));
  log(`long draft (${perf.len} chars): keystroke to the frame after paint median ${perf.median.toFixed(1)} ms, p95 ${perf.p95.toFixed(1)} ms, max ${perf.max.toFixed(1)} ms; transcript updates while typing: ${perf.other}`);
  await clear();

  // 12. Drafts: one saved after its pause (to drafts.json, 0600), one typed right before the app quits (the quit flush).
  await type('a draft that waits for me');
  await sleep(1600);
  const saved = draftsFile()[`${server}/${image}`];
  if (saved !== 'a draft that waits for me') throw new Error('drafts.json ' + JSON.stringify(draftsFile()));
  const mode = fs.statSync(path.join(process.env.E2E_CLIENT_DIR, 'drafts.json')).mode & 0o777;
  if (mode !== 0o600) throw new Error('drafts.json mode ' + mode.toString(8));
  await open(long);
  await type('typed just before quitting');
  log('drafts: saved 1.3 s after typing (drafts.json 0600); one more typed just before quitting');
};
