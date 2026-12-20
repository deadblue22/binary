// Server-sent events: a line parser for binaryd's streams (`event:` and
// `data:` lines, `:` comments for padding and pings, a blank line ends an
// event) and a reader that feeds a fetch body through it.

export interface SseMessage {
  event: string;
  data: string;
}

/** Incremental SSE parser: push text chunks, get complete messages. */
export class SseParser {
  private buf = '';
  private event = '';
  private data: string[] = [];

  push(chunk: string, out: (m: SseMessage) => void): void {
    this.buf += chunk;
    let start = 0;
    for (;;) {
      const nl = this.buf.indexOf('\n', start);
      if (nl < 0) break;
      let line = this.buf.slice(start, nl);
      start = nl + 1;
      if (line.endsWith('\r')) line = line.slice(0, -1);
      this.line(line, out);
    }
    this.buf = start ? this.buf.slice(start) : this.buf;
  }

  private line(line: string, out: (m: SseMessage) => void): void {
    if (line === '') {
      if (this.data.length) out({ event: this.event || 'message', data: this.data.join('\n') });
      this.event = '';
      this.data = [];
      return;
    }
    if (line.startsWith(':')) return;
    const colon = line.indexOf(':');
    const field = colon < 0 ? line : line.slice(0, colon);
    let value = colon < 0 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') this.event = value;
    else if (field === 'data') this.data.push(value);
  }
}

/**
 * Reads an SSE response body to its end, calling `onMessage` per event and
 * `onBytes` for any traffic (pings included), which the caller's idle
 * watchdog uses to tell a quiet link from a dead one.
 */
export async function readSse(body: ReadableStream<Uint8Array>, onMessage: (m: SseMessage) => void, onBytes: () => void): Promise<void> {
  const parser = new SseParser();
  const decoder = new TextDecoder();
  const reader = body.getReader();
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      onBytes();
      parser.push(decoder.decode(value, { stream: true }), onMessage);
    }
  } finally {
    reader.releaseLock();
  }
}
