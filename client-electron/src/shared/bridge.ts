// What the preload exposes to the page as `window.binary`. Renderer code
// reaches it through `bridge()` (renderer/ui/bridge.ts).

import type { Appearance } from './appearance.ts';
import type { MenuItemSpec, MessageBoxResult, MessageBoxSpec } from './menu.ts';

export type ServerCheck = { ok: true; name?: string; id?: string; detail?: string } | { ok: false; error: string };

export type SettingsTab = 'appearance' | 'servers' | 'agents' | 'shortcuts';

export interface Bridge {
  platform: string;

  // Servers (main process; tokens go in, never out).
  /** Saves a new server (no test; Test Connection is separate). */
  addServer(s: { name: string; url: string; token: string }): Promise<ServerCheck>;
  /** Changes a server; an empty token keeps the saved one. The server reconnects. */
  updateServer(id: string, s: { name: string; url: string; token?: string }): Promise<ServerCheck>;
  removeServer(id: string): Promise<void>;
  /** Moves a server to index `to` of the list (the display order). */
  moveServer(id: string, to: number): Promise<void>;
  /** GET /info with the typed token, or server `id`'s saved token when none is typed. */
  testServer(s: { url: string; token?: string; id?: string }): Promise<ServerCheck>;
  /** This Mac's binaryd config ($BINARY_HOME/server.json), without its token, or null. */
  localServer(): Promise<{ name: string; url: string } | null>;
  /** Adds This Mac's binaryd config as a server. */
  importLocalServer(): Promise<ServerCheck>;

  /** JSON files in the client's settings folder (src/main/files.ts lists the names). */
  readFile(name: string): Promise<unknown>;
  /** Replaces a file; other windows get onFileChanged. */
  writeFile(name: string, value: unknown): Promise<void>;
  /** Merges top-level keys into a file (undefined deletes a key) and returns the result; other windows get onFileChanged. */
  patchFile(name: string, patch: Record<string, unknown>): Promise<unknown>;
  /** Another window wrote a client file. Returns an unsubscribe function. */
  onFileChanged(fn: (name: string, value: unknown) => void): () => void;

  // Appearance (main process owns it: src/main/appearance.ts).
  getAppearance(): Promise<Appearance>;
  setAppearance(patch: Partial<Appearance>): Promise<Appearance>;
  onAppearance(fn: (a: Appearance) => void): () => void;

  // Native UI.
  /** Pops up a native menu at (x, y) in window coordinates (or at the mouse); resolves to the chosen item's id, or null. */
  showMenu(items: MenuItemSpec[], at?: { x: number; y: number }): Promise<string | null>;
  /** A native message box attached to this window. */
  messageBox(spec: MessageBoxSpec): Promise<MessageBoxResult>;
  /** Opens (or brings forward) the Settings window. */
  openSettings(tab?: SettingsTab, addServer?: boolean): Promise<void>;
  /** Settings window only: the main process asks it to show a tab. */
  onSettingsTab(fn: (tab: SettingsTab, addServer: boolean) => void): () => void;
}
