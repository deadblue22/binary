// Benchmark host (Electron main process). Opens one visible, non-activating
// window whose content area is the scenario's viewport, serves the page and
// the fixture, and gives the page what a browser page cannot do itself:
// renderer main-thread CPU time (CDP Performance.getMetrics), the CPU time of
// all of the app's processes and of the WindowServer, the host clock, real
// input events (CDP Input.*), window resizing, the memory of all processes,
// the glass handshake (BENCH_GLASS, SPEC "Glass"), and writing the result.
//
//   electron . --scenario <file> --fixture <file> --out <file>
//              [--checks on|off] [--input offset|events] [--display main|internal|<index>]
//              [--overscan <viewports>] [--premeasure on|off] [--keepalive on|off]
//              [--renderer virtual|cv] [--shots <dir>] [--slow-frames] [--fault measure|anchor]

const { app, BrowserWindow, ipcMain, screen, protocol } = require("electron");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { Readable } = require("node:stream");
const { execFileSync, execFile } = require("node:child_process");

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--") && i + 1 < argv.length && !argv[i + 1].startsWith("--")) out[a.slice(2)] = argv[++i];
    else if (a.startsWith("--")) out[a.slice(2)] = "on";
  }
  return out;
}

const args = parseArgs(process.argv.slice(1));
const opts = {
  scenario: args.scenario && path.resolve(args.scenario),
  fixture: args.fixture && path.resolve(args.fixture),
  out: args.out && path.resolve(args.out),
  checks: (args.checks ?? "on") !== "off",
  input: args.input ?? "offset",
  display: args.display ?? process.env.BENCH_DISPLAY ?? "main",
  overscan: Number(args.overscan ?? 1),
  shots: args.shots && path.resolve(args.shots),
  timeoutS: Number(args.timeout ?? 300),
};

if (!opts.scenario || !opts.fixture || !opts.out) {
  console.error("usage: electron . --scenario <file> --fixture <file> --out <file>");
  process.exit(2);
}

const DIST = path.join(__dirname, "..", "dist");
const scenario = JSON.parse(fs.readFileSync(opts.scenario, "utf8"));
const t0 = Date.now();

// Frame callbacks must keep running at the display rate while the window is not active.
app.commandLine.appendSwitch("disable-renderer-backgrounding");
app.commandLine.appendSwitch("disable-background-timer-throttling");
app.commandLine.appendSwitch("disable-backgrounding-occluded-windows");
if (process.env.BENCH_DISABLE_FEATURES) app.commandLine.appendSwitch("disable-features", process.env.BENCH_DISABLE_FEATURES);

protocol.registerSchemesAsPrivileged([
  { scheme: "app", privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } },
]);

let win = null;
let dbg = null;
const invalid = [];
let display = null;
let finished = false;
let glassNote = null;

function sha256(file) {
  return new Promise((resolve, reject) => {
    const h = createHash("sha256");
    fs.createReadStream(file).on("data", (d) => h.update(d)).on("end", () => resolve(h.digest("hex"))).on("error", reject);
  });
}
const fixtureSha = sha256(opts.fixture);

// BENCH_DISPLAY / --display: "main" (default, the menu-bar display),
// "internal" (built-in panel), or a 0-based index into the display list.
function pickDisplay() {
  const all = screen.getAllDisplays();
  const want = String(opts.display);
  if (want === "main" || want === "primary") return screen.getPrimaryDisplay();
  if (want === "internal") return all.find((d) => d.internal) ?? screen.getPrimaryDisplay();
  if (/^\d+$/.test(want) && all[Number(want)]) return all[Number(want)];
  invalid.push(`unknown display ${want}; use main, internal or 0..${all.length - 1}`);
  return screen.getPrimaryDisplay();
}

const MIME = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml" };

async function memoryMb() {
  const metrics = app.getAppMetrics();
  const pids = metrics.map((m) => m.pid);
  const perProcess = {};
  let total = 0;
  try {
    const args = ["-f", "bytes", "--noCategories"];
    for (const pid of pids) args.push("-p", String(pid));
    const text = await new Promise((resolve, reject) =>
      execFile("/usr/bin/footprint", args, { maxBuffer: 1 << 24 }, (err, stdout) => (err ? reject(err) : resolve(stdout))));
    // "<name> [pid]: 64-bit    Footprint: 123 B"
    for (const m of text.matchAll(/\[(\d+)\]: .*?Footprint: (\d+) B/g)) {
      const pid = Number(m[1]);
      if (!pids.includes(pid) || perProcess[pid] != null) continue;
      perProcess[pid] = Number(m[2]) / 1048576;
      total += perProcess[pid];
    }
  } catch (e) {
    console.error("footprint failed:", e.message);
  }
  const byType = {};
  for (const m of metrics) {
    const mb = perProcess[m.pid] ?? m.memory.workingSetSize / 1024;
    byType[m.type] = Math.round(((byType[m.type] ?? 0) + mb) * 10) / 10;
  }
  if (!total) total = metrics.reduce((s, m) => s + m.memory.workingSetSize / 1024, 0);
  return { total: Math.round(total), byType, source: Object.keys(perProcess).length ? "footprint" : "workingSetSize" };
}

// CPU time of every process of the app (browser, renderer, GPU, utility), ms.
function appCpuMs() {
  return app.getAppMetrics().reduce((sum, m) => sum + (m.cpu.cumulativeCPUUsage ?? NaN) * 1000, 0);
}

// The WindowServer's CPU time. It runs as another user, whose CPU time a
// process without privileges cannot read directly, so this asks ps (setuid
// root, 10 ms resolution). Readings are taken at segment boundaries without
// waiting for them and filled in when the result is written.
let windowServerPid = null;
try {
  const line = execFileSync("/bin/ps", ["-axco", "pid=,comm="]).toString().split("\n").find((l) => /\sWindowServer$/.test(l));
  windowServerPid = line ? Number(line.trim().split(/\s+/)[0]) : null;
} catch {}
const windowServerReads = [];
function readWindowServer() {
  if (!windowServerPid) return null;
  const token = windowServerReads.length;
  windowServerReads.push(
    new Promise((resolve) =>
      execFile("/bin/ps", ["-o", "time=", "-p", String(windowServerPid)], (err, out) => resolve(err ? null : psTimeMs(out)))));
  return token;
}
// "[[dd-]hh:]mm:ss.cc" to ms.
function psTimeMs(text) {
  let t = String(text).trim();
  if (!t) return null;
  let days = 0;
  const dash = t.indexOf("-");
  if (dash > 0) {
    days = Number(t.slice(0, dash));
    t = t.slice(dash + 1);
  }
  const v = t.split(":").reduce((acc, part) => acc * 60 + Number(part), 0);
  return Number.isFinite(v) ? (days * 86400 + v) * 1000 : null;
}

function envInfo() {
  let machine = "unknown";
  let rev = "unknown";
  try {
    machine = execFileSync("/usr/sbin/sysctl", ["-n", "hw.model"]).toString().trim();
  } catch {}
  try {
    rev = execFileSync("git", ["rev-parse", "HEAD"], { cwd: __dirname }).toString().trim();
  } catch {}
  return {
    rev,
    env: {
      os: `macOS ${process.getSystemVersion()}`,
      machine,
      display: display.label || (display.internal ? "internal" : `display ${display.id}`),
      refreshHz: Math.round(display.displayFrequency * 100) / 100,
      scale: display.scaleFactor,
      electron: process.versions.electron,
      chromium: process.versions.chrome,
      displayInfo: { id: display.id, internal: display.internal, bounds: display.bounds },
    },
  };
}

async function finish(result) {
  if (finished) return;
  finished = true;
  const info = envInfo();
  const sha = await fixtureSha;
  const mem = win && !win.isDestroyed() ? await memoryMb() : { total: null };
  if (win && !win.isDestroyed()) {
    if (!win.isVisible()) invalid.push("window not visible at the end");
    if (win.isMinimized()) invalid.push("window minimized at the end");
  }
  const reasons = [...(result.invalid ?? []), ...invalid];
  // The WindowServer readings taken at the segments' boundaries.
  const ws = await Promise.all(windowServerReads);
  for (const s of result.segments ?? []) {
    const [a, b] = s.windowServerReads ?? [];
    delete s.windowServerReads;
    if (a != null && b != null && ws[a] != null && ws[b] != null) s.windowServerCpuMs = Math.round((ws[b] - ws[a]) * 10) / 10;
  }
  const out = {
    spec: 1,
    stack: "electron",
    variant: result.variant ?? "own virtualizer",
    rev: info.rev,
    valid: reasons.length === 0,
    ...(reasons.length ? { reason: reasons.join("; ") } : {}),
    input: opts.input,
    env: info.env,
    scenario: scenario.name,
    fixture: { name: result.fixtureName ?? path.basename(opts.fixture, ".json"), sha256: sha },
    openMs: result.openMs ?? null,
    memoryMb: mem.total,
    segments: result.segments ?? [],
    extra: {
      ...(result.extra ?? {}),
      memoryByProcessType: mem.byType,
      memorySource: mem.source,
      checks: result.checks ?? opts.checks,
      wallS: (Date.now() - t0) / 1000,
      cpu: "appCpuMs: app.getAppMetrics() cumulativeCPUUsage of every process; windowServerCpuMs: ps -o time of WindowServer (10 ms resolution)",
      span: "renderer performance.now() mapped to Chromium TimeTicks (mach_absolute_time) through CDP Performance.getMetrics Timestamp",
      ...(glassNote ? { glass: glassNote } : {}),
    },
  };
  fs.mkdirSync(path.dirname(opts.out), { recursive: true });
  fs.writeFileSync(opts.out, JSON.stringify(out, null, 2) + "\n");
  console.log(`${out.valid ? "valid" : "INVALID: " + out.reason}  -> ${opts.out}`);
  app.exit(out.valid ? 0 : 1);
}

app.whenReady().then(async () => {
  setTimeout(() => {
    invalid.push(`timed out after ${opts.timeoutS}s`);
    finish({});
  }, opts.timeoutS * 1000);
  // An accessory app does not activate or take focus when its window shows.
  app.setActivationPolicy?.("accessory");

  protocol.handle("app", async (req) => {
    const url = new URL(req.url);
    if (url.pathname === "/fixture") {
      const stat = fs.statSync(opts.fixture);
      return new Response(Readable.toWeb(fs.createReadStream(opts.fixture, { highWaterMark: 1 << 22 })), {
        headers: { "content-type": "application/json", "content-length": String(stat.size) },
      });
    }
    const file = path.join(DIST, path.normalize(url.pathname));
    if (!file.startsWith(DIST)) return new Response("", { status: 403 });
    try {
      return new Response(fs.readFileSync(file), { headers: { "content-type": MIME[path.extname(file)] ?? "application/octet-stream" } });
    } catch {
      return new Response("", { status: 404 });
    }
  });

  display = pickDisplay();
  const { width: vw, height: vh } = scenario.viewport;
  const wa = display.workArea;
  win = new BrowserWindow({
    x: Math.round(wa.x + (wa.width - vw) / 2),
    y: Math.round(wa.y + Math.max(0, (wa.height - vh - 28) / 2)),
    width: vw,
    height: vh,
    useContentSize: true,
    show: false,
    title: `bench · ${scenario.name}`,
    backgroundColor: "#ffffff",
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      backgroundThrottling: false,
      contextIsolation: true,
      sandbox: true,
      spellcheck: false,
    },
  });
  win.setAlwaysOnTop(true, "floating");
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", (e) => e.preventDefault());
  win.on("hide", () => invalid.push("window hidden"));
  win.on("minimize", () => invalid.push("window minimized"));
  win.webContents.on("render-process-gone", (_e, d) => {
    invalid.push("renderer gone: " + d.reason);
    finish({});
  });

  dbg = win.webContents.debugger;
  dbg.attach("1.3");
  let perfEnabled = null;

  let markShown;
  const shown = new Promise((r) => (markShown = r));
  win.once("ready-to-show", () => {
    win.showInactive();
    // Let the window server put it on screen before anything is measured.
    setTimeout(markShown, 300);
  });
  ipcMain.handle("bench:config", async () => (await shown, {
    scenario,
    fixtureUrl: "app://bench/fixture",
    refreshHz: display.displayFrequency,
    checks: opts.checks,
    input: opts.input,
    overscan: opts.overscan,
    shots: !!opts.shots,
    debug: !!args["slow-frames"],
    fault: args.fault ?? null,
    renderer: args.renderer ?? "virtual",
    premeasure: (args.premeasure ?? "on") !== "off",
    keepalive: (args.keepalive ?? "on") !== "off",
  }));
  ipcMain.handle("bench:metrics", async () => {
    perfEnabled ??= dbg.sendCommand("Performance.enable", { timeDomain: "timeTicks" });
    await perfEnabled;
    const { metrics } = await dbg.sendCommand("Performance.getMetrics");
    const m = {};
    for (const { name, value } of metrics) m[name] = value;
    return { timestamp: m.Timestamp, appCpuMs: appCpuMs(), windowServer: readWindowServer(), threadTime: m.ThreadTime, taskDuration: m.TaskDuration, layoutDuration: m.LayoutDuration, recalcStyleDuration: m.RecalcStyleDuration, scriptDuration: m.ScriptDuration, nodes: m.Nodes, jsHeapUsed: m.JSHeapUsedSize };
  });
  // CDP's Timestamp alone (TimeTicks, s), for mapping the page's clock to the host's.
  ipcMain.handle("bench:clock", async () => {
    perfEnabled ??= dbg.sendCommand("Performance.enable", { timeDomain: "timeTicks" });
    await perfEnabled;
    const { metrics } = await dbg.sendCommand("Performance.getMetrics");
    return metrics.find((m) => m.name === "Timestamp")?.value ?? null;
  });
  // The glass handshake: announce the window, then wait for the tool's answer (at most 10 s).
  ipcMain.handle("bench:glass", async () => {
    const dir = process.env.BENCH_GLASS;
    if (!dir) return "off";
    const b = win.getBounds();
    const c = win.getContentBounds();
    const id = Number(win.getMediaSourceId().split(":")[1]);
    const info = { pid: process.pid, windowId: id, content: { x: c.x - b.x, y: c.y - b.y, width: c.width, height: c.height }, scale: display.scaleFactor, refreshHz: display.displayFrequency };
    fs.writeFileSync(path.join(dir, "window.json.tmp"), JSON.stringify(info));
    fs.renameSync(path.join(dir, "window.json.tmp"), path.join(dir, "window.json"));
    const until = Date.now() + 10_000;
    while (Date.now() < until) {
      if (fs.existsSync(path.join(dir, "ready"))) return "ready";
      if (fs.existsSync(path.join(dir, "failed"))) {
        glassNote = "not measured: " + fs.readFileSync(path.join(dir, "failed"), "utf8");
        return "failed";
      }
      await new Promise((r) => setTimeout(r, 20));
    }
    glassNote = "the glass tool did not answer within 10 s";
    return "timeout";
  });
  ipcMain.handle("bench:click", async (_e, x, y) => {
    const base = { x, y, button: "left", clickCount: 1, pointerType: "mouse" };
    await dbg.sendCommand("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "none", pointerType: "mouse" });
    await dbg.sendCommand("Input.dispatchMouseEvent", { type: "mousePressed", ...base });
    await dbg.sendCommand("Input.dispatchMouseEvent", { type: "mouseReleased", ...base });
    if (process.env.BENCH_MOUSE_AWAY) await dbg.sendCommand("Input.dispatchMouseEvent", { type: "mouseMoved", x: 2, y: 2, button: "none", pointerType: "mouse" });
  });
  ipcMain.handle("bench:scrollGesture", async (_e, x, y, dy, speed) => {
    await dbg.sendCommand("Input.synthesizeScrollGesture", { x, y, yDistance: dy, speed, gestureSourceType: "mouse", preventFling: true, repeatCount: 0 });
  });
  ipcMain.handle("bench:resize", (_e, dw) => {
    const [w, h] = win.getContentSize();
    win.setContentSize(w + dw, h);
    return win.getContentSize();
  });
  ipcMain.handle("bench:shot", async (_e, name) => {
    if (!opts.shots) return;
    const img = await win.webContents.capturePage();
    fs.mkdirSync(opts.shots, { recursive: true });
    fs.writeFileSync(path.join(opts.shots, name + ".png"), img.toPNG());
  });
  ipcMain.handle("bench:done", (_e, result) => finish(result));
  ipcMain.on("bench:log", (_e, s) => console.log("[page]", s));

  await win.loadURL("app://bench/index.html");
});

app.on("window-all-closed", () => {
  if (!finished) {
    invalid.push("window closed");
    finish({});
  }
});
