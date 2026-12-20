// Session list under load, in the real renderer (no server needed): a
// synthetic server with 1,500 sessions (groups, nested children, several
// project folders), 10 session updates per second (each moves a row to the
// top and changes its state), while the list scrolls continuously. Four
// phases of 8 s each:
//   grouped   the default (Recent, groups merged, ungrouped rows)
//   project   "Ungrouped Sessions by Project", every Other Projects fold and
//             every parent with children expanded
//   status    grouped, with the Running and Waiting status filters on
//   search    a query changing every 0.5 s (a rebuild each time), updates going on
// Reports, per phase: frames dropped, the list's paint time per frame, the
// model's time per update (and per query change for search).
//
//   BINARY_HOME=$(mktemp -d) BINARY_ELECTRON_DIR=$(mktemp -d) BINARY_ELECTRON_BACKGROUND=1 \
//   BINARY_ELECTRON_E2E=$PWD/test/e2e/sidebar-perf.cjs node_modules/.bin/electron .
//
// PERF_PHASE_MS shortens or lengthens each phase; PERF_PHASES picks some ("grouped,search").

exports.run = async ({ win, evaluate }) => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  await sleep(1500);
  const hz = require('electron').screen.getDisplayMatching(win.getBounds()).displayFrequency;
  const phaseMs = Number(process.env.PERF_PHASE_MS ?? 8000);
  const phases = (process.env.PERF_PHASES ?? 'grouped,project,status,search').split(',');
  await evaluate(`(() => {
    const B = window.__binary;
    const list = B.list;
    const N = 1500, now = Date.now();
    window.__perf = { N, now };
    const folders = ['/w/alpha', '/w/beta', '/w/gamma/.claude/worktrees/x', '/w/delta', '/w/epsilon', '/w/zeta', '/w/eta'];
    window.__mk = (i, t, st) => ({ id: 's' + i, title: (i % 9 === 0 ? '[waiting on review] ' : '') + 'Synthetic session ' + i, cwd: folders[i % 7], project: 'p',
      createdAt: new Date(now - 864e6).toISOString(), updatedAt: new Date(t).toISOString(), state: st, live: st !== 'idle' || i % 5 === 0,
      permissionMode: 'default', pending: st === 'waiting' ? 1 : 0, messages: 10, managed: true, subagentCount: i % 50 === 2 ? 3 : undefined,
      tag: i % 10 === 0 ? 'Group ' + (i % 40) : undefined, parentId: i % 25 === 1 && i > 1 ? 's' + (i - 1) : i % 25 === 2 && i > 2 ? 's' + (i - 1) : undefined });
    list.setServers([{ id: 'P', name: 'Perf' }]);
    list.setOnline('P', true);
    // The plan usage footer under the list, showing this server's weekly windows (two agents).
    B.servers.value = [{ view: { id: 'P', name: 'Perf', url: 'http://127.0.0.1:1', local: true }, status: { kind: 'online' } }];
    const at = new Date(now).toISOString();
    B.inspector.feedUsage({ t: 'global', server: 'P', ev: { type: 'usage', usage: { available: true, at, plan: 'max', windows: [{ kind: 'five_hour', percent: 20 }, { kind: 'seven_day', percent: 85 }] } } });
    B.inspector.feedUsage({ t: 'global', server: 'P', ev: { type: 'agentUsage', agent: 'codex', usage: { available: true, at, windows: [{ kind: 'seven_day', percent: 30 }] } } });
    // Spread over 2.5 days so all are in Recent.
    list.setSessions('P', Array.from({ length: N }, (_, i) => window.__mk(i, now - i * 140000, 'idle')));
    B.listView().request();
  })()`);
  await sleep(300);
  const footer = await evaluate(`[...document.querySelectorAll('.usage-footer .pw-label')].map((e) => e.textContent).join()`);
  if (footer !== 'Week,Week') throw new Error('usage footer not shown: ' + footer);
  const results = {};
  for (const phase of phases) {
    const r = await evaluate(`new Promise((done) => {
      const B = window.__binary;
      const list = B.list;
      const view = B.listView();
      const org = B.sidebar && B.sidebar.organizer;
      const { N } = window.__perf;
      const phase = ${JSON.stringify(phase)};
      const setup = () => {
        if (!org) return phase === 'search' || phase === 'grouped';
        org.set('grouping', phase === 'project' ? 'project' : 'groups');
        list.setActivity(phase === 'status' ? ['running', 'waiting'] : []);
        list.setQuery('');
        if (phase === 'project') {
          org.setOtherProjectsCollapsed('P', false);
          for (let i = 1; i < N; i += 25) org.setExpanded('P', 's' + i, true);
          for (let i = 0; i < N; i += 25) org.setExpanded('P', 's' + i, true);
        }
        return true;
      };
      if (!setup()) return done({ skipped: 'no such mode in this build' });
      view.el.scrollTop = 0;
      const intervals = [], paints = [], updates = [], queries = [];
      let last = 0, dir = 1, k = 0, qk = 0;
      const states = ['idle', 'idle', 'idle', 'running', 'waiting', 'idle'];
      const t0 = performance.now();
      const timer = setInterval(() => {
        const i = (k++ * 7919) % N;
        const u0 = performance.now();
        list.upsert('P', window.__mk(i, Date.now(), states[k % states.length]));
        updates.push(performance.now() - u0);
        view.request();
      }, 100);
      const words = ['syn', 'session 1', 'review', 'session 12', 'synthetic', 'session 3'];
      const qtimer = phase === 'search' ? setInterval(() => {
        const q0 = performance.now();
        list.setQuery(words[qk++ % words.length]);
        list.count();
        queries.push(performance.now() - q0);
        view.request();
      }, 500) : 0;
      function frame(ts) {
        if (last) intervals.push(ts - last);
        last = ts;
        const el = view.el;
        el.scrollTop += dir * 6;
        if (el.scrollTop + el.clientHeight >= el.scrollHeight - 1) dir = -1;
        if (el.scrollTop <= 0) dir = 1;
        view.paint();
        paints.push(view.stats.ms);
        if (performance.now() - t0 < ${phaseMs}) requestAnimationFrame(frame);
        else {
          clearInterval(timer);
          if (qtimer) clearInterval(qtimer);
          const q = (a, p) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return Math.round(s[Math.min(s.length - 1, Math.floor(p * s.length))] * 1000) / 1000; };
          done({ rows: list.count(), frames: intervals.length, interval: { p50: q(intervals, .5), p95: q(intervals, .95), max: q(intervals, 1) },
            paintMs: { p50: q(paints, .5), p95: q(paints, .95), max: q(paints, 1) }, updateMs: { p50: q(updates, .5), p95: q(updates, .95), max: q(updates, 1), n: updates.length },
            ...(queries.length ? { queryMs: { p50: q(queries, .5), p95: q(queries, .95), max: q(queries, 1), n: queries.length } } : {}),
            intervalsRaw: intervals, domRows: view.el.querySelectorAll('.lrow').length });
        }
      }
      requestAnimationFrame(frame);
    })`);
    if (r.intervalsRaw) {
      const period = 1000 / hz;
      let dropped = 0;
      for (const x of r.intervalsRaw) dropped += Math.max(0, Math.round(x / period) - 1);
      delete r.intervalsRaw;
      r.droppedFrames = dropped;
    }
    results[phase] = r;
    console.log('[sidebar-perf]', phase, JSON.stringify(r));
  }
  console.log('[sidebar-perf]', JSON.stringify({ refreshHz: hz, phases: results }));
};
