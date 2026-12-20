#!/usr/bin/env node
// Compares two result files of bench/run.mjs: a baseline and a candidate.
// Exits 1 when the candidate shows rows wrongly (overlap, blank, jump, not
// settled) more often than the baseline, or is slower beyond the noise.
//
//   node bench/compare.mjs <baseline.json> <candidate.json> [--all] [--report]
//
//   --all      print every measurement, not only the ones that changed
//   --report   never fail (for comparing different stacks)

import { readFileSync } from "node:fs";

const files = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const all = process.argv.includes("--all");
const report = process.argv.includes("--report");
if (files.length !== 2) {
  console.error("usage: node bench/compare.mjs <baseline.json> <candidate.json> [--all] [--report]");
  process.exit(2);
}
const [base, cand] = files.map((f) => JSON.parse(readFileSync(f, "utf8")));

// What a reader sees as wrong: any increase fails.
const WRONG = ["overlapFrames", "blankFrames", "jumpFrames", "settledBad"];
// Lower is better. A regression is a median worse by more than `rel` and
// `abs`, with every candidate run worse than every baseline run.
const SPEED = {
  "frameIntervalMs.p95": { rel: 0.1, abs: 0.5 },
  "frameIntervalMs.p99": { rel: 0.1, abs: 1 },
  droppedFrames: { rel: 0.1, abs: 2 },
  hitchMsPerS: { rel: 0.1, abs: 1 },
  mainBusyMs: { rel: 0.05, abs: 20 },
  "clickToSettledMs.p50": { rel: 0.1, abs: 8 },
  "clickToSettledMs.max": { rel: 0.2, abs: 16 },
  openMs: { rel: 0.1, abs: 20 },
  memoryMb: { rel: 0.1, abs: 10 },
};
// Shown, never judged: too noisy, or only context.
const INFO = ["frameIntervalMs.p50", "frameIntervalMs.max", "worstOverlapPt", "worstBlankPt", "worstJumpPt", "rowsEntered", "frames"];

const rows = [];
let fails = 0;

function judge(where, key, b, c) {
  if (!b || !c) return;
  const delta = c.median - b.median;
  const pct = b.median ? (delta / b.median) * 100 : delta ? Infinity : 0;
  let verdict = "";
  if (WRONG.includes(key)) {
    if (c.median > b.median) verdict = "FAIL";
    else if (c.median < b.median) verdict = "better";
  } else if (SPEED[key]) {
    const { rel, abs } = SPEED[key];
    const beyond = Math.abs(delta) > abs && Math.abs(delta) > Math.abs(b.median) * rel;
    if (beyond && delta > 0 && c.min > b.max) verdict = "SLOWER";
    else if (beyond && delta < 0 && c.max < b.min) verdict = "faster";
  } else if (!INFO.includes(key)) {
    return;
  }
  if (verdict === "FAIL" || verdict === "SLOWER") fails++;
  if (!all && !verdict) return;
  const n = (x) => (Math.abs(x) >= 100 ? x.toFixed(0) : x.toFixed(1));
  rows.push([where, key, n(b.median), n(c.median), Number.isFinite(pct) ? (pct >= 0 ? "+" : "") + pct.toFixed(0) + "%" : "new", verdict]);
}

for (const [name, b] of Object.entries(base.scenarios)) {
  const c = cand.scenarios[name];
  if (!c) {
    rows.push([name, "(scenario)", "-", "-", "", "MISSING"]);
    fails++;
    continue;
  }
  for (const key of Object.keys(b.run ?? {})) judge(name, key, b.run[key], c.run?.[key]);
  for (const bs of b.segments) {
    const cs = c.segments.find((s) => s.label === bs.label);
    if (!cs) {
      rows.push([`${name} / ${bs.label}`, "(segment)", "-", "-", "", "MISSING"]);
      fails++;
      continue;
    }
    for (const key of Object.keys(bs)) if (key !== "label") judge(`${name} / ${bs.label}`, key, bs[key], cs[key]);
  }
}

const head = ["where", "measurement", `${base.stack} ${base.rev}`, `${cand.stack} ${cand.rev}`, "change", ""];
const width = head.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
const line = (r) => r.map((cell, i) => (i >= 2 && i <= 4 ? cell.padStart(width[i]) : cell.padEnd(width[i]))).join("  ").trimEnd();
console.log(line(head));
for (const r of rows) console.log(line(r));
if (!rows.length) console.log("no differences beyond the noise");
if (base.input !== cand.input) console.log(`note: input differs (${base.input} vs ${cand.input}); the two are not comparable`);
process.exit(fails && !report ? 1 : 0);
