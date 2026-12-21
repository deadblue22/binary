// The performance overlay (View → Show Performance, renderer/app/performance-hud.ts
// and src/main/performance-hud.ts) for test/e2e/run.mjs (E2E_ONLY=perf runs
// it alone). Turns it on with ⌥⌘P (Ctrl+Alt+P elsewhere) over the long
// transcript and checks:
//   - appearance.json keeps performanceHUD, the View menu item is checked;
//   - the four lines and plausible values (FPS against the display's rate,
//     Main 0–100 %, Memory in MB), the Frame line's danger color after a
//     stalled frame;
//   - the panel's place (10 px inside the transcript's top right corner,
//     below the find bar while that shows, the same corner with no session)
//     and look (1 px border, translucent surface, ignores the pointer);
//   - clicks, hover and the wheel go through it to the transcript;
//   - off (the menu item): the panel, its frame loop and the main process's
//     readings are gone.
// It also measures the overlay's cost: the renderer main thread's CPU time
// per second (ps -M, as the overlay's Main) idle and while the transcript
// scrolls, with it off and on. Prints one JSON line (E2E_PERF_OUT writes it
// to a file too).

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { Menu, screen } = require('electron');

exports.run = async ({ win, evaluate }) => {
  const wc = win.webContents;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const log = (...a) => console.log('[e2e perf]', ...a);
  const js = (code) => evaluate(`(() => { const B = window.__binary; ${code} })()`);
  async function until(what, fn, ms = 15000) {
    const t0 = Date.now();
    for (;;) {
      const v = await fn();
      if (v) return v;
      if (Date.now() - t0 > ms) throw new Error('timed out waiting for ' + what);
      await sleep(50);
    }
  }
  const page = (what, code, ms) => until(what, () => js(code), ms);
  const check = (ok, what, detail) => {
    if (!ok) throw new Error(what + (detail === undefined ? '' : ': ' + JSON.stringify(detail)));
  };
  const readJson = (f) => {
    try {
      return JSON.parse(fs.readFileSync(path.join(process.env.E2E_CLIENT_DIR, f), 'utf8'));
    } catch {
      return undefined;
    }
  };
  const item = () => Menu.getApplicationMenu().getMenuItemById('action:performanceHUD');
  const cmd = process.platform === 'darwin' ? 'meta' : 'control';
  const press = (keyCode, modifiers) => {
    wc.sendInputEvent({ type: 'keyDown', keyCode, modifiers });
    wc.sendInputEvent({ type: 'keyUp', keyCode, modifiers });
  };
  const hudShown = () => js(`return !!document.querySelector('.perf-hud')`);
  const lines = () => js(`return [...document.querySelectorAll('.perf-hud .perf-line')].map((l) => ({ label: l.querySelector('.perf-label').textContent, value: l.querySelector('.perf-text').textContent, cls: l.className, color: getComputedStyle(l).color }))`);
  /** The renderer main thread's CPU time, ms (ps -M: its first thread). */
  const rendererCpuMs = () => {
    if (process.platform !== 'darwin') return null;
    const out = execFileSync('/bin/ps', ['-M', '-o', 'utime=,stime=', '-p', String(wc.getOSProcessId())]).toString();
    const t = (s) => s.split(':').reduce((a, p) => a * 60 + Number(p), 0) * 1000;
    for (const line of out.split('\n')) {
      const p = line.trim().split(/\s+/);
      if (p.length > 2 && /^\d+:\d+\.\d+$/.test(p[p.length - 1]) && /^\d+:\d+\.\d+$/.test(p[p.length - 2])) return t(p[p.length - 2]) + t(p[p.length - 1]);
    }
    return null;
  };
  const out = {};

  // Open the long session, and older pages until it is a few views tall.
  const long = process.env.E2E_LONG;
  const sid = await page('the long session listed', `const s = B.servers.value.find((x) => B.list.server(x.view.id)?.nodes.has(${JSON.stringify(long)})); return s && s.view.id`, 30000);
  await js(`B.select({ server: ${JSON.stringify(sid)}, session: ${JSON.stringify(long)} }); return 1`);
  await page('long transcript', `const t = B.transcript(); return t && B.selection.value?.session === ${JSON.stringify(long)} && B.session()?.loaded.value && t.count > 0`, 30000);
  for (let i = 0; i < 20 && (await js(`const t = B.transcript(); return t.maxTop() < t.vh * 8 && t.hasMore`)); i++) {
    const n = await js(`const t = B.transcript(); t.scroller.scrollTop = 0; return t.count`);
    await page('an older page', `return B.transcript().count > ${n}`, 10000);
    await sleep(150);
  }
  await js(`B.transcript().toBottom(); return 1`);
  await sleep(500);

  // 1. Off at first: nothing of it in the page, the menu item unchecked.
  check(!(await hudShown()), 'no overlay before it is turned on');
  check(item() && item().type === 'checkbox' && !item().checked && item().enabled, 'Show Performance in the View menu, unchecked', item() && { type: item().type, checked: item().checked });
  check(readJson('appearance.json')?.performanceHUD !== true, 'performanceHUD off at first');
  const accel = process.platform === 'darwin' ? 'Command+Alt+P' : 'Control+Alt+P';
  check(item().accelerator === accel, 'the menu shows ⌥⌘P', item().accelerator);

  // Idle and scrolling cost with it off (the renderer main thread's CPU time per second).
  const idleCost = async () => {
    await sleep(500);
    const a = rendererCpuMs();
    const t0 = performance.now();
    await sleep(5000);
    const b = rendererCpuMs();
    return a == null || b == null ? null : Math.round(((b - a) / (performance.now() - t0)) * 1000);
  };
  /** Scrolls the transcript by 3000 px/s through the virtualizer for 5 s, up from the end. */
  const scrollCost = async () => {
    await js(`B.transcript().toBottom(); return 1`);
    await sleep(500);
    await js(`
      const t = B.transcript();
      t.follow = false;
      let start = t.top, t0 = null;
      t.onShift = (d) => (start += d);
      window.__scrolling = true;
      const step = (ts) => {
        if (t0 == null) t0 = ts;
        const want = Math.max(0, start - (3000 * (ts - t0)) / 1000);
        t.scroller.scrollTop = want;
        if (ts - t0 < 5000) requestAnimationFrame(step); else { window.__scrolling = false; t.onShift = null; }
      };
      requestAnimationFrame(step);
      return 1`);
    const a = rendererCpuMs();
    const t0 = performance.now();
    await page('the scroll to end', `return !window.__scrolling`, 15000);
    const b = rendererCpuMs();
    return a == null || b == null ? null : Math.round(((b - a) / (performance.now() - t0)) * 1000);
  };
  out.offIdleMsPerS = await idleCost();
  out.offScrollMsPerS = await scrollCost();

  // 2. ⌥⌘P turns it on: saved, the menu item checked, the panel and its four lines.
  await js(`B.transcript().toBottom(); return 1`);
  await sleep(300);
  press('P', [cmd, 'alt']);
  await page('the overlay shown', `return !!document.querySelector('.perf-hud')`, 5000);
  // Dashes until the first whole second.
  const first = await lines();
  check(first.every((x) => x.value === '–'), 'values are dashes in the first second', first);
  const size0 = await page('the panel measured', `const h = document.querySelector('.perf-hud.sized'); return h && [h.offsetWidth, h.offsetHeight].join('x')`, 3000);
  await until('performanceHUD saved', () => readJson('appearance.json')?.performanceHUD === true);
  await until('menu item checked', () => item().checked);
  check(item().checked && Object.keys(readJson('appearance.json')).sort().join() === 'fontSize,inspector,language,mode,performanceHUD,style,wheelGlide', 'appearance.json keys', readJson('appearance.json'));
  const hz = Math.round(screen.getDisplayMatching(win.getBounds()).displayFrequency);
  await sleep(2600);
  let l = await lines();
  out.shown = l.map((x) => `${x.label} ${x.value}`);
  log('shown:', out.shown.join(' | '));
  check(l.map((x) => x.label).join() === 'FPS,Frame,Main,Memory', 'the four labels', l);
  const fps = l[0].value.match(/^(\d+) \/ (\d+)$/);
  check(fps && Number(fps[2]) === hz, 'FPS against the display rate', { value: l[0].value, hz });
  // The keep-awake animation: an idle window delivers (nearly) every refresh.
  check(Number(fps[1]) >= hz * 0.8 && Number(fps[1]) <= hz, 'idle FPS near the refresh rate', l[0].value);
  check(/^\d+\.\d ms · \d+ dropped$/.test(l[1].value), 'Frame line', l[1].value);
  const main = l[2].value.match(/^(\d+)%$/);
  check(main && Number(main[1]) >= 0 && Number(main[1]) <= 100, 'Main line', l[2].value);
  const mem = l[3].value.match(/^(\d+) MB$/);
  check(mem && Number(mem[1]) > 50 && Number(mem[1]) < 20000, 'Memory line', l[3].value);
  // The memory of every process together (app.getAppMetrics lists them): more than the renderer's alone.
  out.processes = require('electron').app.getAppMetrics().map((m) => m.type);

  // Look: translucent surface, 1 px border, the theme's control radius, monospaced digits; ignores the pointer.
  const look = await js(`
    const h = document.querySelector('.perf-hud'), s = getComputedStyle(h);
    return { pe: s.pointerEvents, bw: s.borderTopWidth, radius: s.borderTopLeftRadius, bg: s.backgroundColor, font: s.fontFamily, num: s.fontVariantNumeric, contain: s.contain, vis: s.visibility,
      size: [h.offsetWidth, h.offsetHeight].join('x'),
      corner: getComputedStyle(document.documentElement).getPropertyValue('--control-corner').trim(), keep: getComputedStyle(h.querySelector('.perf-keepawake')).animationName }`);
  // The panel keeps the size it had with dashes: the value column is as wide as "00.0 ms · 00 dropped".
  check(look.pe === 'none' && look.bw === '1px' && look.radius === look.corner && /rgba|color\(/.test(look.bg) && look.num.includes('tabular-nums') && look.contain === 'strict' && look.keep === 'perf-keepawake' && look.size === size0, 'the panel\'s look', { look, size0 });

  // 3. Place: 10 px inside the transcript's viewport's top right corner; not over "Latest".
  const geo = () => js(`
    const h = document.querySelector('.perf-hud').getBoundingClientRect(), v = B.transcript().scroller.getBoundingClientRect();
    const l = document.querySelector('.transcript-pane .latest').getBoundingClientRect();
    return { dt: h.top - v.top, dr: v.right - h.right, h: { x: h.left, y: h.top, w: h.width, hh: h.height }, latestOverlap: !(l.bottom <= h.top || l.top >= h.bottom || l.right <= h.left || l.left >= h.right) && l.width > 0 }`);
  let g = await geo();
  check(Math.abs(g.dt - 10) < 1 && Math.abs(g.dr - 10) < 1 && !g.latestOverlap, 'the panel 10 px inside the transcript\'s top right corner', g);
  await js(`B.runAction('find'); return 1`);
  await page('find bar open', `const f = document.querySelector('.find-bar'); return f && !f.hidden && f.getBoundingClientRect().height > 0`);
  await sleep(200);
  const gFind = await geo();
  const findH = await js(`return document.querySelector('.find-bar').getBoundingClientRect().height`);
  check(Math.abs(gFind.dt - 10) < 1 && Math.abs(gFind.dr - 10) < 1 && gFind.h.y > g.h.y + findH - 1, 'below the find bar while it shows', { gFind, findH });
  await js(`B.pane().find.close(); return 1`);
  await sleep(200);
  g = await geo();
  check(Math.abs(g.dt - 10) < 1, 'back up when the find bar closes', g);

  // 4. Clicks, hover and the wheel go through to the transcript.
  const cx = Math.round(g.h.x + g.h.w / 2);
  const cy = Math.round(g.h.y + g.h.hh / 2);
  const under = await js(`const e = document.elementFromPoint(${cx}, ${cy}); return { inHud: !!e.closest('.perf-hud'), inTranscript: !!e.closest('.transcript') }`);
  check(!under.inHud && under.inTranscript, 'hit testing passes through the panel to the transcript', under);
  await js(`window.__clicks = []; B.transcript().scroller.addEventListener('click', (e) => window.__clicks.push(e.target.closest('.transcript') ? 'transcript' : 'other'), { capture: true }); window.__hover = 0; B.transcript().scroller.addEventListener('mousemove', () => window.__hover++, { capture: true }); return 1`);
  wc.sendInputEvent({ type: 'mouseMove', x: cx, y: cy });
  wc.sendInputEvent({ type: 'mouseDown', x: cx, y: cy, button: 'left', clickCount: 1 });
  wc.sendInputEvent({ type: 'mouseUp', x: cx, y: cy, button: 'left', clickCount: 1 });
  await page('the click reached the transcript', `return window.__clicks.length === 1 && window.__clicks[0] === 'transcript' && window.__hover > 0`, 3000);
  const top0 = await js(`return B.transcript().scroller.scrollTop`);
  for (let i = 0; i < 3; i++) {
    wc.sendInputEvent({ type: 'mouseWheel', x: cx, y: cy, deltaX: 0, deltaY: 40, wheelTicksX: 0, wheelTicksY: 1, hasPreciseScrollingDeltas: false, canScroll: true });
    await sleep(60);
  }
  await page('the wheel over the panel scrolled the transcript', `return B.transcript().scroller.scrollTop < ${top0} - 20`, 3000);
  log('clicks, hover and the wheel pass through; placed 10 px inside the viewport, below the find bar while it shows');

  // 5. A stalled frame: the Frame line turns the danger color (longest over 4 periods) within the next update.
  await js(`B.transcript().toBottom(); return 1`);
  await sleep(1500);
  await js(`requestAnimationFrame(() => { const t = performance.now(); while (performance.now() - t < 200); }); return 1`);
  await page('Frame line in the danger color', `const l = document.querySelectorAll('.perf-hud .perf-line')[1]; return l.classList.contains('danger')`, 3000);
  l = await lines();
  const danger = await js(`const d = document.createElement('div'); d.style.color = 'var(--danger)'; document.body.appendChild(d); const c = getComputedStyle(d).color; d.remove(); return c`);
  check(l[1].color === danger && Number(l[1].value.match(/^([\d.]+) ms/)[1]) >= 200, 'danger color after a 200 ms frame', { line: l[1], danger });
  await page('Frame line back to muted after a calm second', `const l = document.querySelectorAll('.perf-hud .perf-line')[1]; return l.className === 'perf-line'`, 5000);
  log('Frame line: danger after a 200 ms frame, muted again a second later');

  // 6. No session: the same corner of the detail area, below the toolbar.
  await js(`B.select(null); return 1`);
  await page('no session', `return !B.selection.value`);
  await sleep(300);
  const empty = await js(`
    const h = document.querySelector('.perf-hud'), d = document.querySelector('.detail').getBoundingClientRect(), r = h.getBoundingClientRect();
    const bar = document.querySelector('.detail > .toolbar').getBoundingClientRect();
    const e = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return { visible: getComputedStyle(h).visibility === 'visible' && r.width > 0, dt: r.top - bar.bottom, dr: d.right - r.right, through: !e.closest('.perf-hud') }`);
  check(empty.visible && Math.abs(empty.dt - 10) < 1 && Math.abs(empty.dr - 10) < 1 && empty.through, 'with no session: the detail\'s corner, 10 px under the toolbar', empty);
  // The new-session screen: the overlay stays over it, in the same corner.
  await js(`B.runAction('newSession'); return 1`);
  await page('new-session screen', `return !!document.querySelector('.new-session')`);
  await sleep(300);
  const ns = await js(`
    const h = document.querySelector('.perf-hud'), r = h.getBoundingClientRect(), d = document.querySelector('.detail').getBoundingClientRect();
    const z = (e) => Number(getComputedStyle(e).zIndex) || 0;
    return { visible: getComputedStyle(h).visibility === 'visible' && r.width > 0, dr: d.right - r.right, above: z(h) > z(document.querySelector('.new-session')) }`);
  check(ns.visible && Math.abs(ns.dr - 10) < 1 && ns.above, 'over the new-session screen', ns);
  await js(`B.select({ server: ${JSON.stringify(sid)}, session: ${JSON.stringify(long)} }); return 1`);
  await page('long transcript again', `return B.session()?.loaded.value && B.transcript().count > 0`, 30000);
  await js(`B.transcript().toBottom(); return 1`);

  // Cost with it on.
  out.onIdleMsPerS = await idleCost();
  out.onIdleShown = (await lines()).map((x) => `${x.label} ${x.value}`);
  out.onScrollMsPerS = await scrollCost();
  out.onScrollShown = (await lines()).map((x) => `${x.label} ${x.value}`);

  // 7. Off by the menu: the panel and its frame loop go, the main process stops sending.
  await js(`window.__samples = 0; window.__offSamples = window.binary.onPerformanceSample(() => window.__samples++); return 1`);
  await sleep(1200);
  check((await js(`return window.__samples`)) >= 2, 'samples arrive twice a second while on');
  item().click();
  await page('the overlay gone', `return !document.querySelector('.perf-hud') && !document.querySelector('.perf-keepawake')`, 5000);
  await until('performanceHUD off in the file', () => readJson('appearance.json')?.performanceHUD === false);
  check(!item().checked, 'menu item unchecked');
  await js(`window.__samples = 0; return 1`);
  await sleep(1500);
  check((await js(`window.__offSamples(); return window.__samples`)) === 0, 'no samples once off');
  log('off from the menu: panel, keep-awake and readings gone; unchecked; saved');

  log(JSON.stringify(out));
  if (process.env.E2E_PERF_OUT) fs.writeFileSync(process.env.E2E_PERF_OUT, JSON.stringify(out, null, 2) + '\n');
};
