// What the client keeps between opens and launches (the Swift client's
// Stores/LocalCache.swift), so a slow link is not waited on: recently opened
// transcripts (in memory, and on disk), each server's last session list, and
// the images messages refer to.
//
// On disk it lives in `<settings folder>/cache/<server id>/`. The files hold
// conversation text, so directories are 0700 and files 0600; the whole cache
// is capped at 200 MB, least recently used files (by mtime; reads touch it)
// going first. It runs in the network process: every read, write, encode and
// decode happens there, never on the page's main thread.

import { mkdirSync, renameSync, writeFileSync, chmodSync } from 'node:fs';
import { chmod, mkdir, readdir, readFile, rename, rm, stat, unlink, utimes, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { GitHubReferences, type GitHubReferenceHistory } from '../shared/github-refs.ts';
import type { Entry, Summary } from '../shared/wire.ts';

/** A session's transcript as last seen (Swift CachedTranscript, same JSON shape). */
export interface CachedTranscript {
  gen: string;
  lastSeq: number;
  hasMore: boolean;
  entries: Entry[];
  /** Every entry's seq belongs to `gen`. False when older entries were kept from a copy of an earlier generation: those are paged by uuid. */
  seqsMatchGen?: boolean;
  referenceHistory?: GitHubReferenceHistory;
}

/** Something that can say what its transcript is now (a live session stream), kept in memory instead of a copy. */
export interface TranscriptSource {
  current(): CachedTranscript | null;
}

export const LIMITS = {
  /** Transcripts kept in memory per server. */
  memorySessions: 30,
  /** Entries kept per transcript in memory, and on disk. */
  memoryEntries: 600,
  diskEntries: 200,
  /** Bytes on disk; trimmed to 90% when over. */
  disk: 200 * 1024 * 1024,
  /** Image bytes kept in memory (the Swift NSCache has no fixed cap; this one needs one). */
  memoryImages: 64 * 1024 * 1024,
  /** Pauses before writing: a transcript, a session list. */
  transcriptDelay: 2000,
  sessionsDelay: 5000,
  /** The first trim after launch, and the least time between two. */
  firstTrim: 10_000,
  trimEvery: 60_000,
};

/** Ids and keys as file names: anything but ASCII letters, digits, "-" and "_" becomes "_". */
export function fileName(s: string): string {
  return s.replace(/[^A-Za-z0-9_-]/g, '_');
}

/**
 * The last `limit` entries, with `hasMore` set and the GitHub references of
 * the dropped rows folded into `referenceHistory` (Swift keepingLast).
 */
export function keepingLast(t: CachedTranscript, limit: number): CachedTranscript {
  if (t.entries.length <= limit) return t;
  const start = t.entries.length - limit;
  return { ...t, referenceHistory: historyBefore(t, start), entries: t.entries.slice(start), hasMore: true };
}

/** The references preceding entry `index` of `t`. */
export function historyBefore(t: CachedTranscript, index: number): GitHubReferenceHistory {
  const base = t.hasMore ? (t.referenceHistory ?? { before: t.entries[0]?.uuid ?? null, references: [] }) : { before: null, references: [] };
  const refs = new GitHubReferences(base.references);
  refs.append(t.entries.slice(0, index));
  return { before: base.before ?? null, references: refs.values };
}

interface PendingWrite {
  timer: ReturnType<typeof setTimeout> | null;
  path: string;
  encode: () => string | Uint8Array | null;
}

export class LocalCache {
  readonly root: string;
  private memory = new Map<string, Map<string, CachedTranscript | TranscriptSource>>();
  private writes = new Map<string, PendingWrite>();
  private lastTrim = 0;
  private trimTimer: ReturnType<typeof setTimeout> | null = null;
  private images = new Map<string, Uint8Array>();
  private imageBytes = 0;
  /** Bumped by clear(): writes and reads that started before it are dropped. */
  private epoch = 0;
  private readonly now: () => number;

  constructor(root: string, opts: { now?: () => number; trimAtStart?: boolean } = {}) {
    this.root = root;
    this.now = opts.now ?? Date.now;
    // Old files from a previous run count against the cap too.
    if (opts.trimAtStart !== false) {
      this.trimTimer = setTimeout(() => {
        this.trimTimer = null;
        this.trimSoon();
      }, LIMITS.firstTrim);
      this.trimTimer.unref?.();
    }
  }

  // ---- transcripts -------------------------------------------------------------

  /** The copy in memory, else the one on disk (whose mtime is touched), else null. */
  async transcript(server: string, session: string): Promise<CachedTranscript | null> {
    const m = this.memoryTranscript(server, session);
    if (m) return m;
    const epoch = this.epoch;
    const path = this.transcriptPath(server, session);
    let t: CachedTranscript;
    try {
      const text = await readFile(path, 'utf8');
      await utimes(path, new Date(), new Date()).catch(() => {});
      t = JSON.parse(text) as CachedTranscript;
      if (typeof t.gen !== 'string' || !Array.isArray(t.entries)) return null;
    } catch {
      return null;
    }
    if (epoch !== this.epoch) return null;
    // A live copy may have been stored while the disk was read.
    const now = this.memoryTranscript(server, session);
    if (now) return now;
    this.remember(server, session, t);
    return t;
  }

  /** The copy kept in memory, without waiting for the disk. */
  memoryTranscript(server: string, session: string): CachedTranscript | null {
    const v = this.memory.get(server)?.get(session);
    if (!v) return null;
    this.remember(server, session, v);
    const t = 'current' in v ? v.current() : v;
    return t ? keepingLast(t, LIMITS.memoryEntries) : null;
  }

  /**
   * Keeps the transcript in memory now and writes it to disk after a pause
   * (right away with `flush`). A source is asked for its transcript only when
   * it is read or written, so a stream can store on every event for free.
   */
  store(server: string, session: string, t: CachedTranscript | TranscriptSource, flush = false): void {
    this.remember(server, session, t);
    this.write(this.transcriptPath(server, session), `${server}/${session}`, flush ? 0 : LIMITS.transcriptDelay, () => {
      const cur = 'current' in t ? t.current() : t;
      if (!cur) return null;
      return JSON.stringify(keepingLast(keepingLast(cur, LIMITS.memoryEntries), LIMITS.diskEntries));
    });
  }

  private remember(server: string, session: string, t: CachedTranscript | TranscriptSource): void {
    let m = this.memory.get(server);
    if (!m) this.memory.set(server, (m = new Map()));
    // A Map iterates in insertion order: delete and set moves it to the end (most recent).
    m.delete(session);
    m.set(session, t);
    while (m.size > LIMITS.memorySessions) m.delete(m.keys().next().value!);
  }

  // ---- session lists -------------------------------------------------------------

  /** The server's session list as last seen, for the sidebar while it connects. */
  async sessions(server: string): Promise<Summary[] | null> {
    try {
      const list = JSON.parse(await readFile(join(this.serverDir(server), 'sessions.json'), 'utf8'));
      return Array.isArray(list) ? (list as Summary[]) : null;
    } catch {
      return null;
    }
  }

  /** Writes the list after a 5 s pause; `list` is called then, so frequent updates cost nothing. */
  storeSessions(server: string, list: () => Summary[]): void {
    this.write(join(this.serverDir(server), 'sessions.json'), `${server}/sessions`, LIMITS.sessionsDelay, () => JSON.stringify(list()));
  }

  // ---- images --------------------------------------------------------------------

  /** Image bytes from memory, else disk (touching its mtime). Keys never change, so a copy never goes stale. */
  async image(server: string, session: string, key: string): Promise<Uint8Array | null> {
    const k = `${server}/${session}/${key}`;
    const m = this.images.get(k);
    if (m) {
      this.images.delete(k);
      this.images.set(k, m);
      return m;
    }
    const path = this.imagePath(server, session, key);
    try {
      const data = new Uint8Array(await readFile(path));
      await utimes(path, new Date(), new Date()).catch(() => {});
      this.rememberImage(k, data);
      return data;
    } catch {
      return null;
    }
  }

  storeImage(server: string, session: string, key: string, data: Uint8Array): void {
    this.rememberImage(`${server}/${session}/${key}`, data);
    const epoch = this.epoch;
    const path = this.imagePath(server, session, key);
    void writePrivate(path, data, () => epoch === this.epoch).then(() => this.trimSoon());
  }

  private rememberImage(k: string, data: Uint8Array): void {
    const old = this.images.get(k);
    if (old) {
      this.images.delete(k);
      this.imageBytes -= old.byteLength;
    }
    if (data.byteLength > LIMITS.memoryImages) return;
    this.images.set(k, data);
    this.imageBytes += data.byteLength;
    for (const [key, v] of this.images) {
      if (this.imageBytes <= LIMITS.memoryImages) break;
      this.images.delete(key);
      this.imageBytes -= v.byteLength;
    }
  }

  // ---- size and clearing --------------------------------------------------------------

  /** Bytes on disk. */
  async size(): Promise<number> {
    let total = 0;
    for (const f of await files(this.root)) total += f.size;
    return total;
  }

  /** Drops everything, in memory and on disk. */
  async clear(): Promise<void> {
    this.epoch++;
    for (const w of this.writes.values()) if (w.timer) clearTimeout(w.timer);
    this.writes.clear();
    this.memory.clear();
    this.images.clear();
    this.imageBytes = 0;
    await rm(this.root, { recursive: true, force: true });
  }

  /** Writes what is waiting out its pause now, synchronously (the app is quitting). */
  flushAll(): void {
    const pending = [...this.writes.values()];
    this.writes.clear();
    for (const w of pending) {
      if (w.timer) clearTimeout(w.timer);
      let data: string | Uint8Array | null;
      try {
        data = w.encode();
      } catch {
        continue;
      }
      if (data == null) continue;
      try {
        mkdirSync(dirname(w.path), { recursive: true, mode: 0o700 });
        const tmp = `${w.path}.tmp-${process.pid}`;
        writeFileSync(tmp, data, { mode: 0o600 });
        chmodSync(tmp, 0o600);
        renameSync(tmp, w.path);
      } catch {}
    }
  }

  /** Writes not done yet (tests). */
  get pendingWrites(): number {
    return this.writes.size;
  }

  // ---- files -----------------------------------------------------------------------------

  serverDir(server: string): string {
    return join(this.root, fileName(server));
  }

  transcriptPath(server: string, session: string): string {
    return join(this.serverDir(server), 'transcripts', fileName(session) + '.json');
  }

  imagePath(server: string, session: string, key: string): string {
    return join(this.serverDir(server), 'images', fileName(session) + '-' + fileName(key));
  }

  /** Debounced: a new write for the same key restarts the pause. */
  private write(path: string, key: string, delay: number, encode: () => string | Uint8Array | null): void {
    const old = this.writes.get(key);
    if (old?.timer) clearTimeout(old.timer);
    const w: PendingWrite = { timer: null, path, encode };
    this.writes.set(key, w);
    const epoch = this.epoch;
    const run = () => {
      w.timer = null;
      if (this.writes.get(key) !== w) return;
      this.writes.delete(key);
      let data: string | Uint8Array | null;
      try {
        data = encode();
      } catch {
        return;
      }
      if (data == null) return;
      void writePrivate(path, data, () => epoch === this.epoch).then(() => this.trimSoon());
    };
    if (delay > 0) {
      w.timer = setTimeout(run, delay);
      w.timer.unref?.();
    } else run();
  }

  /** At most once a minute: drops the least recently used files until the cache is under 90% of its limit. */
  trimSoon(): Promise<void> {
    if (this.now() - this.lastTrim <= LIMITS.trimEvery) return Promise.resolve();
    this.lastTrim = this.now();
    return this.trim();
  }

  async trim(limit = LIMITS.disk): Promise<void> {
    const list = await files(this.root);
    let total = list.reduce((n, f) => n + f.size, 0);
    if (total <= limit) return;
    list.sort((a, b) => a.used - b.used);
    for (const f of list) {
      if (total <= (limit * 9) / 10) break;
      await unlink(f.path).catch(() => {});
      total -= f.size;
    }
  }

  dispose(): void {
    if (this.trimTimer) clearTimeout(this.trimTimer);
    for (const w of this.writes.values()) if (w.timer) clearTimeout(w.timer);
  }
}

/** Atomic write, directory 0700, file 0600. `still()` false: the cache was cleared meanwhile, skip. */
async function writePrivate(path: string, data: string | Uint8Array, still: () => boolean): Promise<void> {
  try {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    if (!still()) return;
    const tmp = `${path}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
    await writeFile(tmp, data, { mode: 0o600 });
    await chmod(tmp, 0o600);
    if (!still()) {
      await unlink(tmp).catch(() => {});
      return;
    }
    await rename(tmp, path);
  } catch {}
}

async function files(root: string): Promise<{ path: string; size: number; used: number }[]> {
  const out: { path: string; size: number; used: number }[] = [];
  const walk = async (dir: string) => {
    let names: string[];
    try {
      names = await readdir(dir);
    } catch {
      return;
    }
    for (const n of names) {
      const p = join(dir, n);
      try {
        const s = await stat(p);
        if (s.isDirectory()) await walk(p);
        else if (s.isFile()) out.push({ path: p, size: s.size, used: s.mtimeMs });
      } catch {}
    }
  };
  await walk(root);
  return out;
}
