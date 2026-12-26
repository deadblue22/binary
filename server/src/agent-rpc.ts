// Both local clients speak newline-delimited JSON over stdio. Request IDs
// belong to one connection and can overlap the peer's ID space.
import { notificationServer, type NotifyUser } from './notify.js';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';

export type RemoteAgent = 'codex' | 'agy';
// Only the wire boundary is dynamic. Never forward arbitrary messages to the client.
export type Payload = Record<string, any>;
type Callback = (error?: Error, result?: Payload) => void;

export class RPCError extends Error {
  constructor(readonly code: number, msg: string) { super(msg); }
}

export class AgentRPC {
  private child: ChildProcessWithoutNullStreams;
  private counter = 0;
  private calls = new Map<number, Callback>();
  private closed = false;
  onEvent?: (method: string, params: Payload) => void;
  onRequest?: (method: string, params: Payload, id: string | number) => Promise<Payload>;
  onClose?: (err: Error) => void;

  constructor(readonly agent: RemoteAgent, executable: string, env: NodeJS.ProcessEnv, cwd: string, readonly turbo = false) {
    const args = agent === 'codex' ? ['app-server', '--stdio'] : ['acp', '--stdio'];
    if (agent === 'agy' && turbo) args.push('--dangerously-skip-permissions');
    const child = this.child = spawn(executable, args, { cwd, env, stdio: 'pipe' });
    child.stderr.resume();
    child.on('error', err => this.close(err));
    child.stdin.on('error', err => this.close(err));
    child.on('exit', code => this.close(new Error(`${agent} exited (${code})`)));
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on('line', line => {
      if (this.closed || !line.trim()) return;
      try {
        const m = JSON.parse(line);
        if (m.method && m.id != null) {
          void this.answer(m);
        } else if (m.method) {
          this.onEvent?.(m.method, m.params ?? {});
        } else if (m.id != null) {
          this.calls.get(m.id)?.(m.error ? new RPCError(m.error.code, m.error.message) : undefined, m.result ?? {});
        }
      } catch (e) { this.close(e as Error); }
    });
  }

  private async answer(m: Payload) {
    try {
      if (!this.onRequest) throw new Error('Unsupported request');
      const result = await this.onRequest(m.method, m.params ?? {}, m.id);
      if (!this.closed) this.write({ id: m.id, result });
    } catch {
      if (!this.closed) this.write({ id: m.id, error: { code: -32601, message: 'Unsupported request' } });
    }
  }

  private write(data: Payload) {
    if (this.closed) throw new Error(`${this.agent} disconnected`);
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...data }) + '\n');
  }

  notify(method: string, params?: Payload) { this.write({ method, params }); }

  call(method: string, params: Payload = {}, timeout = 30_000): Promise<Payload> {
    return new Promise((resolve, reject) => {
      const id = ++this.counter;
      this.write({ id, method, params });
      const timer = timeout ? setTimeout(() => this.close(new Error(`${method} timed out`)), timeout) : undefined;
      this.calls.set(id, (error, value) => {
        clearTimeout(timer);
        this.calls.delete(id);
        if (error) reject(error);
        else resolve(value ?? {});
      });
    });
  }

  private alerts?: Awaited<ReturnType<typeof notificationServer>>;
  onNotify?: NotifyUser;
  async notificationConfig() {
    this.alerts ??= await notificationServer(input => {
      if (this.closed || !this.onNotify) throw Error('Not attached');
      return this.onNotify(input);
    });
    if (this.closed) { this.alerts.close(); throw Error('Disconnected'); }
    const { url } = this.alerts;
    return this.agent === 'codex'
      ? { config: { 'mcp_servers.binary_notify': { url } } }
      : { mcpServers: [{ type: 'http', name: 'binary_notify', url, headers: [] }] };
  }

  async initialize() {
    const clientInfo = { name: 'binary', title: 'Binary', version: '0.2.0' };
    const info = await this.call('initialize', this.agent === 'codex'
      ? { clientInfo, capabilities: null }
      : { protocolVersion: 1, clientInfo, clientCapabilities: { elicitation: { form: {} } } }, 12_000);
    if (this.agent === 'codex') this.notify('initialized');
    return info;
  }

  close(err = new Error(`${this.agent} disconnected`)) {
    if (this.closed) return;
    this.closed = true;
    this.alerts?.close();
    for (const cb of this.calls.values()) cb(err);
    const child = this.child;
    child.stdin.end();
    // Allow the CLI to finish saving its history on EOF.
    if (child.exitCode == null && !child.signalCode) {
      const kill = setTimeout(() => child.kill('SIGTERM'), 2500);
      kill.unref();
      child.once('exit', () => clearTimeout(kill));
    }
    this.onClose?.(err);
  }
}
