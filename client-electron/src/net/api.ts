// REST and SSE client for one binaryd (the Swift client's Network/APIClient.swift).
// Runs in the network process, the only place that holds the server's token.
//
// Every request carries the token, `X-Binary-Agents: 1` and the UI
// language; a body goes as JSON (POST without one sends `{}`). A non-2xx
// answer becomes ApiError(body.error, or the status text, status). Streams
// need a 200 (401 reads "Invalid token"), read `data:` lines, end with
// "Connection closed", and count as dead after 45 s without a byte (the
// server pings every 15 s).

import { readSse, type SseMessage } from './sse.ts';

export class ApiError extends Error {
  readonly status: number;
  /** No answer from the server (refused, reset, timed out): not an error it sent. */
  readonly network: boolean;
  constructor(message: string, status = 0, network = false) {
    super(message);
    this.status = status;
    this.network = network;
  }
}

/** Accept-Language for a UI language: the server words activity, errors and notices in it. */
export function acceptLanguage(lang: string): string {
  return lang === 'zh' || lang.startsWith('zh-') ? 'zh-CN,zh;q=0.9,en;q=0.5' : 'en';
}

/** Status texts as Foundation words them (HTTPURLResponse.localizedString). */
export function statusText(status: number): string {
  const t: Record<number, string> = {
    400: 'bad request', 401: 'unauthorized', 403: 'forbidden', 404: 'not found', 405: 'method not allowed', 408: 'request timed out',
    409: 'conflict', 410: 'no longer exists', 413: 'request too large', 429: 'too many requests', 500: 'internal server error',
    501: 'unimplemented', 502: 'bad gateway', 503: 'service unavailable', 504: 'gateway timed out',
  };
  return t[status] ?? (status >= 500 ? 'server error' : status >= 400 ? 'client error' : status >= 300 ? 'redirected' : 'success');
}

export interface ApiOptions {
  /** The UI language ('en' or 'zh'). */
  lang?: string;
  /** Request timeout in ms (not for streams). */
  timeoutMs?: number;
  fetch?: typeof fetch;
}

export type Query = Record<string, string | number | undefined>;

export class ApiClient {
  readonly base: string;
  private readonly token: string;
  private lang: string;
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
    // A base path is kept: <base>/api/v1/<path>.
    this.base = u.origin + u.pathname.replace(/\/+$/, '');
    this.token = token;
    this.lang = opts.lang ?? 'en';
    this.timeoutMs = opts.timeoutMs ?? 30_000;
    this.fetch = opts.fetch ?? fetch;
  }

  setLanguage(lang: string): void {
    this.lang = lang;
  }

  /** Query keys sorted, as the Swift client sends them. */
  url(path: string, query?: Query): string {
    let s = `${this.base}/api/v1${path}`;
    const q = Object.entries(query ?? {}).filter(([, v]) => v !== undefined).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    if (q.length) s += '?' + q.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`).join('&');
    return s;
  }

  headers(extra: Record<string, string> = {}): Record<string, string> {
    return {
      Authorization: `Bearer ${this.token}`,
      // Opt in to every agent's sessions and the multi-agent event stream.
      'X-Binary-Agents': '1',
      'Accept-Language': acceptLanguage(this.lang),
      'Accept-Encoding': 'gzip',
      ...extra,
    };
  }

  private async send(method: string, path: string, query: Query | undefined, body: string | undefined, timeoutMs = this.timeoutMs): Promise<Response> {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    try {
      return await this.fetch(this.url(path, query), {
        method,
        headers: this.headers(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        body,
        signal: ctl.signal,
      });
    } catch (err) {
      throw new ApiError(ctl.signal.aborted ? 'Request timed out' : networkMessage(err), 0, true);
    } finally {
      clearTimeout(timer);
    }
  }

  /** A JSON request; throws ApiError with the server's message on failure. */
  async request<T>(method: string, path: string, opts: { query?: Query; body?: unknown; timeoutMs?: number } = {}): Promise<T> {
    const body = opts.body !== undefined ? JSON.stringify(opts.body) : method === 'POST' ? '{}' : undefined;
    const res = await this.send(method, path, opts.query, body, opts.timeoutMs);
    let text: string;
    try {
      text = await res.text();
    } catch (err) {
      throw new ApiError(networkMessage(err), 0, true);
    }
    if (!res.ok) throw new ApiError(errorMessage(text, res.status), res.status);
    return (text ? JSON.parse(text) : {}) as T;
  }

  get<T>(path: string, query?: Query): Promise<T> {
    return this.request<T>('GET', path, { query });
  }

  post<T>(path: string, body?: unknown): Promise<T> {
    return this.request<T>('POST', path, { body });
  }

  /** Raw bytes (an image) and their media type. */
  async bytes(path: string, query?: Query): Promise<{ data: Uint8Array; type: string }> {
    const res = await this.send('GET', path, query, undefined);
    let buf: ArrayBuffer;
    try {
      buf = await res.arrayBuffer();
    } catch (err) {
      throw new ApiError(networkMessage(err), 0, true);
    }
    if (!res.ok) throw new ApiError(errorMessage(new TextDecoder().decode(buf), res.status), res.status);
    return { data: new Uint8Array(buf), type: (res.headers.get('content-type') ?? 'application/octet-stream').split(';')[0].trim() };
  }

  /**
   * Opens an SSE stream and reads it until it ends, the signal aborts or
   * nothing (not even a ping) arrives for `idleMs`. Resolves only when
   * aborted; otherwise rejects: ApiError("Connection closed") when the server
   * ends it, ApiError with the status on an HTTP error, a network ApiError
   * when the link fails.
   */
  async stream(path: string, query: Query, signal: AbortSignal, onMessage: (m: SseMessage) => void, onOpen?: () => void, idleMs = 45_000): Promise<void> {
    const ctl = new AbortController();
    const abort = () => ctl.abort();
    if (signal.aborted) return;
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
        if (signal.aborted) return;
        throw new ApiError(ctl.signal.aborted ? 'Connection timed out' : networkMessage(err), 0, true);
      }
      if (res.status !== 200 || !res.body) {
        void res.body?.cancel().catch(() => {});
        throw new ApiError(res.status === 401 ? 'Invalid token' : `HTTP ${res.status}`, res.status);
      }
      onOpen?.();
      try {
        await readSse(res.body, onMessage, touch);
      } catch (err) {
        if (signal.aborted) return;
        throw new ApiError(ctl.signal.aborted ? 'Connection timed out' : networkMessage(err), 0, true);
      }
      if (!signal.aborted) throw new ApiError('Connection closed');
    } finally {
      if (idle) clearTimeout(idle);
      signal.removeEventListener('abort', abort);
    }
  }
}

function errorMessage(text: string, status: number): string {
  try {
    const e = (JSON.parse(text) as { error?: unknown }).error;
    if (typeof e === 'string' && e) return e;
  } catch {}
  return statusText(status);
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

/** Waits `ms`, or less when the signal aborts. */
export function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((r) => {
    if (signal.aborted) return r();
    const t = setTimeout(done, ms);
    function done() {
      clearTimeout(t);
      signal.removeEventListener('abort', done);
      r();
    }
    signal.addEventListener('abort', done, { once: true });
  });
}
