// Only Binary can choose the destination. No device, URL or session argument.
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';

export const notifyDescription = 'Notify the user in Binary about an important milestone, a blocker or a decision that needs attention in this session. Use sparingly, not for routine progress or ordinary turn completion. Never include secrets, raw logs or private paths. Use high priority only for urgent decisions.';
export const notifyInput = z.object({
  title: z.string().trim().min(1).max(80),
  message: z.string().trim().min(1).max(360),
  priority: z.enum(['normal', 'high']).optional(),
}).strict();
export type Notice = z.infer<typeof notifyInput> & { session: string; id: string; at: number };
export type NotifyUser = (input: unknown) => string;

export class Notices {
  private recent = new Map<string, Notice>();
  private prune() {
    const cutoff = Date.now() - 300_000;
    for (const [id, n] of this.recent) if (n.at <= cutoff) this.recent.delete(id);
  }
  request(session: string, input: unknown, send: (notice: Notice) => void): string {
    const parsed = notifyInput.parse(input);
    const title = parsed.title.replace(/\s+/g, ' ');
    const message = parsed.message.replace(/\s+/g, ' ');
    const at = Date.now();
    this.prune();
    for (const n of this.recent.values()) {
      if (n.session !== session) continue;
      if (n.title === title && n.message === message) return 'Duplicate notification suppressed.';
      if (at - n.at < 30_000) return 'Rate limited. No notification sent.';
    }
    const n = { session, title, message, priority: parsed.priority ?? 'normal', at, id: randomUUID() };
    this.recent.set(n.id, n);
    send(n);
    return 'Notification accepted by Binary. Device delivery is not guaranteed.';
  }

  // A draining process still owns the tool but global SSE connections move
  // to the new process. Transfer the deduplication window across that boundary.
  snapshot(): Notice[] {
    this.prune();
    return [...this.recent.values()];
  }
  import(notices: Notice[], emit: (n: Notice) => void) {
    this.prune();
    for (const n of notices) {
      if (this.recent.has(n.id)) continue;
      this.recent.set(n.id, n);
      if (Date.now() - n.at < 30_000) emit(n);
    }
  }
}

export function toolResult(notify: NotifyUser, input: unknown) {
  try {
    return { content: [{ type: 'text' as const, text: notify(input) }] };
  } catch {
    return { isError: true, content: [{ type: 'text' as const, text: 'Could not notify from this session.' }] };
  }
}

// One capability per ACP/app-server process. Only the loopback interface,
// no shared Binary token, no browser requests and no tools for other sessions.
export async function notificationServer(notify: NotifyUser) {
  const path = '/' + randomUUID();
  const http = createServer(async (req, res) => {
    if (req.url !== path || req.headers.origin || req.headers.host !== host) return void res.writeHead(404).end();
    if (req.method !== 'POST') return void res.writeHead(405, { Allow: 'POST' }).end();
    const mcp = new McpServer({ name: 'binary', version: '1' });
    mcp.registerTool('notify_user', { description: notifyDescription, inputSchema: notifyInput }, input => toolResult(notify, input));
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.once('close', () => void mcp.close());
    try {
      await mcp.connect(transport);
      await transport.handleRequest(req, res);
    } catch {
      if (!res.headersSent) res.writeHead(400);
      res.end();
    }
  });
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  http.unref();
  const host = '127.0.0.1:' + (http.address() as import('node:net').AddressInfo).port;
  return { url: 'http://' + host + path, close() { http.close(); http.closeAllConnections(); } };
}
