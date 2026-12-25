// Messages between the renderer's main thread and the transcript worker.
// Entries arrive as JSON text straight from the network process; rows go
// back as small metadata plus one transferred UTF-8 buffer of heavy text per
// batch, decoded only when a row is mounted or opened.

import type { FindOptions } from './items.ts';
import type { RowMeta } from './prep.ts';

export type ToWorker =
  | { type: 'open'; view: number; agy?: boolean; colWidth: number; cwd?: string; home?: string }
  | { type: 'close'; view: number }
  | { type: 'snapshot'; view: number; json: string; hasMore: boolean; cached?: boolean }
  | { type: 'entries'; view: number; json: string; catchUp?: boolean }
  | { type: 'page'; view: number; json: string; hasMore: boolean }
  /** An outgoing message shown until its copy arrives (state/outgoing.ts); settled ids come back with `ops` or `settled`. */
  | { type: 'outgoing'; view: number; id: string; text: string }
  | { type: 'outgoingSent'; view: number; id: string }
  | { type: 'outgoingDrop'; view: number; id: string }
  /** Find in the loaded rows (⌘F); answered with `found` and the same `req`. */
  | { type: 'find'; view: number; req: number; query: string; options: FindOptions }
  /** Benchmark only: load a fixture (bench/SPEC.md) and serve it as entries. */
  | { type: 'fixture'; view: number; url: string }
  | { type: 'fixturePage'; view: number; from: number; to: number; reset: boolean }
  /** The UI language's table (zh-Hans.json), or none for English (shared/i18n.ts). */
  | { type: 'lang'; table: Record<string, string> | undefined };

/** Rows of one op: metadata, and [start, end) byte ranges in the batch buffer. */
export interface PackedRows {
  metas: RowMeta[];
  offsets: Uint32Array;
}

/**
 * Rows are keyed by position (items.ts): a reset numbers them from 0, an
 * append continues after the last, a prepend ends just before the first.
 * `pos` is the position of the op's first row.
 */
export type PackedOp =
  | { op: 'reset'; rows: PackedRows; hasMore: boolean; pos: number }
  | { op: 'append'; rows: PackedRows; pos: number }
  | { op: 'prepend'; rows: PackedRows; hasMore: boolean; pos: number }
  | { op: 'update'; pos: number; rows: PackedRows }
  | { op: 'remove'; pos: number };

export type FromWorker =
  | { type: 'ops'; view: number; ops: PackedOp[]; buf: ArrayBuffer; firstSeq: number; settled?: string[] }
  /** Outgoing messages whose copy is now among the rows. */
  | { type: 'settled'; view: number; ids: string[] }
  | { type: 'found'; view: number; req: number; ids: string[] }
  | { type: 'fixture'; view: number; rows: number; name: string; stream: string }
  | { type: 'error'; view: number; message: string };
