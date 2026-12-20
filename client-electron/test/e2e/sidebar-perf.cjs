// Session list under load, in the real renderer (no server needed): a
// synthetic server with 1,500 sessions, 10 session updates per second
// (each moves a row to the top, changes its state), while the list scrolls
// continuously for 10 s. Reports frame intervals, the list's paint time per
// frame and the model's time per update.
//
//   BINARY_HOME=$(mktemp -d) BINARY_ELECTRON_DIR=$(mktemp -d) BINARY_ELECTRON_BACKGROUND=1 \
//   BINARY_ELECTRON_E2E=$PWD/test/e2e/sidebar-perf.cjs node_modules/.bin/electron .

exports.run = async ({ win, evaluate }) => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  await sleep(1500);
  const hz = require('electron').screen.getDisplayMatching(win.getBounds()).displayFrequency;
  const result = await evaluate(`new Promise((done) => {
    const B = window.__binary;
    const list = B.list;
    const view = B.listView();
    const N = 1500, now = Date.now();
    const states = ['idle', 'idle', 'idle', 'running', 'waiting', 'idle'];
    const mk = (i, t, st) => ({ id: 's' + i, title: (i % 9 === 0 ? '[waiting on review] ' : '') + 'Synthetic session ' + i, cwd: '/w/p' + (i % 7), project: 'p',
      createdAt: new Date(now - 864e6).toISOString(), updatedAt: new Date(t).toISOString(), state: st, live: st !== 'idle' || i % 5 === 0,
      permissionMode: 'default', pending: st === 'waiting' ? 1 : 0, messages: 10, managed: true,
      tag: i % 10 === 0 ? 'Group ' + (i % 40) : undefined, parentId: i % 25 === 1 && i > 1 ? 's' + (i - 1) : undefined });
    list.setServers([{ id: 'P', name: 'Perf' }]);
    list.setOnline('P', true);
    // Spread over 2.5 days so all are in Recent.
    list.setSessions('P', Array.from({ length: N }, (_, i) => mk(i, now - i * 140000, 'idle')));
    view.request();
    const intervals = [], paints = [], updates = [];
    let last = 0, dir = 1, k = 0;
    const t0 = performance.now();
    const timer = setInterval(() => {
      const i = (k++ * 7919) % N;
      const u0 = performance.now();
      list.upsert('P', mk(i, Date.now(), states[k % states.length]));
      updates.push(performance.now() - u0);
      view.request();
    }, 100);
    function frame(ts) {
      if (last) intervals.push(ts - last);
      last = ts;
      const el = view.el;
      el.scrollTop += dir * 6;
      if (el.scrollTop + el.clientHeight >= el.scrollHeight - 1) dir = -1;
      if (el.scrollTop <= 0) dir = 1;
      view.paint();
      paints.push(view.stats.ms);
      if (performance.now() - t0 < 10000) requestAnimationFrame(frame);
      else {
        clearInterval(timer);
        const q = (a, p) => { const s = [...a].sort((x, y) => x - y); return Math.round(s[Math.min(s.length - 1, Math.floor(p * s.length))] * 1000) / 1000; };
        done({ rows: list.count(), frames: intervals.length, interval: { p50: q(intervals, .5), p95: q(intervals, .95), max: q(intervals, 1) },
          paintMs: { p50: q(paints, .5), p95: q(paints, .95), max: q(paints, 1) }, updateMs: { p50: q(updates, .5), p95: q(updates, .95), max: q(updates, 1), n: updates.length },
          intervalsRaw: intervals, domRows: view.el.querySelectorAll('.lrow').length });
      }
    }
    requestAnimationFrame(frame);
  })`);
  const period = 1000 / hz;
  let dropped = 0;
  for (const x of result.intervalsRaw) dropped += Math.max(0, Math.round(x / period) - 1);
  delete result.intervalsRaw;
  console.log('[sidebar-perf]', JSON.stringify({ refreshHz: hz, droppedFrames: dropped, ...result }));
};
