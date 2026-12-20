// The app's log: <settings folder>/logs/binary-electron.log, rotated at 1 MB
// (binary-electron.1.log … .3.log kept), for what goes wrong in a packaged
// app, whose stdout and stderr go nowhere. Help → Show Log in Finder reveals it.
//
// What it holds (one line each: time, source, level, text):
// - main: start (version, Electron, packaged or not), console warnings and
//   errors, uncaught exceptions and unhandled rejections, the network
//   process ending, renderers and helpers crashing or hanging;
// - net: the network process's output, and each server's connection going
//   online or offline (with the reason: "Connection refused", "Invalid token");
// - renderer: the pages' console errors, first line only, cut to 300 characters.
//
// What it never holds: tokens (every saved token, `Bearer …`, `bin_…` and
// GitHub `gh?_…` strings are replaced by "[token]" before a line is written), message text,
// transcripts or file contents (nothing logs them; a page's error is cut to
// its first line). Lines over the rate limit (200 a minute) are counted, not written.

import { appendFileSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';

export type LogSource = 'main' | 'net' | 'renderer';
export type LogLevel = 'info' | 'warn' | 'error';

export const LOG_NAME = 'binary-electron.log';

export interface LogOptions {
  maxBytes?: number;
  /** Rotated files kept besides the current one. */
  keep?: number;
  /** Lines per minute before the rest are only counted. */
  perMinute?: number;
  now?: () => number;
}

/** Replaces tokens in `text`: the given secrets, `Bearer …` values, binaryd's `bin_…` tokens and GitHub's (`gho_…`, `ghp_…`, `github_pat_…`, from `gh auth token`). */
export function scrub(text: string, secrets: Iterable<string> = []): string {
  let out = text;
  for (const s of secrets) if (s && s.length >= 8) out = out.split(s).join('[token]');
  return out.replace(/(Bearer\s+)[^\s"',;]+/gi, '$1[token]').replace(/\bbin_[A-Za-z0-9_-]{8,}/g, '[token]').replace(/\b(gh[opsur]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,})/g, '[token]');
}

/** A page's console message as the log keeps it: its first line, at most `max` characters. */
export function firstLine(text: string, max = 300): string {
  const line = text.split('\n', 1)[0].trim();
  return line.length > max ? line.slice(0, max - 1) + '…' : line;
}

export class AppLog {
  readonly dir: string;
  readonly path: string;
  private readonly maxBytes: number;
  private readonly keep: number;
  private readonly perMinute: number;
  private readonly now: () => number;
  private secrets: string[] = [];
  private size = -1;
  private windowStart = 0;
  private lines = 0;
  private dropped = 0;

  constructor(dir: string, opts: LogOptions = {}) {
    this.dir = dir;
    this.path = join(dir, LOG_NAME);
    this.maxBytes = opts.maxBytes ?? 1_000_000;
    this.keep = opts.keep ?? 3;
    this.perMinute = opts.perMinute ?? 200;
    this.now = opts.now ?? Date.now;
  }

  /** The tokens to keep out of the log (the saved servers'). */
  setSecrets(tokens: string[]): void {
    this.secrets = tokens.filter((t) => t && t.length >= 8);
  }

  info(source: LogSource, text: string): void {
    this.write(source, 'info', text);
  }

  warn(source: LogSource, text: string): void {
    this.write(source, 'warn', text);
  }

  error(source: LogSource, text: string): void {
    this.write(source, 'error', text);
  }

  write(source: LogSource, level: LogLevel, text: string): void {
    const now = this.now();
    if (now - this.windowStart >= 60_000) {
      const dropped = this.dropped;
      this.windowStart = now;
      this.lines = 0;
      this.dropped = 0;
      if (dropped) this.append(now, 'main', 'warn', `${dropped} log lines left out (over ${this.perMinute} a minute)`);
    }
    if (++this.lines > this.perMinute) {
      this.dropped++;
      return;
    }
    this.append(now, source, level, scrub(text, this.secrets).slice(0, 4000));
  }

  private append(now: number, source: LogSource, level: LogLevel, text: string): void {
    const line = `${new Date(now).toISOString()} ${source} ${level} ${text.replace(/\r?\n/g, '\n    ')}\n`;
    try {
      if (this.size < 0) {
        mkdirSync(this.dir, { recursive: true, mode: 0o700 });
        try {
          this.size = statSync(this.path).size;
        } catch {
          this.size = 0;
        }
      }
      if (this.size + line.length > this.maxBytes && this.size > 0) this.rotate();
      appendFileSync(this.path, line, { mode: 0o600 });
      this.size += Buffer.byteLength(line);
    } catch {
      // A log that cannot be written must not take the app down.
    }
  }

  private rotate(): void {
    const name = (n: number) => join(this.dir, n ? LOG_NAME.replace(/\.log$/, `.${n}.log`) : LOG_NAME);
    rmSync(name(this.keep), { force: true });
    for (let n = this.keep - 1; n >= 0; n--) {
      try {
        renameSync(name(n), name(n + 1));
      } catch {}
    }
    this.size = 0;
  }
}
