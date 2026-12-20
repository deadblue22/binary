#!/usr/bin/env node
// Writes the synthetic transcripts of the rendering benchmark (see ../SPEC.md)
// to fixtures/out/. The output depends only on this file: same bytes everywhere.
//
//   node bench/fixtures/generate.mjs [name ...]

import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const OUT = join(dirname(fileURLToPath(import.meta.url)), "out");

// Share of turns' content per profile: tool calls per step, and how long answers get.
const PROFILES = {
  "mixed-5k": { rows: 5000, seed: 11, tools: [2, 14], steps: [1, 4], answer: [2, 9], thinking: 0.35 },
  "tools-5k": { rows: 5000, seed: 12, tools: [8, 40], steps: [2, 6], answer: [1, 3], thinking: 0.2 },
  "prose-2k": { rows: 2000, seed: 13, tools: [0, 2], steps: [1, 2], answer: [6, 22], thinking: 0.5 },
  "mixed-20k": { rows: 20000, seed: 14, tools: [2, 14], steps: [1, 4], answer: [2, 9], thinking: 0.35 },
};

function rng(seed) {
  // mulberry32
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const WORDS = `the of and to in is that for it as with on by this be are from at or an was not which have has
can will we you they their its also more when than then into these each other some such only new may if no
session transcript server client request response token stream render layout scroll frame cache index row
height width measure update state event queue thread process memory buffer file path branch commit merge test
build deploy config option value default error warning retry timeout latency throughput benchmark profile
handler callback promise closure struct class protocol module package version release change review`.split(/\s+/);

const CJK = [
  "这一步先确认当前的状态，再决定下一步的方向。",
  "测试结果显示滚动时的帧间隔仍然不稳定。",
  "需要把行高的测量提前到行进入可见区域之前。",
  "列表很长时，每次更新都会触发整棵视图的重新布局。",
  "结论是可以在现有架构内解决，但需要基准来驱动。",
  "这里保留原有的实现，只调整测量的时机。",
];

const FILES = [
  "client/Sources/App/TranscriptView.swift", "client/Sources/App/TableTranscript.swift", "server/src/session/manager.ts",
  "server/src/http/routes.ts", "docs/DESIGN.md", "README.md", "client/Sources/App/SidebarView.swift",
  "server/test/session.test.ts", "scripts/update.sh", "client/Sources/App/Stores/SessionController.swift",
];

const CODE = [
  "func measure(_ row: Row, width: CGFloat) -> CGFloat {",
  "    let key = HeightKey(id: row.id, width: width)",
  "    if let cached = heights[key] { return cached }",
  "    let size = layout.size(for: row, in: CGSize(width: width, height: .greatestFiniteMagnitude))",
  "    heights[key] = ceil(size.height)",
  "    return ceil(size.height)",
  "}",
  "",
  "export async function loadPage(session: Session, before: number, limit = 300): Promise<Page> {",
  "  const entries = await session.store.range({ before, limit });",
  "  return { entries, hasMore: entries.length === limit && entries[0].seq > 1 };",
  "}",
  "for (const [id, row] of rows.entries()) { if (!visible.has(id) && row.mounted) { row.unmount(); recycled.push(row); } }",
  "guard let table, let clip = table.enclosingScrollView?.contentView, row < table.numberOfRows else { return }",
  "const visibleRange = computeRange({ scrollTop, viewportHeight, estimatedRowHeight, overscan: 6, count: rows.length });",
  "if abs(measured - table.rect(ofRow: index).height) > 0.5 { pending.insert(index) }",
  "$ git log --oneline --since='2 weeks ago' -- client/ | wc -l",
  "    return rows.reduce((sum, r) => sum + (heights.get(r.id) ?? estimate(r)), 0);",
];

function make(profile) {
  const rand = rng(profile.seed);
  const int = (lo, hi) => lo + Math.floor(rand() * (hi - lo + 1));
  const pick = (list) => list[Math.floor(rand() * list.length)];
  const chance = (p) => rand() < p;

  const words = (n) => Array.from({ length: n }, () => pick(WORDS)).join(" ");
  const sentence = () => {
    if (chance(0.12)) return pick(CJK);
    let s = words(int(6, 22));
    if (chance(0.25)) s += ", " + words(int(4, 12));
    return s[0].toUpperCase() + s.slice(1) + ".";
  };
  const inline = () => {
    let s = sentence();
    if (chance(0.3)) s += " Use `" + pick(WORDS) + "." + pick(WORDS) + "()` here.";
    if (chance(0.2)) s += " **" + words(int(2, 4)) + "** matters.";
    if (chance(0.1)) s += " See [" + words(2) + "](https://example.com/" + pick(WORDS) + ").";
    if (chance(0.1)) s += " *" + words(int(2, 5)) + "*.";
    return s;
  };
  const paragraph = () => Array.from({ length: int(1, 5) }, inline).join(" ");
  const codeLines = (n) => Array.from({ length: n }, () => pick(CODE)).join("\n");
  const block = () => {
    const r = rand();
    if (r < 0.42) return paragraph();
    if (r < 0.52) return "#".repeat(int(1, 3)) + " " + words(int(2, 6));
    if (r < 0.68) {
      const nested = chance(0.3);
      return Array.from({ length: int(2, 7) }, (_, i) =>
        (nested && i % 3 === 2 ? "  - " : "- ") + inline()).join("\n");
    }
    if (r < 0.76) return Array.from({ length: int(2, 6) }, (_, i) => `${i + 1}. ${inline()}`).join("\n");
    if (r < 0.9) return "```" + pick(["swift", "ts", "sh", ""]) + "\n" + codeLines(int(3, 40)) + "\n```";
    if (r < 0.95) {
      const cols = int(2, 5);
      const row = () => "| " + Array.from({ length: cols }, () => words(int(1, 5))).join(" | ") + " |";
      return [row(), "|" + " --- |".repeat(cols), ...Array.from({ length: int(2, 8) }, row)].join("\n");
    }
    if (r < 0.98) return "> " + paragraph();
    return "---";
  };
  const markdown = (blocks) => Array.from({ length: blocks }, block).join("\n\n");
  const output = (lines) => Array.from({ length: lines }, () =>
    chance(0.5) ? pick(FILES) + ":" + int(1, 900) + ": " + words(int(3, 14)) : words(int(2, 24))).join("\n");

  const tool = () => {
    const failed = chance(0.07);
    const result = (text) => ({ text: failed ? "Error: " + sentence() + "\n" + output(int(1, 6)) : text, isError: failed });
    const r = rand();
    if (r < 0.34) {
      const command = pick(["git status", "npm test", "swift build", "rg -n " + pick(WORDS) + " client", "ls -la " + dirname(pick(FILES)),
        "cd server && npm run build && node dist/cli.js --check " + words(int(2, 30))]);
      return { name: "Bash", input: { command, description: sentence() }, result: result(output(int(1, 220))) };
    }
    if (r < 0.56) return { name: "Read", input: { file_path: "/work/repo/" + pick(FILES) }, result: result(codeLines(int(20, 300))) };
    if (r < 0.72) {
      return { name: "Edit", input: { file_path: "/work/repo/" + pick(FILES), old_string: codeLines(int(1, 12)), new_string: codeLines(int(1, 16)) },
        result: result("The file has been updated.") };
    }
    if (r < 0.84) return { name: "Grep", input: { pattern: pick(WORDS) + "\\(" , path: "client" }, result: result(output(int(0, 80))) };
    if (r < 0.88) return { name: "Write", input: { file_path: "/work/repo/" + pick(FILES), content: codeLines(int(10, 120)) }, result: result("File created.") };
    if (r < 0.92) return { name: "Agent", input: { description: words(int(3, 6)), prompt: markdown(int(2, 5)), subagent_type: "general-purpose" }, result: result(markdown(int(2, 8))) };
    if (r < 0.96) return { name: "WebFetch", input: { url: "https://example.com/" + pick(WORDS) + "/" + pick(WORDS), prompt: sentence() }, result: result(paragraph()) };
    return { name: "mcp__tracker__get_issue", input: { id: int(100, 9999), fields: ["title", "state"] }, result: result(JSON.stringify({ title: words(6), state: "open" }, null, 2)) };
  };

  const rows = [];
  const add = (row) => rows.push({ id: "r" + rows.length, ...row });
  while (rows.length < profile.rows) {
    add({ kind: "user", text: chance(0.2) ? markdown(int(2, 6)) : Array.from({ length: int(1, 4) }, sentence).join(" ") });
    for (let step = int(...profile.steps); step > 0; step--) {
      if (chance(profile.thinking)) add({ kind: "thinking", text: Array.from({ length: int(2, 12) }, sentence).join(" ") });
      if (chance(0.6)) add({ kind: "assistant", text: Array.from({ length: int(1, 2) }, inline).join(" ") });
      for (let n = int(...profile.tools); n > 0; n--) add({ kind: "tool", ...tool() });
    }
    add({ kind: "assistant", text: markdown(int(...profile.answer)) });
    if (chance(0.04)) add({ kind: "system", subtype: "interrupted", text: "Interrupted by the user" });
    add({ kind: "result", durationMs: int(4000, 900000), costUsd: Math.round(rand() * 400) / 100 });
  }
  rows.length = profile.rows;
  return { rows, stream: markdown(60) };
}

const names = process.argv.length > 2 ? process.argv.slice(2) : Object.keys(PROFILES);
mkdirSync(OUT, { recursive: true });
for (const name of names) {
  const profile = PROFILES[name];
  if (!profile) {
    console.error(`unknown fixture ${name}; known: ${Object.keys(PROFILES).join(", ")}`);
    process.exit(1);
  }
  const body = JSON.stringify({ spec: 1, name, ...make(profile) });
  writeFileSync(join(OUT, name + ".json"), body);
  const kinds = {};
  for (const r of JSON.parse(body).rows) kinds[r.kind] = (kinds[r.kind] ?? 0) + 1;
  console.log(`${name}  ${(body.length / 1e6).toFixed(1)} MB  sha256 ${createHash("sha256").update(body).digest("hex").slice(0, 16)}  ${JSON.stringify(kinds)}`);
}
