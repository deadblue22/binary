#!/usr/bin/env node
// Runs benchmark scenarios for one stack and writes the medians of the runs
// to bench/results/ (see SPEC.md). Each run is watched from outside by the
// glass tool (bench/glass, SPEC "Glass") when the screen recording permission
// is there; --no-glass skips it.
//
//   node bench/run.mjs --stack <name> [--scenario <name>]... [--runs 3] [--no-build] [--no-glass] [--out <file>]

import { execSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const BENCH = dirname(fileURLToPath(import.meta.url));
const ROOT = dirname(BENCH);

const args = process.argv.slice(2);
const opt = { scenarios: [], runs: 3, build: true, glass: true };
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === "--stack") opt.stack = args[++i];
  else if (a === "--scenario") opt.scenarios.push(args[++i]);
  else if (a === "--runs") opt.runs = Number(args[++i]);
  else if (a === "--no-build") opt.build = false;
  else if (a === "--no-glass") opt.glass = false;
  else if (a === "--out") opt.out = args[++i];
  else usage(`unknown option ${a}`);
}
if (!opt.stack) usage("--stack is required");
if (!(opt.runs >= 1)) usage("--runs must be at least 1");

function usage(why) {
  console.error(`${why}\nusage: node bench/run.mjs --stack <name> [--scenario <name>]... [--runs 3] [--no-build] [--no-glass] [--out <file>]`);
  process.exit(2);
}

const stackFile = join(BENCH, "stacks", opt.stack + ".json");
if (!existsSync(stackFile)) usage(`no ${stackFile}`);
const stack = JSON.parse(readFileSync(stackFile, "utf8"));
const scenarios = opt.scenarios.length
  ? opt.scenarios
  : readdirSync(join(BENCH, "scenarios")).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5)).sort();

const sh = (cmd) => execSync(cmd, { cwd: ROOT, encoding: "utf8" }).trim();
const rev = sh("git rev-parse --short HEAD") + (sh("git status --porcelain --untracked-files=no") ? "-dirty" : "");

if (opt.build && stack.build) {
  console.log(`building ${opt.stack}`);
  execSync(stack.build, { cwd: ROOT, stdio: ["ignore", "ignore", "inherit"] });
}

// The glass tool: built with the stack, used when this process may record the screen.
const GLASS = join(BENCH, "glass");
const glassBin = join(GLASS, ".build", "release", "glass");
if (opt.glass && (opt.build || !existsSync(glassBin))) {
  console.log("building glass");
  execSync("swift build -c release --product glass", { cwd: GLASS, stdio: ["ignore", "ignore", "inherit"] });
}
if (opt.glass) {
  const check = spawnSync(glassBin, ["--check"], { encoding: "utf8" });
  if (check.status !== 0) {
    console.log(`glass off: ${(check.stderr || check.error?.message || "").trim()}`);
    opt.glass = false;
  }
}

// One run of the stack's command, watched by the glass tool when it is on.
async function runOnce(cmd, out, scenarioFile) {
  const dir = opt.glass ? mkdtempSync(join(tmpdir(), "bench-glass-")) : null;
  const env = dir ? { ...process.env, BENCH_GLASS: dir } : process.env;
  const exited = (child) => new Promise((resolve) => child.on("close", (code, signal) => resolve(code ?? signal)));
  const app = spawn(cmd, { cwd: ROOT, shell: true, env, stdio: ["ignore", "ignore", "pipe"] });
  let stderr = "";
  app.stderr.on("data", (d) => (stderr = (stderr + d).slice(-4000)));
  // BENCH_GLASS_FRAMES=<dir>: keep the tool's per-callback timings (no pictures) there, for debugging.
  const frames = process.env.BENCH_GLASS_FRAMES ? ["--frames", join(process.env.BENCH_GLASS_FRAMES, basename(out, ".json") + ".csv")] : [];
  const glass = dir && spawn(glassBin, ["--dir", dir, "--scenario", scenarioFile, "--result", out, ...frames], { stdio: ["ignore", "ignore", "pipe"] });
  let glassErr = "";
  glass?.stderr.on("data", (d) => (glassErr = (glassErr + d).slice(-4000)));
  const kill = setTimeout(() => app.kill("SIGKILL"), 300_000);
  const status = await exited(app);
  clearTimeout(kill);
  let glassStatus = null;
  if (glass) {
    // It adds its numbers to the result once the app has exited.
    const late = setTimeout(() => glass.kill("SIGTERM"), 20_000);
    glassStatus = await exited(glass);
    clearTimeout(late);
    rmSync(dir, { recursive: true, force: true });
  }
  return { status, stderr, glassStatus, glassErr };
}

const median = (v) => {
  const s = [...v].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};

// {a: 1, b: {c: 2}} -> {"a": 1, "b.c": 2}, numbers only.
function flat(obj, prefix = "", out = {}) {
  for (const [k, v] of Object.entries(obj ?? {})) {
    if (typeof v === "number") out[prefix + k] = v;
    else if (v && typeof v === "object" && !Array.isArray(v)) flat(v, prefix + k + ".", out);
  }
  return out;
}

// The median, lowest and highest of each number across runs.
function merge(list) {
  const out = {};
  for (const key of Object.keys(list[0])) {
    const v = list.map((x) => x[key]).filter((x) => typeof x === "number");
    if (v.length) out[key] = { median: median(v), min: Math.min(...v), max: Math.max(...v) };
  }
  return out;
}

const tmp = mkdtempSync(join(tmpdir(), "bench-"));
const result = { spec: 1, stack: opt.stack, rev, date: new Date().toISOString(), runs: opt.runs, scenarios: {} };
let failed = false;

for (const name of scenarios) {
  const scenarioFile = join(BENCH, "scenarios", name + ".json");
  const scenario = JSON.parse(readFileSync(scenarioFile, "utf8"));
  const fixtureFile = join(BENCH, "fixtures", "out", scenario.fixture + ".json");
  if (!existsSync(fixtureFile)) {
    execSync(`node ${JSON.stringify(join(BENCH, "fixtures", "generate.mjs"))} ${scenario.fixture}`, { cwd: ROOT, stdio: "inherit" });
  }
  const sha = createHash("sha256").update(readFileSync(fixtureFile)).digest("hex");
  const good = [];
  const problems = [];
  // One extra attempt per run that did not count.
  for (let attempt = 0; good.length < opt.runs && attempt < opt.runs * 2; attempt++) {
    const out = join(tmp, `${name}-${attempt}.json`);
    const cmd = stack.run.replaceAll("{scenario}", scenarioFile).replaceAll("{fixture}", fixtureFile).replaceAll("{out}", out);
    const run = await runOnce(cmd, out, scenarioFile);
    if (run.glassStatus) console.log(`glass: exit ${run.glassStatus}: ${run.glassErr.trim().split("\n").slice(-1)[0] ?? ""}`);
    let r;
    try {
      r = JSON.parse(readFileSync(out, "utf8"));
    } catch {
      problems.push(`no result (exit ${run.status}): ${(run.stderr ?? "").trim().split("\n").slice(-2).join(" | ")}`);
      continue;
    }
    if (r.valid === false) problems.push(`not valid: ${r.reason ?? "no reason given"}`);
    else if (r.fixture?.sha256 !== sha) problems.push("fixture hash differs");
    else if (run.status !== 0) problems.push(`exit ${run.status}`);
    else good.push(r);
  }
  if (good.length < opt.runs) {
    failed = true;
    console.log(`${name}: ${good.length}/${opt.runs} runs counted (${problems.join("; ")})`);
    if (!good.length) continue;
  }
  const first = good[0];
  result.variant ??= first.variant;
  result.input ??= first.input;
  result.env ??= first.env;
  // How the glass was watched (SPEC "Glass"), from the first run, and its cost in each.
  if (first.glass) {
    result.glass ??= { ...first.glass };
    result.scenarios[name] = { glassToolCpuMsPerS: good.map((r) => r.glass?.toolCpuMsPerS ?? null) };
  }
  const labels = first.segments.map((s) => s.label);
  result.scenarios[name] = {
    ...result.scenarios[name],
    fixture: first.fixture,
    counted: good.length,
    run: merge(good.map((r) => flat({ openMs: r.openMs, memoryMb: r.memoryMb }))),
    segments: labels.map((label) => ({
      label,
      ...merge(good.map((r) => flat((({ label: _, span: __, ...rest }) => rest)(r.segments.find((s) => s.label === label) ?? {})))),
    })),
  };
  const show = (m, key, digits = 1) => (m[key] ? m[key].median.toFixed(digits) : "-");
  for (const s of result.scenarios[name].segments) {
    const glass = s["glass.frames"]
      ? `, glass ${show(s, "glass.frames", 0)}/${show(s, "glass.refreshes", 0)} pictures, dropped ${show(s, "glass.droppedFrames", 0)}, ` +
        `uncaptured ${show(s, "glass.uncapturedRefreshes", 0)}, blank ${show(s, "glass.blankFrames", 0)}`
      : "";
    console.log(`${name} / ${s.label}: p95 ${show(s, "frameIntervalMs.p95")} ms, max ${show(s, "frameIntervalMs.max")} ms, hitch ${show(s, "hitchMsPerS")} ms/s, ` +
      `main ${show(s, "mainBusyMs", 0)} ms, app ${show(s, "appCpuMs", 0)} ms, window server ${show(s, "windowServerCpuMs", 0)} ms, ` +
      `overlap ${show(s, "overlapFrames", 0)}, blank ${show(s, "blankFrames", 0)}, jump ${show(s, "jumpFrames", 0)}, settled bad ${show(s, "settledBad", 0)}${glass}`);
  }
}

rmSync(tmp, { recursive: true, force: true });
mkdirSync(join(BENCH, "results"), { recursive: true });
const file = opt.out ?? join(BENCH, "results", `${opt.stack}-${rev}-${result.date.replace(/[-:]/g, "").slice(0, 15)}.json`);
writeFileSync(file, JSON.stringify(result, null, 2) + "\n");
console.log(`wrote ${file}`);
process.exit(failed ? 1 : 0);
