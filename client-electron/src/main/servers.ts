// The server list (servers.json in the port's own settings folder, mode
// 0600: it holds tokens) and "This Mac", read from the local binaryd's
// server.json the way the Swift client does (ServerStore.localServerConfig).

import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { ServerConfig } from '../shared/protocol.ts';
import { tr } from '../shared/i18n.ts';

/** The local binaryd's address and token from <binaryHome>/server.json, if it has one. */
export function localServer(binaryHome: string): ServerConfig | undefined {
  let raw: string;
  try {
    raw = readFileSync(join(binaryHome, 'server.json'), 'utf8');
  } catch {
    return undefined;
  }
  let cfg: { listen?: string; token?: string; tlsCert?: string };
  try {
    cfg = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!cfg.token) return undefined;
  let listen = cfg.listen || '127.0.0.1:7350';
  // A server listening on every interface is reached on loopback.
  if (listen.startsWith('0.0.0.0:') || listen.startsWith(':')) listen = '127.0.0.1:' + (listen.split(':').pop() || '7350');
  const scheme = cfg.tlsCert ? 'https' : 'http';
  return { id: randomUUID(), name: tr('This Mac'), url: `${scheme}://${listen}`, token: cfg.token, local: true };
}

export class ServerList {
  servers: ServerConfig[] = [];

  private readonly file: string;

  constructor(file: string) {
    this.file = file;
  }

  /** Loads servers.json; with none saved, adds the local server if there is one. */
  load(binaryHome: string): void {
    try {
      const list = JSON.parse(readFileSync(this.file, 'utf8')) as Partial<ServerConfig>[];
      this.servers = list
        .filter((s) => typeof s.url === 'string' && typeof s.token === 'string')
        .map((s) => ({ id: s.id || randomUUID(), name: s.name ?? '', url: s.url!, token: s.token!, local: !!s.local }));
    } catch {
      this.servers = [];
    }
    if (!this.servers.length) {
      const local = localServer(binaryHome);
      if (local) {
        this.servers = [local];
        this.save();
      }
    }
  }

  add(s: Omit<ServerConfig, 'id' | 'local'>): ServerConfig {
    const cfg: ServerConfig = { id: randomUUID(), name: s.name.trim(), url: s.url.trim(), token: s.token.trim(), local: false };
    this.servers.push(cfg);
    this.save();
    return cfg;
  }

  /** Adds a server under the id it has elsewhere (an import from the native app); none when that id is taken. */
  addWithId(s: { id: string; name: string; url: string; token: string }): ServerConfig | undefined {
    if (this.servers.some((x) => x.id === s.id)) return undefined;
    const cfg: ServerConfig = { id: s.id, name: s.name.trim(), url: s.url.trim(), token: s.token.trim(), local: false };
    this.servers.push(cfg);
    this.save();
    return cfg;
  }

  /** Changes a server's name, address or token (an empty or missing token keeps the saved one). */
  update(id: string, s: { name: string; url: string; token?: string }): ServerConfig | undefined {
    const i = this.servers.findIndex((x) => x.id === id);
    if (i < 0) return undefined;
    const old = this.servers[i];
    const token = s.token?.trim() || old.token;
    this.servers[i] = { ...old, name: s.name.trim(), url: s.url.trim(), token };
    this.save();
    return this.servers[i];
  }

  remove(id: string): void {
    this.servers = this.servers.filter((s) => s.id !== id);
    this.save();
  }

  /** Moves a server to position `to` of the list (the display order). */
  move(id: string, to: number): void {
    const i = this.servers.findIndex((x) => x.id === id);
    if (i < 0) return;
    const [s] = this.servers.splice(i, 1);
    this.servers.splice(Math.max(0, Math.min(this.servers.length, to)), 0, s);
    this.save();
  }

  token(id: string): string | undefined {
    return this.servers.find((x) => x.id === id)?.token;
  }

  save(): void {
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = this.file + '.tmp';
    writeFileSync(tmp, JSON.stringify(this.servers, null, 2) + '\n', { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, this.file);
  }
}
