// The mouse wheel glide (renderer/transcript/glide.ts), measured on the long
// transcript, for test/e2e/run.mjs (E2E_ONLY=glide runs it alone).
//
// Wheel notches are synthesized as macOS delivers a plain wheel's
// (webContents.sendInputEvent: 40 px, one whole tick, no precise deltas); a
// trackpad-like gesture with CDP Input.synthesizeScrollGesture (precise pixel
// deltas in one sequence with phases, as a trackpad's). The page records the
// position it shows every frame (the scroll offset minus the column's
// transform), and the main process every frame the compositor presents
// (beginFrameSubscription), so a stalled main thread shows as frames that
// still move. The setting is switched through the main process's store, as
// Settings does. Prints one JSON line of measurements (E2E_GLIDE_OUT writes
// it to a file too) and fails on what must hold:
//   - on: a notch travels 2.5 × Chromium's step, in about 0.2 s, easing out;
//     notches in a burst add up; no frame shows a blank or a jump;
//   - a busy main thread does not stall a glide (presented frames keep moving);
//   - a burst toward older history while pages arrive keeps the rows in place;
//   - off: Chromium's own step (as before); the listener is gone;
//   - a trackpad gesture scrolls the same with the setting on and off, only its
//     first event is cancelable, and none is prevented;
//   - a vertical turn over a code block that scrolls sideways moves the transcript;
//   - a jump during a glide ends it.

const fs = require('node:fs');

exports.run = async ({ win, evaluate, appearance }) => {
  const wc = win.webContents;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const log = (...a) => console.log('[e2e glide]', ...a);
  const js = (code) => evaluate(`(() => { const B = window.__binary; ${code} })()`);
  async function until(what, code, ms = 15000) {
    const t0 = Date.now();
    for (;;) {
      const v = await js(code);
      if (v) return v;
      if (Date.now() - t0 > ms) {
        const state = await js(`const t = B.transcript(); return { sel: B.selection.value, count: t && t.count, loaded: B.session()?.loaded.value }`);
        throw new Error('timed out waiting for ' + what + ' ' + JSON.stringify(state));
      }
      await sleep(50);
    }
  }
  const check = (ok, what, detail) => {
    if (!ok) throw new Error(what + (detail === undefined ? '' : ': ' + JSON.stringify(detail)));
  };
  const r1 = (x) => Math.round(x * 10) / 10;
  const out = {};

  // Open the long session.
  const long = process.env.E2E_LONG;
  // By selection (earlier runs on this settings folder may have folded or filtered the list); the server that lists it.
  const sid = await until('the long session listed', `const s = B.servers.value.find((x) => B.list.server(x.view.id)?.nodes.has(${JSON.stringify(long)})); return s && s.view.id`, 30000);
  await js(`B.select({ server: ${JSON.stringify(sid)}, session: ${JSON.stringify(long)} }); return 1`);
  await until('long transcript', `const t = B.transcript(); return t && B.selection.value?.session === ${JSON.stringify(long)} && B.session()?.loaded.value && t.count > 0`, 30000);
  // Older pages until the transcript is a dozen views tall.
  for (let i = 0; i < 30 && (await js(`const t = B.transcript(); return t.maxTop() < t.vh * 12 && t.hasMore`)); i++) {
    const n = await js(`const t = B.transcript(); t.scroller.scrollTop = 0; return t.count`);
    await until('an older page', `return B.transcript().count > ${n}`, 10000);
    await sleep(150);
  }
  await sleep(800);

  // The page's recorder: per frame, the shown offset, the scroll offset, and whether every row in view is mounted.
  await js(`
    const t = B.transcript();
    const col = t.column;
    const shift = () => { const m = getComputedStyle(col).transform; return m === 'none' ? 0 : new DOMMatrixReadOnly(m).m42; };
    window.__g = { frames: [], wheels: [], rec: false, shift };
    const g = window.__g;
    window.addEventListener('wheel', (e) => { if (g.rec) g.wheels.push({ t: performance.now(), dy: e.deltaY, w: e.wheelDeltaY, c: e.cancelable, ts: e.timeStamp }); }, { capture: true, passive: true });
    window.addEventListener('wheel', (e) => { if (g.rec && g.wheels.length) g.wheels[g.wheels.length - 1].p = e.defaultPrevented; }, { passive: true });
    const tick = (ts) => {
      if (g.rec) {
        const s = shift();
        const shown = t.scroller.scrollTop - s;
        // Blank: a row meant to be in view with no element.
        let blank = 0;
        const a = t.rowAt(shown), b = t.rowAt(shown + t.vh - 1);
        for (let i = Math.max(0, a); i <= b; i++) { const r = t.row(i); if (r && !r.hidden && !r.el) blank++; }
        // The content's own move: where the row that was in the middle at the start is drawn (history arriving above changes offsets, not this).
        const ar = g.anchor && t.rowById(g.anchor);
        const pos = ar ? t.rowTop(t.indexOf(ar)) - shown : NaN;
        g.frames.push({ ts, shown: -pos, top: t.scroller.scrollTop, s, blank, count: t.count });
      }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
    return 1;`);
  const geo = await js(`const b = B.transcript().scroller.getBoundingClientRect(); return { x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2), vh: B.transcript().vh }`);
  wc.sendInputEvent({ type: 'mouseMove', x: geo.x, y: geo.y });

  // What the compositor presents (main process clock), while recording.
  let presented = [];
  let subscribed = false;
  const subscribe = () => {
    presented = [];
    if (subscribed) return;
    subscribed = true;
    // Each presented frame's time and a hash of the transcript's middle: a frame that differs from the one before shows motion.
    wc.beginFrameSubscription(false, (image) => {
      // Frames can still arrive while the app quits (the window gone).
      if (!subscribed || win.isDestroyed() || wc.isDestroyed()) return;
      const t = performance.now();
      const k = image.getSize().width / win.getContentBounds().width;
      const crop = image.crop({ x: Math.round((geo.x - 150) * k), y: Math.round((geo.y - 150) * k), width: Math.round(300 * k), height: Math.round(300 * k) });
      presented.push({ t, h: require('node:crypto').createHash('sha1').update(crop.toBitmap()).digest('hex') });
    });
  };
  const unsubscribe = () => {
    if (subscribed && !wc.isDestroyed()) wc.endFrameSubscription();
    subscribed = false;
  };
  // Every way out of the run ends the subscription before the app quits.
  try {

    /** A plain wheel's notch as macOS gives it to Chromium: 40 px, one tick, not precise (dir 1: down). */
    const notch = (dir, at = geo) => wc.sendInputEvent({ type: 'mouseWheel', x: at.x, y: at.y, deltaX: 0, deltaY: -40 * dir, wheelTicksX: 0, wheelTicksY: -dir, hasPreciseScrollingDeltas: false, canScroll: true });
    const place = async (y) => {
      await js(`const t = B.transcript(); t.toBottom(); return 1`);
      await sleep(100);
      if (y != null) await js(`B.transcript().scroller.scrollTop = ${y}; return 1`);
      await sleep(300);
      return js(`return B.transcript().top`);
    };
    const record = async (fn, ms) => {
      await js(`const g = window.__g, t = B.transcript(); g.frames = []; g.wheels = []; g.anchor = t.row(t.rowAt(t.top + t.vh / 2)).meta.id; g.rec = true; return 1`);
      await sleep(50);
      subscribe();
      const t0 = await js(`return performance.now()`);
      await fn();
      await sleep(ms);
      await js(`window.__g.rec = false; return 1`);
      const r = await js(`return { frames: window.__g.frames, wheels: window.__g.wheels }`);
      r.t0 = t0;
      r.presented = presented.slice();
      return r;
    };
    /** Distance, time from the first event to within 0.5 px of the end, frame intervals, blank and jump frames. */
    const summarize = (r, perNotch) => {
      const f = r.frames;
      const start = f[0].shown;
      const end = f[f.length - 1].shown;
      const w0 = r.wheels[0]?.t ?? r.t0;
      const arrived = f.find((x, i) => x.ts >= w0 && f.slice(i).every((y) => Math.abs(y.shown - end) < 0.5));
      const moving = f.filter((x) => x.ts >= w0 && x.ts <= (arrived?.ts ?? Infinity));
      const iv = moving.slice(1).map((x, i) => x.ts - moving[i].ts);
      // A jump: one frame moving more than a notch's whole glide would in a frame at its fastest (ease-out starts at ~1.7 × the mean speed).
      let jumps = 0;
      // (Only between frames one refresh apart: across a stalled main thread the samples are far apart in time, not on screen.)
      for (let i = 1; i < f.length; i++) if (f[i].ts - f[i - 1].ts < 25 && Math.abs(f[i].shown - f[i - 1].shown) > Math.max(60, perNotch * 0.5)) jumps++;
      return {
        distance: r1(end - start),
        arriveMs: arrived ? Math.round(arrived.ts - w0) : null,
        frames: moving.length,
        maxFrameMs: iv.length ? r1(Math.max(...iv)) : null,
        blankFrames: f.filter((x) => x.blank).length,
        jumpFrames: jumps,
        path: moving.map((x) => r1(x.shown - start)),
        events: r.wheels.length,
        cancelable: r.wheels.map((w) => (w.c ? 1 : 0)).join(''),
        prevented: r.wheels.map((w) => (w.p ? 1 : 0)).join(''),
      };
    };

    /** Presented frames in (a, b) whose picture differs from the frame before. */
    const movingFrames = (p, a, b) => p.filter((f, i) => i > 0 && f.t > a && f.t < b && f.h !== p[i - 1].h).length;

    const setGlide = async (on) => {
      appearance.set({ wheelGlide: on });
      await until('setting in the page', `return document.querySelector('.transcript .column').classList.contains('glides') === ${on}`);
      // Written by the main process only on a change; no file (never changed) reads as on.
      const f = require('node:path').join(process.env.E2E_CLIENT_DIR, 'appearance.json');
      const file = fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : {};
      check((file.wheelGlide ?? true) === on, 'appearance.json wheelGlide', file);
    };

    const mid = async () => {
      const vh = geo.vh;
      return place(await js(`return Math.round(B.transcript().maxTop() - ${vh} * 6)`));
    };

    for (const on of [true, false]) {
      await setGlide(on);
      const key = on ? 'on' : 'off';
      out[key] = {};
      // One notch down, then up.
      await mid();
      const one = summarize(await record(async () => notch(1), 600), on ? 100 : 40);
      await mid();
      const up = summarize(await record(async () => notch(-1), 600), on ? 100 : 40);
      // Three notches 50 ms apart.
      await mid();
      const burst = summarize(await record(async () => { for (let i = 0; i < 3; i++) { notch(1); await sleep(50); } }, 700), on ? 100 : 40);
      // A busy main thread: a 150 ms task starts right after the notch.
      await mid();
      const busyRec = await record(async () => {
        notch(1);
        await sleep(30);
        await js(`setTimeout(() => { const e = performance.now() + 150; while (performance.now() < e); }, 0); return 1`);
      }, 600);
      const busy = summarize(busyRec, on ? 100 : 40);
      // Frames the compositor presented while the page's main thread was stuck (rAF gaps over 100 ms).
      const fr = busyRec.frames;
      let gap = null;
      for (let i = 1; i < fr.length; i++) if (fr[i].ts - fr[i - 1].ts > 100) gap = [fr[i - 1].ts, fr[i].ts];
      // Page clock + toMain = main process clock.
      const toMain = (await js(`return Date.now() - performance.now()`)) - (Date.now() - performance.now());
      busy.mainStallMs = gap ? Math.round(gap[1] - gap[0]) : 0;
      busy.movingFramesDuringStall = gap ? movingFrames(busyRec.presented, gap[0] + toMain + 5, gap[1] + toMain - 5) : null;
      // A burst up toward older history while pages arrive above.
      await place(Math.round(geo.vh * 1.2));
      await until('no page loading', `return !B.session().loadingOlder.value`, 20000);
      const c0 = await js(`return B.transcript().count`);
      const histRec = await record(async () => { for (let i = 0; i < 8; i++) { notch(-1); await sleep(40); } }, 1500);
      const hist = summarize(histRec, on ? 100 : 40);
      const ivs = histRec.frames.slice(1).map((x, i) => x.ts - histRec.frames[i].ts);
      hist.rowsBefore = c0;
      hist.rowsAfter = histRec.frames[histRec.frames.length - 1].count;
      hist.frameMsP50 = r1(ivs.sort((a, b) => a - b)[Math.floor(ivs.length / 2)]);
      hist.frameMsMax = r1(ivs[ivs.length - 1]);
      hist.over20ms = ivs.filter((x) => x > 20).length;
      hist.presented = histRec.presented.length;
      hist.movingPresented = movingFrames(histRec.presented, -Infinity, Infinity);
      // A trackpad-like gesture: precise deltas, one sequence.
      await mid();
      const dbg = wc.debugger;
      if (!dbg.isAttached()) dbg.attach('1.3');
      const pad = summarize(await record(() => dbg.sendCommand('Input.synthesizeScrollGesture', { x: geo.x, y: geo.y, yDistance: -300, speed: 1200, gestureSourceType: 'mouse', preventFling: true }), 400), 40);
      let padSent = 0;
      // A trackpad's first event while the main thread is busy for 150 ms: when does the view first move?
      await mid();
      const padBusyRec = await record(async () => {
        await js(`setTimeout(() => { const e = performance.now() + 150; while (performance.now() < e); }, 0); return 1`);
        await sleep(20);
        // A precise event as a trackpad's first: CDP's gesture waits for the page's main thread before it starts, so it cannot show this.
        padSent = performance.now();
        wc.sendInputEvent({ type: 'mouseWheel', x: geo.x, y: geo.y, deltaX: 0, deltaY: -30, wheelTicksX: 0, wheelTicksY: -0.75, hasPreciseScrollingDeltas: true, canScroll: true });
      }, 400);
      const firstMove = padBusyRec.frames.find((x) => Math.abs(x.shown - padBusyRec.frames[0].shown) > 0.5);
      const pf = padBusyRec.frames;
      let padGap = null;
      for (let i = 1; i < pf.length; i++) if (pf[i].ts - pf[i - 1].ts > 100) padGap = [pf[i - 1].ts, pf[i].ts];
      const padBusy = {
        mainStallMs: padGap ? Math.round(padGap[1] - padGap[0]) : 0,
        movingFramesDuringStall: padGap ? movingFrames(padBusyRec.presented, padGap[0] + toMain + 5, padGap[1] + toMain - 5) : null,
        // The first frame presented after the event was sent (main process clock; an idle page presents none, so this is the scroll).
        firstPresentedMs: padBusyRec.presented.find((f) => f.t > padSent) ? Math.round(padBusyRec.presented.find((f) => f.t > padSent).t - padSent) : null,
        firstMoveAfterStallStartMs: firstMove && padGap ? Math.round(firstMove.ts - padGap[0]) : null,
        distance: r1(pf[pf.length - 1].shown - pf[0].shown),
      };
      // The same event with the main thread idle.
      await mid();
      let idleSent = 0;
      const padIdleRec = await record(async () => {
        idleSent = performance.now();
        wc.sendInputEvent({ type: 'mouseWheel', x: geo.x, y: geo.y, deltaX: 0, deltaY: -30, wheelTicksX: 0, wheelTicksY: -0.75, hasPreciseScrollingDeltas: true, canScroll: true });
      }, 300);
      const fp = padIdleRec.presented.find((f) => f.t > idleSent);
      const padIdle = { firstPresentedMs: fp ? Math.round(fp.t - idleSent) : null, distance: r1(padIdleRec.frames[padIdleRec.frames.length - 1].shown - padIdleRec.frames[0].shown) };
      check(Math.abs(padIdle.distance - 30) < 1 && Math.abs(padBusy.distance - 30) < 1, 'a precise event scrolls its own distance', [padIdle, padBusy]);
      Object.assign(out[key], { one, up, burst, busy, hist, pad, padBusy, padIdle });
      log(key, JSON.stringify({ one: [one.distance, one.arriveMs], up: [up.distance, up.arriveMs], burst: [burst.distance, burst.arriveMs], busy: [busy.distance, busy.mainStallMs, busy.movingFramesDuringStall], hist: [hist.distance, hist.rowsBefore, hist.rowsAfter, hist.frameMsMax], pad: [pad.distance, pad.cancelable, pad.prevented], padBusy, padIdle }));
    }
    unsubscribe();

    // What must hold.
    const on = out.on, off = out.off;
    const step = off.one.distance;
    check(Math.abs(step - 40) < 1, "Chromium's own step for a notch is 40 px", off.one);
    check(Math.abs(on.one.distance - 2.5 * step) < 1, 'a notch glides 2.5 × the step', on.one);
    check(Math.abs(on.up.distance + 2.5 * step) < 1, 'up as far as down', on.up);
    check(on.one.arriveMs >= 150 && on.one.arriveMs <= 300, 'a glide takes about 0.2 s', on.one);
    // Ease-out: the first half of the time covers well over half the way.
    const half = on.one.path[Math.floor(on.one.path.length / 2)];
    check(half > 0.6 * on.one.distance, 'the glide eases out', on.one.path);
    check(Math.abs(on.burst.distance - 3 * 2.5 * step) < 1, 'notches in a burst add up', on.burst);
    for (const k of ['one', 'up', 'burst', 'busy', 'hist']) {
      check(on[k].blankFrames === 0, `no blank frame (${k})`, on[k]);
      check(on[k].jumpFrames === 0, `no jump (${k})`, on[k]);
    }
    check(on.one.cancelable === '1' && on.one.prevented === '1', 'a notch is taken', on.one);
    check(off.one.prevented === '0', 'off: nothing is prevented', off.one);
    check(on.burst.prevented === '111' && on.burst.cancelable === '111', 'every notch of a burst is cancelable and taken', on.burst);
    check(Math.abs(on.busy.distance - 2.5 * step) < 1, 'a busy main thread does not cut a glide short', on.busy);
    check(on.busy.mainStallMs < 120 || on.busy.movingFramesDuringStall >= 2, 'the compositor keeps drawing the glide while the main thread is busy', on.busy);
    check(on.hist.rowsAfter > on.hist.rowsBefore, 'older history arrived during the burst', on.hist);
    // Trackpad: the same distance on and off, the first event alone cancelable, none prevented.
    check(Math.abs(on.pad.distance - off.pad.distance) < 1 && Math.abs(on.pad.distance - 300) < 2, 'a trackpad gesture is untouched', [on.pad, off.pad]);
    check(/^10+$/.test(on.pad.cancelable) && !on.pad.prevented.includes('1'), 'only the first trackpad event waits, none is prevented', on.pad);

    // A vertical notch over a code block that scrolls sideways moves the transcript (glide on).
    await setGlide(true);
    await mid();
    const codeAt = await js(`
      const t = B.transcript();
      for (let k = 0; k < 400; k++) {
        const pre = [...t.column.querySelectorAll('.md .code pre')].find((p) => { const b = p.getBoundingClientRect(), v = t.scroller.getBoundingClientRect(); return p.scrollWidth > p.clientWidth + 1 && b.top > v.top + 20 && b.bottom < v.bottom - 20; });
        if (pre) { const b = pre.getBoundingClientRect(); return { x: Math.round(b.left + 40), y: Math.round(b.top + b.height / 2), top: t.top }; }
        t.scroller.scrollTop -= 300; t.frame(null);
      }
      return null`);
    if (codeAt) {
      await sleep(200);
      wc.sendInputEvent({ type: 'mouseMove', x: codeAt.x, y: codeAt.y });
      const over = summarize(await record(async () => notch(1, codeAt), 500), 100);
      out.overCodeBlock = { distance: over.distance, prevented: over.prevented };
      check(Math.abs(over.distance - 2.5 * step) < 1, 'a notch over a sideways code block glides the transcript', over);
      wc.sendInputEvent({ type: 'mouseMove', x: geo.x, y: geo.y });
    } else log('no code block wider than the column in view; chaining not checked');

    // A jump during a glide ends it: no transform left, the view where the jump put it.
    await mid();
    notch(1);
    await sleep(60);
    await js(`B.transcript().toBottom(); return 1`);
    await sleep(300);
    const after = await js(`const t = B.transcript(); return { s: window.__g.shift(), lag: t.lag, glide: !!t.glide, atEnd: Math.abs(t.top - t.maxTop()) < 2 }`);
    check(after.s === 0 && after.lag === 0 && !after.glide && after.atEnd, 'Latest during a glide ends it at the end', after);

    // Off again: no listener, no layer; a notch is Chromium's.
    await setGlide(false);
    await mid();
    const offAgain = summarize(await record(async () => notch(1), 500), 40);
    check(Math.abs(offAgain.distance - step) < 1 && offAgain.prevented === '0', 'switched off at once', offAgain);
    await setGlide(true);

    const line = JSON.stringify(out);
    console.log('[e2e glide] measurements ' + line);
    if (process.env.E2E_GLIDE_OUT) fs.writeFileSync(process.env.E2E_GLIDE_OUT, JSON.stringify(out, null, 2));
    log('passed');
  } finally {
    unsubscribe();
  }
};
