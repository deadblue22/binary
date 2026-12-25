// Transcript worker: parses entries (JSON text from the network process),
// keeps each open session's item model (tool calls paired with results) and
// prepares rows (Markdown parsed once, summaries, height estimates), so none
// of that runs on the renderer's main thread.

import { fixtureEntries, type FixtureRow } from './fixture.ts';
import { TranscriptModel, type ItemOp } from './items.ts';
import { prepareItem, type PreparedRow } from './prep.ts';
import type { FromWorker, PackedOp, PackedRows, ToWorker } from './worker-protocol.ts';
import type { Entry } from '../../shared/wire.ts';
import { OutgoingSettler } from '../state/outgoing.ts';
import { setTranslations } from '../../shared/i18n.ts';

interface View {
  model: TranscriptModel;
  colWidth: number;
  cwd?: string;
  home?: string;
  fixture?: FixtureRow[];
  outgoing: OutgoingSettler;
}

type UserItem = { id: string; text: string };

/** Include paged rows so a later send acknowledgement cannot claim them. */
function newUserRows(ops: ItemOp[]): UserItem[] {
  const out: UserItem[] = [];
  for (const op of ops) if ('items' in op) for (const it of op.items) if (it.kind === 'user') out.push(it);
  return out;
}

const views = new Map<number, View>();
const encoder = new TextEncoder();
const post = (m: FromWorker, transfer: Transferable[] = []) => (self as unknown as Worker).postMessage(m, transfer);

function pack(view: number, v: View, ops: ItemOp[], source: 'live' | 'sync' | 'stored' = 'stored'): void {
  const bodies: string[] = [];
  const packedOps: PackedOp[] = [];
  const rowsOf = (rows: PreparedRow[]): PackedRows => {
    const offsets = new Uint32Array(rows.length + 1);
    const metas = rows.map((r) => {
      bodies.push(r.body);
      return r.meta;
    });
    return { metas, offsets };
  };
  const pending: { rows: PackedRows; start: number }[] = [];
  const ctx = { cwd: v.cwd, home: v.home };
  for (const op of ops) {
    const start = bodies.length;
    if (op.op === 'remove') {
      packedOps.push(op);
      continue;
    }
    const items = op.op === 'update' ? [op.item] : op.items;
    const rows = rowsOf(items.map((it) => prepareItem(it, v.colWidth, ctx)));
    pending.push({ rows, start });
    const pos = items[0]?.pos ?? (op.op === 'prepend' ? v.model.items[0]?.pos ?? 0 : 0);
    if (op.op === 'update') packedOps.push({ op: 'update', pos: op.pos, rows });
    else if (op.op === 'append') packedOps.push({ op: 'append', rows, pos });
    else packedOps.push({ op: op.op, rows, hasMore: op.hasMore, pos });
  }
  let bytes = 0;
  for (const b of bodies) bytes += b.length * 3;
  const buf = new Uint8Array(bytes);
  const at = new Uint32Array(bodies.length + 1);
  let pos = 0;
  for (let j = 0; j < bodies.length; j++) {
    at[j] = pos;
    pos += encoder.encodeInto(bodies[j], buf.subarray(pos)).written;
  }
  at[bodies.length] = pos;
  for (const { rows, start } of pending) for (let j = 0; j < rows.offsets.length; j++) rows.offsets[j] = at[start + j];
  const out = buf.slice(0, pos).buffer;
  const settled = v.outgoing.list.length ? v.outgoing.settle(newUserRows(ops), source) : [];
  post({ type: 'ops', view, ops: packedOps, buf: out, firstSeq: v.model.firstSeq, ...(settled.length && { settled }) }, [out]);
}

self.onmessage = async (e: MessageEvent<ToWorker>) => {
  const m = e.data;
  try {
    if (m.type === 'lang') {
      setTranslations(m.table);
      return;
    }
    if (m.type === 'open') {
      views.set(m.view, { model: new TranscriptModel(m.agy), colWidth: m.colWidth, cwd: m.cwd, home: m.home, outgoing: new OutgoingSettler() });
      return;
    }
    if (m.type === 'close') {
      views.delete(m.view);
      return;
    }
    const v = views.get(m.view);
    if (!v) return;
    switch (m.type) {
      case 'snapshot':
        pack(m.view, v, v.model.reset(JSON.parse(m.json) as Entry[], m.hasMore), m.cached ? 'stored' : 'sync');
        break;
      case 'entries':
        pack(m.view, v, v.model.append(JSON.parse(m.json) as Entry[]), m.catchUp ? 'sync' : 'live');
        break;
      case 'page':
        pack(m.view, v, v.model.prepend(JSON.parse(m.json) as Entry[], m.hasMore));
        break;
      case 'outgoing': {
        const before: string[] = [];
        for (const it of v.model.items) if (it.kind === 'user') before.push(it.id);
        v.outgoing.add(m.id, m.text, before);
        break;
      }
      case 'outgoingSent': {
        v.outgoing.markSent(m.id);
        // Its copy may have arrived before the server's answer did.
        const ids = v.outgoing.settle(v.model.items.filter((it): it is Extract<typeof it, { kind: 'user' }> => it.kind === 'user'));
        if (ids.length) post({ type: 'settled', view: m.view, ids });
        break;
      }
      case 'outgoingDrop':
        v.outgoing.remove(m.id);
        break;
      case 'find':
        post({ type: 'found', view: m.view, req: m.req, ids: v.model.find(m.query, m.options) });
        break;
      case 'fixture': {
        const res = await fetch(m.url);
        const fixture = (await res.json()) as { name: string; rows: FixtureRow[]; stream: string };
        v.fixture = fixture.rows;
        post({ type: 'fixture', view: m.view, rows: fixture.rows.length, name: fixture.name, stream: fixture.stream });
        break;
      }
      case 'fixturePage': {
        const rows = v.fixture!;
        const entries = fixtureEntries(rows, m.from, m.to);
        pack(m.view, v, m.reset ? v.model.reset(entries, m.from > 0) : v.model.prepend(entries, m.from > 0));
        break;
      }
    }
  } catch (err) {
    post({ type: 'error', view: 'view' in m ? m.view : 0, message: (err as Error).message });
  }
};
