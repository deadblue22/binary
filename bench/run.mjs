#!/usr/bin/env node
// Runs benchmark scenarios for one stack and writes the medians of the runs
// to bench/results/ (see SPEC.md).
//
//   node bench/run.mjs --stack <name> [--scenario <name>]... [--runs 3] [--no-build] [--out <file>]

import { execSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const BENCH = dirname(fileURLToPath(import.meta.url));
const ROOT = dirname(BENCH);

const args = process.argv.slice(2);
const opt = { scenarios: [], runs: 3, build: true };
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === "--stack") opt.stack = args[++i];
  else if (a === "--scenario") opt.scenarios.push(args[++i]);
  else if (a === "--runs") opt.runs = Number(args[++i]);
  else if (a === "--no-build") opt.build = false;
  else if (a === "--out") opt.out = args[++i];
  else usage(`unknown option ${a}`);
}
if (!opt.stack) usage("--stack is required");
if (!(opt.runs >= 1)) usage("--runs must be at least 1");

function usage(why) {
  console.error(`${why}\nusage: node bench/run.mjs --stack <name> [--scenario <name>]... [--runs 3] [--no-build] [--out <file>]`);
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
    const run = spawnSync(cmd, { cwd: ROOT, shell: true, encoding: "utf8", timeout: 300_000, stdio: ["ignore", "ignore", "pipe"] });
    let r;
    try {
      r = JSON.parse(readFileSync(out, "utf8"));
    } catch {
      problems.push(`no result (exit ${run.status ?? run.signal}): ${(run.stderr ?? "").trim().split("\n").slice(-2).join(" | ")}`);
      continue;
    }
    if (r.valid === false) problems.push(`not valid: ${r.reason ?? "no reason given"}`);
    else if (r.fixture?.sha256 !== sha) problems.push("fixture hash differs");
    else if (run.status !== 0) problems.push(`exit ${run.status ?? run.signal}`);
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
  const labels = first.segments.map((s) => s.label);
  result.scenarios[name] = {
    fixture: first.fixture,
    counted: good.length,
    run: merge(good.map((r) => flat({ openMs: r.openMs, memoryMb: r.memoryMb }))),
    segments: labels.map((label) => ({
      label,
      ...merge(good.map((r) => flat((({ label: _, ...rest }) => rest)(r.segments.find((s) => s.label === label) ?? {})))),
    })),
  };
  const show = (m, key) => (m[key] ? m[key].median.toFixed(1) : "-");
  for (const s of result.scenarios[name].segments) {
    console.log(`${name} / ${s.label}: p95 ${show(s, "frameIntervalMs.p95")} ms, max ${show(s, "frameIntervalMs.max")} ms, hitch ${show(s, "hitchMsPerS")} ms/s, ` +
      `main ${show(s, "mainBusyMs")} ms, overlap ${show(s, "overlapFrames")}, blank ${show(s, "blankFrames")}, jump ${show(s, "jumpFrames")}, settled bad ${show(s, "settledBad")}`);
  }
}

rmSync(tmp, { recursive: true, force: true });
mkdirSync(join(BENCH, "results"), { recursive: true });
const file = opt.out ?? join(BENCH, "results", `${opt.stack}-${rev}-${result.date.replace(/[-:]/g, "").slice(0, 15)}.json`);
writeFileSync(file, JSON.stringify(result, null, 2) + "\n");
console.log(`wrote ${file}`);
process.exit(failed ? 1 : 0);
