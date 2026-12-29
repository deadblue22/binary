// Tool cards, Markdown and the file preview, for test/e2e/run.mjs (loaded by
// the main process through BINARY_ELECTRON_E2E). The sandbox's "tools"
// session (sandbox.mjs toolKinds) has one call of every tool and a Markdown
// answer linking to files in its folder. Nothing here reaches the system:
// Copy and external links are caught in this process (the real clipboard
// and browser are never used).

const fs = require('node:fs');
const path = require('node:path');
const { ipcMain, nativeTheme } = require('electron');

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
      if (Date.now() - t0 > ms) {
        await shot('tools-failed');
        throw new Error('timed out waiting for ' + what);
      }
      await sleep(50);
    }
  }
  async function click(selectorCode) {
    const r = await js(`const el = ${selectorCode}; if (!el) return null; const b = el.getBoundingClientRect(); return { x: Math.round(b.left + Math.min(b.width / 2, 40)), y: Math.round(b.top + b.height / 2) };`);
    if (!r) throw new Error('nothing to click: ' + selectorCode);
    wc.sendInputEvent({ type: 'mouseMove', x: r.x, y: r.y });
    wc.sendInputEvent({ type: 'mouseDown', x: r.x, y: r.y, button: 'left', clickCount: 1 });
    wc.sendInputEvent({ type: 'mouseUp', x: r.x, y: r.y, button: 'left', clickCount: 1 });
  }
  const key = (keyCode) => {
    wc.sendInputEvent({ type: 'keyDown', keyCode });
    wc.sendInputEvent({ type: 'keyUp', keyCode });
  };

  // Copy and external links stay in this process.
  let copied = null;
  const external = [];
  ipcMain.removeHandler('composer:copy');
  ipcMain.handle('composer:copy', (_e, text) => {
    copied = text;
  });
  ipcMain.removeHandler('links:open-external');
  ipcMain.handle('links:open-external', (_e, url) => {
    external.push(url);
  });

  // GitHub details from a fake reader (the server's own gh is a failing stub in the sandbox): never github.com, never gh.
  const ghCalls = [];
  ipcMain.removeHandler('github:issue');
  ipcMain.handle('github:issue', (_e, repository, number, pull) => {
    ghCalls.push(`${repository}#${number}${pull ? ' pull' : ''}`);
    if (repository !== 'octo/repo') return null;
    if (number === '34' && pull) return { title: 'Port the cards', kind: 'PR', status: 'merged', updatedAt: Date.now() - 60_000, author: 'octocat', head: 'wp-f', base: 'main', body: 'Cards, Markdown and the preview.' };
    if (number === '12' && !pull) return { title: 'Links in tables', kind: 'Issue', status: 'open', updatedAt: Date.now() - 3_600_000, author: 'octocat' };
    return null;
  });

  await until('server online', `return B.servers.value[0]?.status.kind === 'online'`);
  const id = process.env.E2E_TOOLS;
  await js(`B.select({ server: B.servers.value[0].view.id, session: ${JSON.stringify(id)} }); return 1`);
  await until('tools session open', `return B.selection.value?.session === ${JSON.stringify(id)} && B.session()?.loaded.value && B.transcript().count >= 18`);
  await sleep(300);

  // A byte count update must not restart the label's CSS animation.
  const continuous = await js(`return (async () => {
    const t = B.transcript();
    const tick = () => new Promise(resolve => requestAnimationFrame(resolve));
    const label = () => t.column.querySelector('.activity .shimmer');
    t.toBottom();
    t.stream('tool_use', '', 'Agent', 'test', 10);
    await tick();
    const animation = label()?.getAnimations()[0];
    t.stream('tool_use', '', 'Agent', 'test', 1053);
    await tick();
    const motion = matchMedia('(prefers-reduced-motion: no-preference) and (forced-colors: none)').matches;
    const ok = (motion ? animation?.animationName === 'text-sweep' && label()?.getAnimations()[0] === animation : !animation) &&
      t.column.querySelector('.activity .atext')?.textContent === 'Preparing Agent (1053 bytes)';
    t.endStream();
    await tick();
    return ok;
  })()`);
  if (!continuous) throw new Error('the preparing shimmer restarted or its byte count did not update');
  log('Preparing Agent: same animation across byte count updates');

  // Use the real selected row and the short activity label in both Primary palettes.
  const savedTheme = nativeTheme.themeSource;
  const savedStyle = await js(`const root = document.documentElement, style = root.dataset.style;
    root.dataset.style = 'primary';
    const ref = B.selection.value, s = B.list.node(ref.server, ref.session).s;
    B.list.upsert(ref.server, { ...s, subagentCount: 1 });
    B.listView().scrollTo(ref);
    B.scheduleList();
    B.transcript().setBusy(true, 'Thinking…');
    B.transcript().toBottom();
    return style`);
  for (const mode of ['light', 'dark']) {
    nativeTheme.themeSource = mode;
    await until('Primary ' + mode + ' activity', `return matchMedia('(prefers-color-scheme: ${mode})').matches &&
      document.querySelector('.lrow.selected .disc .k-chevron') && !!document.querySelector('.activity .shimmer')`);
    const colors = await js(`
      const label = document.querySelector('.activity .shimmer');
      const arrow = document.querySelector('.lrow.selected .disc svg');
      const animation = label.getAnimations()[0];
      if (animation) { animation.pause(); animation.currentTime = 765; }
      return {
        arrow: getComputedStyle(arrow).stroke, title: getComputedStyle(document.querySelector('.lrow.selected .title')).color,
        fill: getComputedStyle(label.parentElement).backgroundColor,
        gradient: getComputedStyle(label).backgroundImage,
        motion: matchMedia('(prefers-reduced-motion: no-preference) and (forced-colors: none)').matches,
      };`);
    log(mode, colors);
    if (colors.arrow !== colors.title || (mode === 'light') !== (colors.fill === 'rgba(0, 0, 0, 0)') ||
        (colors.motion && (mode === 'light') !== colors.gradient.includes('48%'))) throw new Error('activity or disclosure contrast');
    if (shots) {
      await js('return new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))');
      for (const [part, selector] of [['activity', '.activity .shimmer'], ['selection', '.lrow.selected']]) {
        const rect = await js(`const r = document.querySelector('${selector}').getBoundingClientRect();
          return { x: Math.max(0, Math.floor(r.x) - 18), y: Math.floor(r.y) - 10, width: Math.ceil(r.width) + 36, height: Math.ceil(r.height) + 20 }`);
        fs.writeFileSync(path.join(shots, part + '-' + mode + '.png'), (await wc.capturePage(rect)).toPNG());
      }
    }
  }
  nativeTheme.themeSource = savedTheme;
  await js(`document.documentElement.dataset.style = ${JSON.stringify(savedStyle)};
    const ref = B.selection.value, s = B.list.node(ref.server, ref.session).s;
    B.list.upsert(ref.server, { ...s, subagentCount: 0 });
    B.scheduleList();
    B.transcript().setBusy(false); return true`);

  const fades = await js(`return (async () => {
    const t = B.transcript();
    t.stream('text', 'Stable **bold** ');
    await t.settled();
    await new Promise(resolve => setTimeout(resolve, 220));
    t.stream('text', 'Stable **bold** 你好');
    await t.settled();
    const el = t.column.querySelector('.streaming');
    const batch = el.querySelector('.stream-fade');
    const motion = matchMedia('(prefers-reduced-motion: no-preference) and (forced-colors: none)').matches;
    const ok = batch?.textContent === '你好' && batch.getAnimations().length === Number(motion) && !el.querySelector('strong .stream-fade');
    t.stream('text', 'Stable **bold** 你好 World');
    await t.settled();
    const result = ok && el.textContent === 'Stable bold 你好 World' && el.querySelector('strong').textContent === 'bold';
    const thought = 'x'.repeat(610);
    t.stream('thinking', thought);
    await t.settled();
    t.stream('thinking', thought + '追加');
    await t.settled();
    const tail = t.column.querySelector('.ptail');
    const suffix = tail?.querySelector('.stream-fade')?.textContent;
    t.endStream();
    return result && suffix === '追加' && tail.textContent.length === 600;
  })()`);
  if (!fades) throw new Error('new text did not fade independently of earlier Markdown');
  log('stream: new suffix fades without replaying earlier Markdown');

  const group = `B.transcript().column.querySelector('.commands')`;
  await until('folded commands', `return ${group}?.textContent === 'Ran 3 commands, renamed chat' &&
    !B.transcript().column.querySelector('.command-row .tool') && !!B.transcript().items().find(r => r.meta.tool === 'Bash' && r.el?.querySelector('.st.err'))`);
  // At the live edge, a disclosure grows down from the same click target.
  await js('B.transcript().toBottom(); return B.transcript().settled()');
  await until('at latest', 'return B.transcript().atBottom && B.transcript().follow');
  const lastTool = `[...document.querySelectorAll('.row.tool:not(.card)')].at(-1)`;
  const header = `${lastTool}.querySelector('.hdr.line')`;
  const measureHeader = () => js(`const h=${header},t=B.transcript(); return {top:h.getBoundingClientRect().top,text:h.textContent,scroll:t.scroller.scrollTop,model:t.top,max:t.maxTop(),follow:t.follow}`);
  const anchor = await measureHeader();
  await click(header);
  await until('tool opened downwards', `return !!${lastTool}.querySelector('.cbody')`);
  const hasMotion = await js(`return matchMedia('(prefers-reduced-motion: no-preference)').matches`);
  const inMotion = `${lastTool}.getAnimations().some(a => a.effect.getKeyframes().some(k => k.clipPath))`;
  if (hasMotion) {
    const reversed = await js(`const a = ${lastTool}.getAnimations().find(a => a.effect.getKeyframes().some(k => k.clipPath));
      if (!a) return false;
      a.currentTime = 90;
      const h = ${header}, y = h.getBoundingClientRect().top;
      const opacity = Number(getComputedStyle(${lastTool}.querySelector('.cbody')).opacity);
      h.click();
      h.click();
      return opacity > 0 && opacity < 1 && ${lastTool}.getAnimations().includes(a) && Math.abs(y - ${anchor.top}) <= 1;`);
    if (!reversed) throw new Error('expected a reversible reveal with a stable header');
  }
  await until('tool animation settled', `return !(${inMotion}) && !!${lastTool}.querySelector('.cbody')`);
  await shot('tool-inline');
  const sameHeader = `const h=${header};return h.textContent === ${JSON.stringify(anchor.text)} && Math.abs(h.getBoundingClientRect().top - ${anchor.top}) <= 1`;
  if (!await js(sameHeader)) throw new Error('tool header moved or changed on open ' + JSON.stringify([anchor, await measureHeader()]));
  await click(header);
  if (hasMotion) await until('tool closing in place', `return ${inMotion} && Math.abs(${header}.getBoundingClientRect().top - ${anchor.top}) <= 1`);
  await until('same tool collapsed', `return !${lastTool}.querySelector('.cbody') && B.transcript().follow`);
  if (!await js(sameHeader)) throw new Error('tool header moved or changed on collapse');
  const groupY = await js(`return ${group}.getBoundingClientRect().top`);
  await shot('commands-folded');
  await click(group);
  await until('command group open', `return ${group}?.ariaExpanded === 'true' &&
    B.transcript().column.querySelectorAll('.command-row .tool').length === 4`);
  if (!await js(`return Math.abs(${group}.getBoundingClientRect().top - ${groupY}) <= 1`)) throw new Error('command header moved');
  await until('command animation settled', `return !${group}.closest('.row').getAnimations().length`);
  await shot('commands-open');
  await click(`B.transcript().column.querySelectorAll('.command-row .hdr.line')[1]`);
  await until('nested card', `return B.transcript().column.querySelector('.command-row .cbody')?.textContent.includes('clean')`);
  await click(group);
  await until('folded with card', `return ${group}?.ariaExpanded === 'false' && !B.transcript().column.querySelector('.command-row .tool')`);
  await js(`const t = B.transcript(); return t.jump(t.items().find(r => r.meta.tool === 'run_command').meta.id, { open: true })`);
  await until('jump inside a folded group', `return [...B.transcript().column.querySelectorAll('.command-row .cbody')].some(el => el.textContent.includes('v22'))`);
  log('commands: folded, opened a nested tool, folded again and revealed a hidden hit');

  // 1. Every tool card: open each row, bring it into view, read its card.
  const want = {
    Bash: (c) => c.box[0] === '$ npm test' && c.title === 'Bash' && c.summary === 'Run the tests',
    Read: (c) => c.path === 'notes.md' && c.box.length === 0,
    Write: (c) => c.path === 'out.txt' && c.tints.includes('success') && c.box[0] === 'written content',
    Edit: (c) => c.box[0] === '- old line' && c.box[1] === '+ new line' && c.tints.join() === 'danger,success',
    MultiEdit: (c) => c.diffs === 2,
    NotebookEdit: (c) => c.box[0].includes('"new_source" : "print(1)"'),
    Grep: (c) => c.box[0].includes('"pattern" : "TODO"') && c.mono,
    Glob: (c) => c.box[0].includes('"pattern" : "**/*.md"'),
    WebFetch: (c) => c.box[0].includes('"url" : "https://example.com/page"'),
    WebSearch: (c) => c.box[0].includes('"query" : "binary electron"'),
    Task: (c) => c.label === 'SUBAGENT: EXPLORE' && c.md.includes('<strong>the parser</strong>'),
    Skill: (c) => c.box[0].includes('"skill" : "pdf"'),
    AskUserQuestion: (c) => c.chip === 'Lib' && c.answer === 'Preact' && c.options === 2,
    ExitPlanMode: (c) => c.md.includes('<h3 class="h3">Plan</h3>'),
    get_issue: (c) => c.box[0].includes('"issue_number" : 1') && c.icon.includes('puzzlepiece'),
    SomethingElse: (c) => c.error && c.result === 'Failed badly' && c.stroke && c.icon.includes('wrench'),
  };
  const ids = await js(`return B.transcript().items().filter((r) => r.meta.k === 3 && !r.meta.card && !r.group && !(r.meta.tool === 'Bash' && r.meta.status === 1)).map((r) => r.meta.id)`);
  if (ids.length !== Object.keys(want).length) throw new Error(`tool rows: ${ids.length}`);
  const seen = [];
  for (const rid of ids) {
    await js(`const t = B.transcript(); const r = t.rowById(${JSON.stringify(rid)}); t.center(r); return 1`);
    await until('row in view', `const r = B.transcript().rowById(${JSON.stringify(rid)}); return !!r.el && r.el.getBoundingClientRect().top >= 0`);
    await sleep(150);
    await click(`B.transcript().rowById(${JSON.stringify(rid)}).el.querySelector('.hdr')`);
    await sleep(300);
    // A click that landed while the view still moved: open it through the transcript.
    await js(`const t = B.transcript(); const r = t.rowById(${JSON.stringify(rid)}); if (!r.expanded) t.toggle(r, true); return 1`);
    await until('card opened', `const r = B.transcript().rowById(${JSON.stringify(rid)}); return r.expanded && r.el && !!r.el.querySelector('.cbody') && Math.abs(r.el.getBoundingClientRect().height - r.h) < 0.5`);
    const c = await js(`const el = B.transcript().rowById(${JSON.stringify(rid)}).el;
      const q = (s) => el.querySelector(s);
      return {
        title: q('.nm')?.textContent, summary: q('.hdr.line')?.textContent.slice(q('.nm').textContent.length).trim(),
        mono: el.classList.contains('mono'), icon: q('.hdr .ti')?.className ?? '',
        box: [...el.querySelectorAll('.detail pre.box')].filter((b) => !b.closest('.dresult')).map((b) => b.textContent),
        tints: [...el.querySelectorAll('.detail pre.box')].filter((b) => !b.closest('.dresult')).map((b) => b.classList.contains('danger') ? 'danger' : b.classList.contains('success') ? 'success' : 'plain'),
        path: q('.dpath')?.textContent, diffs: el.querySelectorAll('.diff').length, label: (() => { const l = [...el.querySelectorAll('.detail .dlabel')].find((x) => !x.closest('.dresult')); return l ? getComputedStyle(l).textTransform === 'uppercase' && l.textContent.toUpperCase() : null; })(),
        md: q('.detail .md')?.innerHTML ?? '', chip: q('.qhead .k-chip-text')?.textContent, answer: q('.qanswer')?.textContent, options: el.querySelectorAll('.qopt').length,
        error: !!q('.dresult .dlabel.err'), result: q('.dresult pre')?.textContent, stroke: el.classList.contains('err'),
      };`);
    const name = c.title;
    const ok = want[name];
    if (!ok || !ok(c)) throw new Error(`card ${name}: ${JSON.stringify(c)}`);
    seen.push(name);
  }
  log(`tool cards: ${seen.join(', ')}`);

  // The inspector's GitHub references card: both references, through the fake reader, and the hover card.
  await until('GitHub card', `const rows = [...document.querySelectorAll('.gh-row')]; return rows.length === 2 && rows.every((r) => !/Loading/.test(r.textContent))`, 30000);
  const gh = await js(`return { head: [...document.querySelectorAll('.icard-title')].map((e) => e.textContent), rows: [...document.querySelectorAll('.gh-row')].map((r) => r.querySelector('.gh-num').textContent + ' ' + r.querySelector('.gh-title').textContent), svg: !!document.querySelector('.gh-row .gh-icon svg') }`);
  if (!gh.head.includes('Issues and PRs') || gh.rows.join('|') !== '#12 Links in tables|#34 Port the cards' || !gh.svg) throw new Error('GitHub card ' + JSON.stringify(gh) + ' calls ' + ghCalls.join(', '));
  const rowPos = await js(`const b = [...document.querySelectorAll('.gh-row')][1].getBoundingClientRect(); return { x: Math.round(b.left + 20), y: Math.round(b.top + b.height / 2) }`);
  wc.sendInputEvent({ type: 'mouseMove', x: rowPos.x, y: rowPos.y });
  await until('hover card', `const c = document.querySelector('.gh-card'); return c && /Merged/.test(c.textContent) && /wp-f → main/.test(c.textContent)`);
  wc.sendInputEvent({ type: 'mouseMove', x: 5, y: 300 });
  log(`GitHub references: ${gh.rows.join(', ')} (fake reader: ${ghCalls.join(', ')}), hover card`);
  await shot('tools-cards');

  // 2. The subagent link: once the session's subagent list knows it, the open Task card gains its button, which opens it.
  const taskId = ids[seen.indexOf('Task')];
  await js(`const t = B.transcript(); t.center(t.rowById(${JSON.stringify(taskId)})); return 1`);
  await until('task card in view', `const r = B.transcript().rowById(${JSON.stringify(taskId)}); return !!r.el`);
  if (await js(`return !!B.transcript().rowById(${JSON.stringify(taskId)}).el.querySelector('[data-act=subagent]')`)) throw new Error('subagent button before the list');
  // The inspector's store (state/subagents.ts) gets the session's list; a load from the server may replace it, so set it until the button shows.
  const setList = `B.list.setSubagents(B.servers.value[0].view.id, ${JSON.stringify(id)}, [{ id: 'agent-x', title: 'Explore the code', entries: 3 }], new Date().toISOString()); B.scheduleList(); return 1`;
  for (let i = 0; i < 40; i++) {
    await js(setList);
    await sleep(100);
    if (await js(`return !!B.transcript().rowById(${JSON.stringify(taskId)}).el?.querySelector('[data-act=subagent]')`)) break;
  }
  await until('subagent button', `const r = B.transcript().rowById(${JSON.stringify(taskId)}); return !!r.el?.querySelector('[data-act=subagent]') && Math.abs(r.el.getBoundingClientRect().height - r.h) < 0.5`);
  await click(`B.transcript().rowById(${JSON.stringify(taskId)}).el.querySelector('[data-act=subagent]')`);
  await until('subagent opened', `return B.selection.value?.agent === 'agent-x' && B.selection.value.session === ${JSON.stringify(id)}`);
  await js(`B.select({ server: B.servers.value[0].view.id, session: ${JSON.stringify(id)} }); return 1`);
  await until('session shown again', `return !B.selection.value?.agent && B.session()?.loaded.value && B.transcript().count >= 18`);
  await sleep(300);
  log('subagent link: the button appears with the list and opens agent-x');

  // 3. Markdown: the code block's Copy.
  const mdRow = `B.transcript().items().find((r) => r.meta.k === 1 && /Results/.test(B.transcript().body(r)))`;
  await js(`const t = B.transcript(); t.center(${mdRow}); return 1`);
  await until('markdown row', `const r = ${mdRow}; return !!r.el && !!r.el.querySelector('.code .md-copy')`);
  const blocks = await js(`const el = (${mdRow}).el; return { h2: !!el.querySelector('h2.h2'), tasks: el.querySelectorAll('.li.wide').length, done: el.querySelectorAll('.li.done').length, quote: !!el.querySelector('blockquote a'), table: el.querySelectorAll('.tbl tr').length, lang: el.querySelector('.code .lang')?.textContent, next: el.querySelector('.code + .flow .li .lt code')?.textContent }`);
  if (!blocks.h2 || blocks.tasks !== 2 || blocks.done !== 1 || !blocks.quote || blocks.table !== 3 || blocks.lang !== 'bash' || blocks.next !== 'results') throw new Error('markdown blocks ' + JSON.stringify(blocks));
  if (!await js(`return (${mdRow}).el.querySelector('.browser-complete')?.textContent === 'Checked browser output'`))
    throw new Error('browser completion not rendered');
  await shot('tools-markdown');
  // The row may still settle after centering: click again until the copy lands.
  for (let i = 0; i < 10 && copied === null; i++) {
    await sleep(200);
    await click(`(${mdRow}).el.querySelector('.md-copy')`);
    await sleep(300);
  }
  await until('copied label', `return (${mdRow}).el.querySelector('.md-copy .cl').textContent === 'Copied'`);
  if (copied !== 'echo one \\\n  --first\n\necho two') throw new Error('copied ' + JSON.stringify(copied));
  await until('Copy again after 1.2 s', `return (${mdRow}).el.querySelector('.md-copy .cl').textContent === 'Copy'`, 3000);
  log('code block: Copy put the raw code on the clipboard, "Copied" for 1.2 s');

  // 4. A file link: the preview sheet with the HTML page and its relative assets, isolated from the app.
  const link = (href) => `[...(${mdRow}).el.querySelectorAll('a')].find((a) => a.getAttribute('href') === ${JSON.stringify(href)})`;
  await click(link('site/index.html'));
  await until('preview sheet', `return document.querySelector('.file-preview .fp-name')?.textContent === 'index.html' && !!document.querySelector('.file-preview iframe')`);
  const head = await js(`const s = document.querySelector('.file-preview'); return { path: s.querySelector('.fp-path').textContent, buttons: [...s.querySelectorAll('.fp-head button')].map((b) => b.textContent), sandbox: s.querySelector('iframe').getAttribute('sandbox'), src: s.querySelector('iframe').src }`);
  if (head.path !== 'site/index.html' || head.buttons.join('|') !== 'Open in Default App|Show in Finder|Close' || head.sandbox !== 'allow-scripts' || !/^binary-file:\/\/[a-f0-9]+-c\/site\/index\.html$/.test(head.src)) throw new Error('preview header ' + JSON.stringify(head));
  let probe = null;
  for (let i = 0; i < 200 && !probe; i++) {
    const frame = wc.mainFrame.framesInSubtree.find((f) => f.url.startsWith('binary-file:'));
    if (frame) probe = await frame.executeJavaScript('window.__probe ? JSON.stringify(window.__probe) : null').catch(() => null);
    if (!probe) await sleep(50);
  }
  if (!probe) throw new Error('the previewed page did not run');
  const p = JSON.parse(probe);
  if (p.css !== 'rgb(1, 2, 3)' || p.img !== true) throw new Error('relative assets not loaded: ' + probe);
  if (p.origin !== 'null' || p.parent !== 'blocked' || p.parentBridge !== 'blocked' || p.ownBridge !== 'undefined') throw new Error('preview not isolated: ' + probe);
  if (p.net !== 'blocked') throw new Error('preview reached the network: ' + probe);
  // The page has no network access either (its CSP), and the token never reached it.
  await sleep(600);
  await shot('tools-preview');
  await click(`[...document.querySelectorAll('.file-preview .fp-head button')].find((b) => b.textContent === 'Close')`);
  await until('preview closed', `return !document.querySelector('.file-preview')`);
  log('file preview: index.html with its stylesheet and image; sandboxed (opaque origin, no parent, no bridge), no network');

  // 5. A link in a quote (Markdown as plain text), one in a table (a missing file), a Word file, a web link.
  const originalTheme = nativeTheme.themeSource;
  await click(`(${mdRow}).el.querySelector('blockquote a')`);
  await until('notes preview', `return document.querySelector('.file-preview .fp-text')?.textContent.includes('Some **markdown** source.')`);
  for (const mode of ['light', 'dark']) {
    nativeTheme.themeSource = mode;
    await until(mode + ' mode', `return matchMedia('(prefers-color-scheme: ${mode})').matches`);
    const { text, bg, title } = await js(`
      const style = (cls) => getComputedStyle(document.querySelector('.file-preview ' + cls));
      return { text: style('.fp-text').color, bg: style('.fp-body').backgroundColor, title: style('.fp-name').color };
    `);
    await shot('tools-notes-' + mode);
    log(mode, text, bg);
    if (text === bg || text !== title) throw new Error('Wrong Markdown preview colors in ' + mode);
  }
  key('Escape');
  await until('preview closed by Esc', `return !document.querySelector('.file-preview')`);
  nativeTheme.themeSource = originalTheme;
  await click(link('missing.txt'));
  await until('missing file', `const s = document.querySelector('.file-preview'); return s && s.querySelector('.fp-fail-title')?.textContent === "Couldn't open the file" && /no such file|not found/i.test(s.querySelector('.fp-fail-text').textContent)`);
  key('Escape');
  await until('closed', `return !document.querySelector('.file-preview')`);
  await click(link('report.docx'));
  await until('docx not shown', `const s = document.querySelector('.file-preview'); return s && s.querySelector('.fp-fail-title')?.textContent === "Couldn't open the file" && s.querySelector('.fp-fail-text')?.textContent === "This kind of file can't be shown here." && !s.querySelector('iframe')`);
  key('Escape');
  await until('closed', `return !document.querySelector('.file-preview')`);
  await click(link('https://example.com/web'));
  const t0 = Date.now();
  while (!external.length && Date.now() - t0 < 5000) await sleep(50);
  if (external[0] !== 'https://example.com/web') throw new Error('external link ' + JSON.stringify(external));
  await click(link('https://example.com/raw?a=1&b=2'));
  for (let i = 0; i < 100 && external.length < 2; i++) await sleep(50);
  if (external[1] !== 'https://example.com/raw?a=1&b=2') throw new Error('bare web link ' + JSON.stringify(external));
  log('links: quote (Markdown as text), table (missing file), Word file (not shown), web link (to the system)');
};
