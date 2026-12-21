// Benchmark host for the port's real transcript component (bench/SPEC.md;
// adapted from bench/prototypes/electron/src/main.js). Opens one visible,
// non-activating window whose content area is the scenario's viewport,
// serves the page and the fixture, and gives the page what a page cannot do
// itself: renderer main-thread CPU time (CDP Performance.getMetrics), the
// CPU time of all of the app's processes and of the WindowServer, the host
// clock, real input (CDP Input.*), window resizing, the memory of all
// processes, the glass handshake (BENCH_GLASS, SPEC "Glass"), and writing
// the result. It reads no settings and connects to no server.
//
//   electron client-electron/dist/bench/main.cjs --scenario <file> --fixture <file> --out <file>
//            [--checks on|off] [--input offset|events] [--display main|internal|<index>]
//            [--overscan <viewports>] [--premeasure on|off] [--keepalive on|off]
//            [--shots <dir>] [--slow-frames] [--fault measure|anchor]
//            [--inspector on|off]   (or BENCH_INSPECTOR=1: the real inspector column beside the transcript, its summary updated every second)
//            [--wheel-glide on|off] (or BENCH_WHEEL_GLIDE=0: the mouse wheel glide, on by default as in the app)
//            [--performance-hud on|off] (or BENCH_PERFORMANCE_HUD=1: the app's performance overlay over the transcript, with the
//                                       main process's readings twice a second; its numbers per segment go in the result)

import { app, BrowserWindow, ipcMain, protocol, screen, type Display } from 'electron';
import { createHash } from 'node:crypto';
import { execFile, execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { Readable } from 'node:stream';
import { footprints, psTimeMs } from '../src/main/process-metrics.ts';
import { samplePeriodically } from '../src/main/performance-hud.ts';

function parseArgs(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--') && i + 1 < argv.length && !argv[i + 1].startsWith('--')) out[a.slice(2)] = argv[++i];
    else if (a.startsWith('--')) out[a.slice(2)] = 'on';
  }
  return out;
}

const args = parseArgs(process.argv.slice(1));
const opts = {
  scenario: args.scenario && path.resolve(args.scenario),
  fixture: args.fixture && path.resolve(args.fixture),
  out: args.out && path.resolve(args.out),
  checks: (args.checks ?? 'on') !== 'off',
  input: args.input ?? 'offset',
  display: args.display ?? process.env.BENCH_DISPLAY ?? 'main',
  overscan: Number(args.overscan ?? 1),
  shots: args.shots && path.resolve(args.shots),
  timeoutS: Number(args.timeout ?? 300),
};

if (!opts.scenario || !opts.fixture || !opts.out) {
  console.error('usage: electron dist/bench/main.cjs --scenario <file> --fixture <file> --out <file>');
  process.exit(2);
}

const DIST = path.join(__dirname, '..');
const inspector = (args.inspector ?? (process.env.BENCH_INSPECTOR === '1' ? 'on' : 'off')) === 'on';
const wheelGlide = (args['wheel-glide'] ?? (process.env.BENCH_WHEEL_GLIDE === '0' ? 'off' : 'on')) !== 'off';
const performanceHud = (args['performance-hud'] ?? (process.env.BENCH_PERFORMANCE_HUD === '1' ? 'on' : 'off')) === 'on';
/** The inspector's default width at the medium text size, plus its divider. */
const INSPECTOR_PX = 281;
const scenario = JSON.parse(fs.readFileSync(opts.scenario, 'utf8'));
const t0 = Date.now();

// Never the app's settings folder: a throwaway profile per run.
app.setPath('userData', fs.mkdtempSync(path.join(tmpdir(), 'binary-electron-bench-')));
// Frame callbacks must keep running at the display rate while the window is not active.
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');

protocol.registerSchemesAsPrivileged([{ scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } }]);

let win: BrowserWindow | null = null;
const invalid: string[] = [];
let display: Display;
let finished = false;
let glassNote: string | null = null;

function sha256(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const h = createHash('sha256');
    fs.createReadStream(file).on('data', (d) => h.update(d)).on('end', () => resolve(h.digest('hex'))).on('error', reject);
  });
}
const fixtureSha = sha256(opts.fixture);

function pickDisplay(): Display {
  const all = screen.getAllDisplays();
  const want = String(opts.display);
  if (want === 'main' || want === 'primary') return screen.getPrimaryDisplay();
  if (want === 'internal') return all.find((d) => d.internal) ?? screen.getPrimaryDisplay();
  if (/^\d+$/.test(want) && all[Number(want)]) return all[Number(want)];
  invalid.push(`unknown display ${want}; use main, internal or 0..${all.length - 1}`);
  return screen.getPrimaryDisplay();
}

const MIME: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.map': 'application/json' };

async function memoryMb() {
  const metrics = app.getAppMetrics();
  const pids = metrics.map((m) => m.pid);
  const perProcess: Record<number, number> = {};
  let total = 0;
  // One footprint run for all of them, as the benchmark always did (the overlay reads one process per run instead: process-metrics.ts).
  for (const [pid, bytes] of await footprints(pids)) {
    perProcess[pid] = bytes / 1048576;
    total += perProcess[pid];
  }
  if (!Object.keys(perProcess).length) console.error('footprint failed');
  const byType: Record<string, number> = {};
  for (const m of metrics) {
    const mb = perProcess[m.pid] ?? m.memory.workingSetSize / 1024;
    byType[m.type] = Math.round(((byType[m.type] ?? 0) + mb) * 10) / 10;
  }
  if (!total) total = metrics.reduce((s, m) => s + m.memory.workingSetSize / 1024, 0);
  return { total: Math.round(total), byType, source: Object.keys(perProcess).length ? 'footprint' : 'workingSetSize' };
}

// CPU time of every process of the app (browser, renderer, GPU, utility), ms.
function appCpuMs(): number {
  return app.getAppMetrics().reduce((sum, m) => sum + (m.cpu.cumulativeCPUUsage ?? NaN) * 1000, 0);
}

// The WindowServer's CPU time. It runs as another user, whose CPU time a
// process without privileges cannot read directly, so this asks ps (setuid
// root, 10 ms resolution). Readings are taken at segment boundaries without
// waiting for them and filled in when the result is written.
let windowServerPid: number | null = null;
try {
  const line = execFileSync('/bin/ps', ['-axco', 'pid=,comm=']).toString().split('\n').find((l) => /\sWindowServer$/.test(l));
  windowServerPid = line ? Number(line.trim().split(/\s+/)[0]) : null;
} catch {}
const windowServerReads: Promise<number | null>[] = [];
function readWindowServer(): number | null {
  if (!windowServerPid) return null;
  const token = windowServerReads.length;
  windowServerReads.push(
    new Promise((resolve) => execFile('/bin/ps', ['-o', 'time=', '-p', String(windowServerPid)], (err, out) => resolve(err ? null : psTimeMs(out)))),
  );
  return token;
}
function envInfo() {
  let machine = 'unknown';
  let rev = 'unknown';
  try {
    machine = execFileSync('/usr/sbin/sysctl', ['-n', 'hw.model']).toString().trim();
  } catch {}
  try {
    rev = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: __dirname }).toString().trim();
  } catch {}
  return {
    rev,
    env: {
      os: `macOS ${process.getSystemVersion()}`,
      machine,
      display: display.label || (display.internal ? 'internal' : `display ${display.id}`),
      refreshHz: Math.round(display.displayFrequency * 100) / 100,
      scale: display.scaleFactor,
      electron: process.versions.electron,
      chromium: process.versions.chrome,
      displayInfo: { id: display.id, internal: display.internal, bounds: display.bounds },
    },
  };
}

interface PageResult {
  variant?: string;
  fixtureName?: string;
  checks?: boolean;
  openMs?: number;
  segments?: unknown[];
  invalid?: string[];
  extra?: Record<string, unknown>;
}

async function finish(result: PageResult) {
  if (finished) return;
  finished = true;
  const info = envInfo();
  const sha = await fixtureSha;
  const mem = win && !win.isDestroyed() ? await memoryMb() : { total: null, byType: {}, source: 'none' };
  if (win && !win.isDestroyed()) {
    if (!win.isVisible()) invalid.push('window not visible at the end');
    if (win.isMinimized()) invalid.push('window minimized at the end');
  }
  const reasons = [...(result.invalid ?? []), ...invalid];
  // The WindowServer readings taken at the segments' boundaries.
  const ws = await Promise.all(windowServerReads);
  for (const seg of (result.segments ?? []) as Record<string, unknown>[]) {
    const [a, b] = (seg.windowServerReads as (number | null)[] | undefined) ?? [];
    delete seg.windowServerReads;
    const wa = a != null ? ws[a] : null;
    const wb = b != null ? ws[b] : null;
    if (wa != null && wb != null) seg.windowServerCpuMs = Math.round((wb - wa) * 10) / 10;
  }
  const out = {
    spec: 1,
    stack: 'electron-app',
    variant: result.variant ?? 'client-electron transcript',
    rev: info.rev,
    valid: reasons.length === 0,
    ...(reasons.length ? { reason: reasons.join('; ') } : {}),
    input: opts.input,
    env: info.env,
    scenario: scenario.name,
    fixture: { name: result.fixtureName ?? path.basename(opts.fixture!, '.json'), sha256: sha },
    openMs: result.openMs ?? null,
    memoryMb: mem.total,
    segments: result.segments ?? [],
    extra: {
      ...(result.extra ?? {}), memoryByProcessType: mem.byType, memorySource: mem.source, checks: result.checks ?? opts.checks, wallS: (Date.now() - t0) / 1000,
      cpu: 'appCpuMs: app.getAppMetrics() cumulativeCPUUsage of every process; windowServerCpuMs: ps -o time of WindowServer (10 ms resolution)',
      span: 'renderer performance.now() mapped to Chromium TimeTicks (mach_absolute_time) through CDP Performance.getMetrics Timestamp',
      ...(glassNote ? { glass: glassNote } : {}),
    },
  };
  fs.mkdirSync(path.dirname(opts.out!), { recursive: true });
  fs.writeFileSync(opts.out!, JSON.stringify(out, null, 2) + '\n');
  console.log(`${out.valid ? 'valid' : 'INVALID: ' + out.reason}  -> ${opts.out}`);
  app.exit(out.valid ? 0 : 1);
}

// An uncaught exception fails the run (a non-zero exit the runner reports) instead of Electron's error dialog.
process.on('uncaughtException', (err) => {
  console.error('BENCH FAILED: uncaught exception in the main process:', err?.stack ?? String(err));
  app.exit(1);
});

app.whenReady().then(async () => {
  setTimeout(() => {
    invalid.push(`timed out after ${opts.timeoutS}s`);
    void finish({});
  }, opts.timeoutS * 1000);
  // An accessory app does not activate or take focus when its window shows.
  app.setActivationPolicy?.('accessory');

  protocol.handle('app', async (req) => {
    const url = new URL(req.url);
    if (url.pathname === '/fixture') {
      const stat = fs.statSync(opts.fixture!);
      return new Response(Readable.toWeb(fs.createReadStream(opts.fixture!, { highWaterMark: 1 << 22 })) as ReadableStream, {
        headers: { 'content-type': 'application/json', 'content-length': String(stat.size) },
      });
    }
    const file = path.join(DIST, path.normalize(url.pathname));
    if (!file.startsWith(DIST)) return new Response('', { status: 403 });
    try {
      return new Response(fs.readFileSync(file), { headers: { 'content-type': MIME[path.extname(file)] ?? 'application/octet-stream' } });
    } catch {
      return new Response('', { status: 404 });
    }
  });

  display = pickDisplay();
  const { width: vw0, height: vh } = scenario.viewport;
  // The inspector column (280 px and its divider) sits beside the scenario's viewport, which the transcript keeps.
  const vw = vw0 + (inspector ? INSPECTOR_PX : 0);
  const wa = display.workArea;
  win = new BrowserWindow({
    x: Math.round(wa.x + (wa.width - vw) / 2),
    y: Math.round(wa.y + Math.max(0, (wa.height - vh - 28) / 2)),
    width: vw,
    height: vh,
    useContentSize: true,
    show: false,
    title: `bench · ${scenario.name}`,
    backgroundColor: '#F7F8FA',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      backgroundThrottling: false,
      contextIsolation: true,
      sandbox: true,
      spellcheck: false,
    },
  });
  win.setAlwaysOnTop(true, 'floating');
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.on('hide', () => invalid.push('window hidden'));
  win.on('minimize', () => invalid.push('window minimized'));
  win.webContents.on('render-process-gone', (_e, d) => {
    invalid.push('renderer gone: ' + d.reason);
    void finish({});
  });

  const dbg = win.webContents.debugger;
  dbg.attach('1.3');
  let perfEnabled: Promise<unknown> | null = null;

  let markShown!: () => void;
  const shown = new Promise<void>((r) => (markShown = r));
  win.once('ready-to-show', () => {
    win!.showInactive();
    setTimeout(markShown, 300);
  });
  // The performance overlay's readings, as the app's main process sends them while it shows.
  if (performanceHud) samplePeriodically(() => (win && !win.isDestroyed() ? win : undefined), (w, s) => w.webContents.send('perf:sample', s));
  ipcMain.handle('bench:config', async () => {
    await shown;
    return {
      scenario,
      fixtureUrl: 'app://app/fixture',
      refreshHz: display.displayFrequency,
      checks: opts.checks,
      input: opts.input,
      overscan: opts.overscan,
      shots: !!opts.shots,
      debug: !!args['slow-frames'],
      fault: args.fault ?? null,
      premeasure: (args.premeasure ?? 'on') !== 'off',
      keepalive: (args.keepalive ?? 'on') !== 'off',
      inspector,
      wheelGlide,
      performanceHud,
    };
  });
  ipcMain.handle('bench:metrics', async () => {
    perfEnabled ??= dbg.sendCommand('Performance.enable', { timeDomain: 'timeTicks' });
    await perfEnabled;
    const { metrics } = (await dbg.sendCommand('Performance.getMetrics')) as { metrics: { name: string; value: number }[] };
    const m: Record<string, number> = {};
    for (const { name, value } of metrics) m[name] = value;
    return { timestamp: m.Timestamp, appCpuMs: appCpuMs(), windowServer: readWindowServer(), threadTime: m.ThreadTime, taskDuration: m.TaskDuration, layoutDuration: m.LayoutDuration, recalcStyleDuration: m.RecalcStyleDuration, scriptDuration: m.ScriptDuration, nodes: m.Nodes, jsHeapUsed: m.JSHeapUsedSize };
  });
  // CDP's Timestamp alone (TimeTicks, s), for mapping the page's clock to the host's.
  ipcMain.handle('bench:clock', async () => {
    perfEnabled ??= dbg.sendCommand('Performance.enable', { timeDomain: 'timeTicks' });
    await perfEnabled;
    const { metrics } = (await dbg.sendCommand('Performance.getMetrics')) as { metrics: { name: string; value: number }[] };
    return metrics.find((m) => m.name === 'Timestamp')?.value ?? null;
  });
  // The glass handshake: announce the window, then wait for the tool's answer (at most 10 s).
  ipcMain.handle('bench:glass', async () => {
    const dir = process.env.BENCH_GLASS;
    if (!dir) return 'off';
    const b = win!.getBounds();
    const c = win!.getContentBounds();
    const id = Number(win!.getMediaSourceId().split(':')[1]);
    // The transcript's area: the inspector column (when shown) is on the right.
    const info = { pid: process.pid, windowId: id, content: { x: c.x - b.x, y: c.y - b.y, width: c.width - (inspector ? INSPECTOR_PX : 0), height: c.height }, scale: display.scaleFactor, refreshHz: display.displayFrequency };
    fs.writeFileSync(path.join(dir, 'window.json.tmp'), JSON.stringify(info));
    fs.renameSync(path.join(dir, 'window.json.tmp'), path.join(dir, 'window.json'));
    const until = Date.now() + 10_000;
    while (Date.now() < until) {
      if (fs.existsSync(path.join(dir, 'ready'))) return 'ready';
      if (fs.existsSync(path.join(dir, 'failed'))) {
        glassNote = 'not measured: ' + fs.readFileSync(path.join(dir, 'failed'), 'utf8');
        return 'failed';
      }
      await new Promise((r) => setTimeout(r, 20));
    }
    glassNote = 'the glass tool did not answer within 10 s';
    return 'timeout';
  });
  ipcMain.handle('bench:click', async (_e, x: number, y: number) => {
    const base = { x, y, button: 'left', clickCount: 1, pointerType: 'mouse' };
    await dbg.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', pointerType: 'mouse' });
    await dbg.sendCommand('Input.dispatchMouseEvent', { type: 'mousePressed', ...base });
    await dbg.sendCommand('Input.dispatchMouseEvent', { type: 'mouseReleased', ...base });
  });
  ipcMain.handle('bench:scrollGesture', async (_e, x: number, y: number, dy: number, speed: number) => {
    await dbg.sendCommand('Input.synthesizeScrollGesture', { x, y, yDistance: dy, speed, gestureSourceType: 'mouse', preventFling: true, repeatCount: 0 });
  });
  ipcMain.handle('bench:resize', (_e, dw: number) => {
    const [w, h] = win!.getContentSize();
    win!.setContentSize(w + dw, h);
    return win!.getContentSize();
  });
  ipcMain.handle('bench:shot', async (_e, name: string) => {
    if (!opts.shots) return;
    const img = await win!.webContents.capturePage();
    fs.mkdirSync(opts.shots, { recursive: true });
    fs.writeFileSync(path.join(opts.shots, name + '.png'), img.toPNG());
  });
  ipcMain.handle('bench:done', (_e, result: PageResult) => finish(result));
  ipcMain.on('bench:log', (_e, s: string) => console.log('[page]', s));

  await win.loadURL('app://app/bench/index.html');
});

app.on('window-all-closed', () => {
  if (!finished) {
    invalid.push('window closed');
    void finish({});
  }
});
