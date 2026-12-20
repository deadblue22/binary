// REST and SSE client for one binaryd (docs/DESIGN.md 3.5). Runs in the
// network process, the only place that holds the server's token.

import { readSse, type SseMessage } from './sse.ts';

export class ApiError extends Error {
  readonly status: number;
  constructor(message: string, status = 0) {
    super(message);
    this.status = status;
  }
}

export interface ApiOptions {
  /** Accept-Language for activity and error text the server words. */
  lang?: string;
  /** Request timeout in ms (not for streams). */
  timeoutMs?: number;
  fetch?: typeof fetch;
}

export class ApiClient {
  readonly base: string;
  private readonly token: string;
  private readonly lang: string;
  private readonly timeoutMs: number;
  private readonly fetch: typeof fetch;

  constructor(url: string, token: string, opts: ApiOptions = {}) {
    let u: URL;
    try {
      u = new URL(url.trim());
    } catch {
      throw new ApiError('Invalid URL');
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new ApiError('Invalid URL');
    this.base = u.origin + u.pathname.replace(/\/+$/, '');
    this.token = token;
    this.lang = opts.lang ?? 'en';
    this.timeoutMs = opts.timeoutMs ?? 30_000;
    this.fetch = opts.fetch ?? fetch;
  }

  url(path: string, query?: Record<string, string | number | undefined>): string {
    let s = `${this.base}/api/v1${path}`;
    const q = Object.entries(query ?? {}).filter(([, v]) => v !== undefined && v !== '');
    if (q.length) s += '?' + q.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`).join('&');
    return s;
  }

  headers(extra: Record<string, string> = {}): Record<string, string> {
    return {
      Authorization: `Bearer ${this.token}`,
      // Opt in to every agent's sessions and the multi-agent event stream.
      'X-Binary-Agents': '1',
      'Accept-Language': this.lang,
      'Accept-Encoding': 'gzip',
      ...extra,
    };
  }

  /** A JSON request; throws ApiError with the server's message on failure. */
  async request<T>(method: string, path: string, opts: { query?: Record<string, string | number | undefined>; body?: unknown } = {}): Promise<T> {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), this.timeoutMs);
    let res: Response;
    try {
      res = await this.fetch(this.url(path, opts.query), {
        method,
        headers: this.headers(opts.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        body: opts.body !== undefined ? JSON.stringify(opts.body) : method === 'POST' ? '{}' : undefined,
        signal: ctl.signal,
      });
    } catch (err) {
      throw new ApiError(ctl.signal.aborted ? 'Request timed out' : networkMessage(err));
    } finally {
      clearTimeout(timer);
    }
    const text = await res.text();
    if (!res.ok) {
      let msg = `HTTP ${res.status}`;
      try {
        msg = (JSON.parse(text) as { error?: string }).error || msg;
      } catch {}
      throw new ApiError(res.status === 401 ? 'Invalid token' : msg, res.status);
    }
    return (text ? JSON.parse(text) : {}) as T;
  }

  get<T>(path: string, query?: Record<string, string | number | undefined>): Promise<T> {
    return this.request<T>('GET', path, { query });
  }

  post<T>(path: string, body?: unknown): Promise<T> {
    return this.request<T>('POST', path, { body });
  }

  /**
   * Opens an SSE stream and reads it until it ends, the signal aborts or
   * nothing (not even a ping; the server pings every 15 s) arrives for
   * `idleMs`. Resolves when the stream ends; rejects with ApiError on an
   * HTTP error.
   */
  async stream(path: string, query: Record<string, string | number | undefined>, signal: AbortSignal, onMessage: (m: SseMessage) => void, onOpen?: () => void, idleMs = 45_000): Promise<void> {
    const ctl = new AbortController();
    const abort = () => ctl.abort();
    signal.addEventListener('abort', abort, { once: true });
    let idle: ReturnType<typeof setTimeout> | undefined;
    const touch = () => {
      if (idle) clearTimeout(idle);
      idle = setTimeout(() => ctl.abort(), idleMs);
    };
    try {
      touch();
      let res: Response;
      try {
        res = await this.fetch(this.url(path, query), { headers: this.headers({ Accept: 'text/event-stream' }), signal: ctl.signal });
      } catch (err) {
        throw new ApiError(ctl.signal.aborted && !signal.aborted ? 'Connection timed out' : networkMessage(err));
      }
      if (!res.ok || !res.body) {
        const text = await res.text().catch(() => '');
        let msg = `HTTP ${res.status}`;
        try {
          msg = (JSON.parse(text) as { error?: string }).error || msg;
        } catch {}
        throw new ApiError(res.status === 401 ? 'Invalid token' : msg, res.status);
      }
      onOpen?.();
      try {
        await readSse(res.body, onMessage, touch);
      } catch (err) {
        if (signal.aborted) return;
        throw new ApiError(ctl.signal.aborted ? 'Connection timed out' : networkMessage(err));
      }
      if (!signal.aborted) throw new ApiError('Connection closed');
    } finally {
      if (idle) clearTimeout(idle);
      signal.removeEventListener('abort', abort);
    }
  }
}

function networkMessage(err: unknown): string {
  const e = err as { cause?: { code?: string; message?: string }; message?: string };
  const code = e?.cause?.code;
  if (code === 'ECONNREFUSED') return 'Connection refused';
  if (code === 'ENOTFOUND') return 'Server not found';
  if (code === 'ECONNRESET') return 'Connection reset';
  return e?.cause?.message || e?.message || String(err);
}

/** Retries with exponential backoff: 1 s doubling up to `max` seconds. */
export class Backoff {
  private delay = 1;
  private readonly max: number;
  constructor(max = 15) {
    this.max = max;
  }
  reset(): void {
    this.delay = 1;
  }
  next(): number {
    const d = this.delay;
    this.delay = Math.min(this.delay * 2, this.max);
    return d * 1000;
  }
}
