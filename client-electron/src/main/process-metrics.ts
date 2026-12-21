// What a process can read about other processes of the app without
// devtools: a thread's CPU time and a process's physical footprint. Used by
// the performance overlay (performance-hud.ts) and the benchmark host
// (bench/main.ts). The parsers are pure, for tests; the readers start the
// system's tools and never throw (null when a reading fails).
//
//   macOS    CPU time of the process's first thread (its main thread):
//            `ps -M -o utime=,stime= -p <pid>` (10 ms resolution);
//            physical footprint: `footprint -f bytes --noCategories -p <pid>`
//            (the kernel's phys_footprint, as Activity Monitor's Memory)
//   Linux    /proc/<pid>/task/<pid>/stat (utime + stime, clock ticks of 10 ms)
//   Windows  no thread time (null)

import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';

/** "[[dd-]hh:]mm:ss.cc" (ps's time columns) to ms; null for anything else. */
export function psTimeMs(text: string): number | null {
  let t = String(text).trim();
  if (!/^(\d+-)?(\d+:){1,2}\d+(\.\d+)?$/.test(t)) return null;
  let days = 0;
  const dash = t.indexOf('-');
  if (dash > 0) {
    days = Number(t.slice(0, dash));
    t = t.slice(dash + 1);
  }
  const v = t.split(':').reduce((acc, part) => acc * 60 + Number(part), 0);
  return Number.isFinite(v) ? Math.round((days * 86400 + v) * 1000) : null;
}

/**
 * The first thread's user + system time from `ps -M -o utime=,stime= -p <pid>`,
 * ms. ps lists the process's threads in order, the main thread first; each
 * row ends with the two asked-for columns (the header row does not).
 */
export function parsePsThreads(text: string): number | null {
  for (const line of text.split('\n')) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 2) continue;
    const u = psTimeMs(parts[parts.length - 2]);
    const s = psTimeMs(parts[parts.length - 1]);
    if (u != null && s != null) return u + s;
  }
  return null;
}

/** utime + stime of /proc/<pid>/task/<tid>/stat, ms (USER_HZ 100). */
export function parseProcStat(text: string, ticksPerSecond = 100): number | null {
  // The command name (field 2) is in parentheses and may hold spaces.
  const rest = text.slice(text.lastIndexOf(')') + 2).split(' ');
  // rest[0] is field 3 (state): utime and stime are fields 14 and 15.
  const utime = Number(rest[11]);
  const stime = Number(rest[12]);
  return Number.isFinite(utime) && Number.isFinite(stime) ? ((utime + stime) * 1000) / ticksPerSecond : null;
}

/** pid -> bytes from `footprint` output (one process or several): the kernel's phys_footprint when listed, else the Footprint line. */
export function parseFootprint(text: string): Map<number, number> {
  const out = new Map<number, number>();
  let pid: number | null = null;
  for (const line of text.split('\n')) {
    const head = line.match(/\[(\d+)\]: .*?Footprint: (\d+) B/);
    if (head) {
      pid = Number(head[1]);
      if (!out.has(pid)) out.set(pid, Number(head[2]));
      continue;
    }
    const phys = line.match(/^\s*phys_footprint: (\d+) B/);
    if (phys && pid != null) out.set(pid, Number(phys[1]));
  }
  return out;
}

const run = (file: string, args: string[], timeout = 5000) =>
  new Promise<string | null>((resolve) => execFile(file, args, { maxBuffer: 1 << 24, timeout }, (err, stdout) => resolve(err ? null : String(stdout))));

/** The CPU time of a process's main thread, ms; null where it can't be read. */
export async function mainThreadCpuMs(pid: number, platform = process.platform): Promise<number | null> {
  if (!(pid > 0)) return null;
  if (platform === 'darwin') {
    const out = await run('/bin/ps', ['-M', '-o', 'utime=,stime=', '-p', String(pid)]);
    return out == null ? null : parsePsThreads(out);
  }
  if (platform === 'linux') {
    try {
      return parseProcStat(await readFile(`/proc/${pid}/task/${pid}/stat`, 'utf8'));
    } catch {
      return null;
    }
  }
  return null;
}

/** The physical footprint of each listed process, bytes (macOS); one `footprint` run. Missing pids failed or ended. */
export async function footprints(pids: number[]): Promise<Map<number, number>> {
  if (!pids.length) return new Map();
  const args = ['-f', 'bytes', '--noCategories'];
  for (const pid of pids) args.push('-p', String(pid));
  const out = await run('/usr/bin/footprint', args, 30_000);
  return out == null ? new Map() : parseFootprint(out);
}

/**
 * The footprint of a changing set of processes, cheaply enough to read twice
 * a second: `footprint` walks a process's memory map (some 60 ms of CPU per
 * process, and far more for several processes in one run, which it then
 * compares), so each poll reads the processes not read yet, one run each,
 * or else the one read longest ago. The total adds the latest reading of
 * every live process; null until each was read once.
 */
export class RotatingFootprint {
  private readonly mb = new Map<number, number>();
  private order: number[] = [];
  private readonly read: (pids: number[]) => Promise<Map<number, number>>;

  constructor(read: (pids: number[]) => Promise<Map<number, number>> = footprints) {
    this.read = read;
  }

  /**
   * Reads what is due among `pids` (the app's processes now) and returns the
   * total, MB. A process `footprint` can't read counts as `fallback(pid)` MB
   * (its working set) until a later read succeeds.
   */
  async poll(pids: number[], fallback?: (pid: number) => number | undefined): Promise<number | null> {
    const live = new Set(pids);
    for (const pid of [...this.mb.keys()]) if (!live.has(pid)) this.mb.delete(pid);
    this.order = this.order.filter((p) => live.has(p));
    const missing = pids.filter((p) => !this.mb.has(p));
    const due = missing.length ? missing : this.order.length ? [this.order[0]] : [];
    for (const pid of due) {
      const r = await this.read([pid]);
      const bytes = r.get(pid);
      this.order = this.order.filter((p) => p !== pid);
      const mb = bytes != null ? bytes / 1048576 : fallback?.(pid);
      if (mb == null) continue;
      this.mb.set(pid, mb);
      this.order.push(pid);
    }
    return this.total(pids);
  }

  /** The sum over `pids`, MB; null while any has no reading. */
  total(pids: number[]): number | null {
    let sum = 0;
    for (const pid of pids) {
      const v = this.mb.get(pid);
      if (v == null) return null;
      sum += v;
    }
    return pids.length ? sum : null;
  }
}
