#!/usr/bin/env node
// Checks that the glass tool sees defects put on the screen on purpose
// (SPEC "Glass"): runs glass-test with each defect, watched by glass, and
// compares what glass reports with where the defects were.
//
//   node bench/glass/validate.mjs [--display main|internal|<n>] [--runs 2] [--no-build]
//
// Every check is against a control: the same measurement at times between
// the defects, which shows what the rest of the screen's load does.

import { execSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const GLASS = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const opt = { display: "main", runs: 2, build: true };
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--display") opt.display = args[++i];
  else if (args[i] === "--runs") opt.runs = Number(args[++i]);
  else if (args[i] === "--no-build") opt.build = false;
  else {
    console.error("usage: node bench/glass/validate.mjs [--display main|internal|<n>] [--runs 2] [--no-build]");
    process.exit(2);
  }
}
if (opt.build) execSync("swift build -c release", { cwd: GLASS, stdio: ["ignore", "ignore", "inherit"] });
const bin = (name) => join(GLASS, ".build", "release", name);
const scenario = join(GLASS, "test-scenario.json");

function run(flags) {
  const dir = mkdtempSync(join(tmpdir(), "glass-validate-"));
  const out = join(dir, "result.json");
  const csv = join(dir, "frames.csv");
  const env = { ...process.env, BENCH_GLASS: dir };
  const app = spawn(bin("glass-test"), ["--scenario", scenario, "--out", out, "--display", opt.display, ...flags], { env, stdio: "ignore" });
  const glass = spawn(bin("glass"), ["--dir", dir, "--scenario", scenario, "--result", out, "--frames", csv], { stdio: "ignore" });
  const done = (c) => new Promise((r) => c.on("close", r));
  return Promise.all([done(app), done(glass)]).then(() => {
    const result = JSON.parse(readFileSync(out, "utf8"));
    const frames = readFileSync(csv, "utf8").trim().split("\n").slice(1).map((l) => {
      const [t, complete, changed, shift] = l.split(",");
      return { t: Number(t), complete: complete === "1", changed: changed === "1", shift: shift === "" ? null : Number(shift) };
    });
    rmSync(dir, { recursive: true, force: true });
    return { result, frames };
  });
}

const scrolls = (r) => r.result.segments.filter((s) => s.label !== "still");
const period = (r) => 1 / r.result.env.refreshHz;

// What the capture saw at about time t: "idle" (nothing new), "new", or "missed" (no callback).
function slot(frames, t, p) {
  const f = frames.find((x) => Math.abs(x.t - t) <= p / 2);
  return f ? (f.changed ? "new" : "idle") : "missed";
}

// The lag between a skipped update and the refresh that shows nothing new:
// the most common offset of idle callbacks after the defects.
function lag(frames, targets, p) {
  const counts = new Map();
  for (const t of targets) {
    for (const f of frames) {
      if (f.changed || f.t < t - p || f.t > t + 6 * p) continue;
      const k = Math.round((f.t - t) / p);
      counts.set(k, (counts.get(k) ?? 0) + 1);
    }
  }
  const best = [...counts].sort((a, b) => b[1] - a[1])[0];
  return best ? best[0] * p : 2 * p;
}

// The longest time without a new picture from just before t to half a second after.
function longestStill(frames, t) {
  const changed = frames.filter((f) => f.changed && f.t >= t - 0.05 && f.t <= t + 0.5).map((f) => f.t);
  let worst = 0;
  for (let i = 1; i < changed.length; i++) worst = Math.max(worst, changed[i] - changed[i - 1]);
  return worst * 1000;
}

const pct = (a, b) => (b ? `${Math.round((100 * a) / b)}%` : "-");
const lines = [];

for (let n = 0; n < opt.runs; n++) {
  const clean = await run([]);
  for (const s of scrolls(clean)) {
    lines.push(`clean      ${s.label.padEnd(11)} UI dropped ${s.droppedFrames}, glass ${s.glass.frames}/${s.glass.refreshes} pictures, dropped ${s.glass.droppedFrames}, uncaptured ${s.glass.uncapturedRefreshes}, pace errors ${s.glass.paceErrorFrames}, blank ${s.glass.blankFrames}`);
  }

  const drop = await run(["--drop", "10"]);
  for (const s of scrolls(drop)) {
    const p = period(drop);
    const targets = s.extra.defectTargets;
    const l = lag(drop.frames, targets, p);
    const at = (dt) => {
      const c = { idle: 0, new: 0, missed: 0, near: 0 };
      for (const t of targets) {
        c[slot(drop.frames, t + l + dt, p)]++;
        // Or one refresh either side (the compositor's latency varies by a refresh).
        if ([-p, 0, p].some((d) => slot(drop.frames, t + l + dt + d, p) === "idle")) c.near++;
      }
      return c;
    };
    const hit = at(0), control = at(5 * p);
    lines.push(`drop 1/10  ${s.label.padEnd(11)} UI dropped ${s.droppedFrames}; ${targets.length} updates skipped. At those refreshes glass saw nothing new ${hit.idle}, ` +
      `a new picture ${hit.new}, missed ${hit.missed}; nothing new within a refresh ${hit.near} (${pct(hit.near, targets.length)}). ` +
      `Halfway between: ${control.idle} / ${control.new} / ${control.missed}, within a refresh ${control.near} (${pct(control.near, targets.length)}). Glass dropped ${s.glass.droppedFrames}`);
  }

  const freeze = await run(["--freeze", "50"]);
  for (const s of scrolls(freeze)) {
    const targets = s.extra.defectTargets;
    const seen = targets.map((t) => longestStill(freeze.frames, t));
    const control = targets.map((t) => longestStill(freeze.frames, t + 0.4));
    lines.push(`freeze 50  ${s.label.padEnd(11)} UI dropped ${s.droppedFrames}, max interval ${s.frameIntervalMs.max} ms; longest time without a new picture after each freeze: ` +
      `${seen.map((x) => x.toFixed(0)).join(", ")} ms (0.4 s later: ${control.map((x) => x.toFixed(0)).join(", ")} ms); glass dropped ${s.glass.droppedFrames}`);
  }

  const blank = await run(["--blank", "200"]);
  for (const s of scrolls(blank)) {
    const shows = s.extra.defectTargets.length;
    lines.push(`blank 200  ${s.label.padEnd(11)} band shown ${shows}× for 6 refreshes: glass blank pictures ${s.glass.blankFrames} (at most ${shows * 6}), worst ${s.glass.worstBlankPt} pt`);
  }

  const metal = await run(["--metal"]);
  for (const s of scrolls(metal)) {
    const m = s.extra.metal;
    lines.push(`metal      ${s.label.padEnd(11)} presented (Core Animation) ${m.presented}, refreshes without a new drawable ${m.refreshesWithoutNewDrawable}; ` +
      `glass new pictures ${s.glass.frames}, dropped ${s.glass.droppedFrames} (of which the capture skipped ${s.glass.uncapturedRefreshes})`);
  }
}
for (const l of lines) console.log(l);
