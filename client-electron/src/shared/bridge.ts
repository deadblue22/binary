// What the preload exposes to the page as `window.binary`.

export type ServerCheck = { ok: true; name?: string; id?: string } | { ok: false; error: string };

export interface Bridge {
  platform: string;
  addServer(s: { name: string; url: string; token: string }): Promise<ServerCheck>;
  testServer(s: { url: string; token: string }): Promise<ServerCheck>;
  removeServer(id: string): Promise<void>;
  /** JSON files in the client's settings folder (src/main/files.ts lists the names). */
  readFile(name: string): Promise<unknown>;
  writeFile(name: string, value: unknown): Promise<void>;
}
