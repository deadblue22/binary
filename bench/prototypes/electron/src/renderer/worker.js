// Loader worker: reads and parses the fixture, and prepares rows on request
// (Markdown parsed to HTML once, summaries, height estimates) so none of that
// runs on the renderer's main thread. Heavy text goes back as one UTF-8
// ArrayBuffer per batch (transferred, not copied).

import { prepareRow } from "../shared/prep.js";

let rows = null;
let colWidth = 820;
const encoder = new TextEncoder();

function prepare(from, to) {
  const meta = new Array(to - from);
  const bodies = new Array(to - from);
  let bytes = 0;
  for (let i = from; i < to; i++) {
    const p = prepareRow(rows[i], colWidth);
    bodies[i - from] = p.body ?? "";
    p.body = undefined;
    meta[i - from] = p;
    bytes += bodies[i - from].length * 3;
  }
  const buf = new Uint8Array(bytes);
  const offsets = new Uint32Array(to - from + 1);
  let pos = 0;
  for (let j = 0; j < bodies.length; j++) {
    offsets[j] = pos;
    pos += encoder.encodeInto(bodies[j], buf.subarray(pos)).written;
  }
  offsets[bodies.length] = pos;
  const packed = buf.slice(0, pos).buffer;
  return { meta, packed, offsets };
}

self.onmessage = async (e) => {
  const m = e.data;
  if (m.type === "load") {
    colWidth = m.colWidth;
    const res = await fetch(m.url);
    const text = await res.text();
    const fixture = JSON.parse(text);
    rows = fixture.rows;
    self.postMessage({ type: "meta", count: rows.length, name: fixture.name, stream: fixture.stream });
  } else if (m.type === "prepare") {
    const { meta, packed, offsets } = prepare(m.from, m.to);
    self.postMessage({ type: "rows", req: m.req, from: m.from, to: m.to, meta, packed, offsets }, [packed, offsets.buffer]);
    // Every row has been handed over: the parsed fixture is no longer needed.
    if (m.from === 0) rows = null;
  }
};
