// What the preload exposes to the page as `window.binary`. Renderer code
// reaches it through `bridge()` (renderer/ui/bridge.ts).

import type { Appearance } from './appearance.ts';
import type { PerformanceSample } from './performance.ts';
import type { MenuItemSpec, MessageBoxResult, MessageBoxSpec } from './menu.ts';
import type { ShortcutOverrides } from './shortcuts.ts';
import type { GitHubIssueDetails } from './github-issue.ts';

/** How an action run reached the page: its own key press, another window's (forward), the menu's accelerator (key), or a menu click. */
export type ActionSource = 'page' | 'forward' | 'key' | 'menu';

export type ServerCheck = { ok: true; name?: string; id?: string; detail?: string } | { ok: false; error: string };

/** A file read by the main process (the picker, a paste of Finder files). `bytes` is left out for files too large to send. */
export interface FileBytes {
  name: string;
  path: string;
  size: number;
  bytes?: Uint8Array;
}

/** A server found in the native app's servers.json (no token), and whether one like it is already here. */
export interface ImportCandidate {
  id: string;
  name: string;
  url: string;
  /** Already here: the same id, or the same address; false when it would be added. */
  present: false | 'id' | 'address';
}

export type ImportPreview = { ok: true; file: string; servers: ImportCandidate[] } | { ok: false; error: string };

export type SettingsTab = 'appearance' | 'sidebar' | 'servers' | 'agents' | 'shortcuts';

export interface Bridge {
  platform: string;
  /** Test and debugging hooks may be put on `window`: development and test builds only (a build-time constant). */
  testHooks: boolean;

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
  /** Whether the native app's settings were kept as a backup at first launch (src/main/migrate.ts), so Import Servers from the macOS App Backup… has something to read. */
  hasNativeBackup(): Promise<boolean>;
  /** Settings → Servers → Import Servers from the macOS App Backup…: reads the backup's servers.json now and lists what it holds (names and addresses only). */
  previewNativeServers(): Promise<ImportPreview>;
  /** Adds the listed servers that are not here yet, with their ids and tokens (the main process reads the file again). Resolves to the ids added. */
  importNativeServers(ids: string[]): Promise<{ ok: true; added: string[] } | { ok: false; error: string }>;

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
  /** Main window, while the performance overlay shows: the main process's readings, twice a second (src/main/performance-hud.ts). */
  onPerformanceSample(fn: (s: PerformanceSample) => void): () => void;

  // Native UI.
  /** Pops up a native menu at (x, y) in window coordinates (or at the mouse); resolves to the chosen item's id, or null. */
  showMenu(items: MenuItemSpec[], at?: { x: number; y: number }): Promise<string | null>;
  /** A native message box attached to this window. */
  messageBox(spec: MessageBoxSpec): Promise<MessageBoxResult>;
  /** Opens (or brings forward) the Settings window. */
  openSettings(tab?: SettingsTab, addServer?: boolean): Promise<void>;
  // The message box (src/main/composer.ts).
  /** The "+" picker (multiple files, these extensions); [] when cancelled. */
  pickFiles(extensions: string[]): Promise<FileBytes[]>;
  readFiles(paths: string[]): Promise<FileBytes[]>;
  /** Paths of the files on the clipboard (copied in the Finder). */
  clipboardFilePaths(): Promise<string[]>;
  /** An image Chromium can't decode (HEIC, TIFF) as PNG through the system's decoders; null when that fails too. */
  decodeImage(bytes: Uint8Array): Promise<Uint8Array | null>;
  /** Puts text on the clipboard. */
  copyText(text: string): Promise<void>;
  /** Reveals a file or folder in the system's file manager (Finder on macOS). */
  showInFolder(path: string): Promise<void>;

  /** Settings window only: the main process asks it to show a tab. */
  onSettingsTab(fn: (tab: SettingsTab, addServer: boolean) => void): () => void;

  // Shortcuts (main process owns shortcuts.json: src/main/shortcuts.ts).
  getShortcuts(): Promise<ShortcutOverrides>;
  /** Replaces the changed shortcuts; every window gets onShortcuts, the menus rebuild. */
  setShortcuts(overrides: ShortcutOverrides): Promise<ShortcutOverrides>;
  onShortcuts(fn: (overrides: ShortcutOverrides) => void): () => void;
  /** Settings records a key: the menus give up their configurable keys meanwhile. */
  setRecording(on: boolean): Promise<void>;

  // Menus and actions (src/main/menu.ts).
  /** Main window: which actions can run now, for the menu's enabled states. */
  reportActions(states: Record<string, boolean>): void;
  /** Another window: a key for an action of the main window. */
  forwardAction(id: string): void;
  /** Main window: run an action (a menu item, or a key another window or the menu read). */
  onMenuAction(fn: (id: string, source: ActionSource) => void): () => void;

  // Shell (src/main/main.ts, lifecycle.ts).
  /** Main window: the selection changed (a new main window starts on it). */
  reportSelection(ref: { server: string; session: string } | null): void;
  /** The selection to start on: the last main window's, or a clicked notification's. */
  initialSelection(): Promise<{ server: string; session: string } | null>;
  /** Select a session (a clicked notification). */
  onSelect(fn: (ref: { server: string; session: string }) => void): () => void;
  /** The window closes or the app quits: `fn` writes what the page holds; the main process waits for it. */
  onFlush(fn: () => Promise<void>): () => void;
  /** Puts an image (encoded bytes) on the clipboard (the image viewer's Copy). */
  copyImage(data: Uint8Array): Promise<void>;
  /** Writes an image to a temporary file and opens it in the default app (the image viewer's Open in Preview). */
  openImage(data: Uint8Array, ext: string): Promise<void>;

  // Links and the file preview (src/main/file-preview.ts).
  /** A web or mail link from a message, opened by the system (never file: or script URLs). */
  openExternal(url: string): Promise<void>;
  /**
   * Opens a preview of a file a message links to (absolute, ~/…, or relative
   * to `cwd`, the session's folder): the address for the sandboxed frame, or
   * why it can't be shown (the server's message; status 415: a kind of file
   * the preview doesn't show). Close it with `closePreview(grant)`.
   */
  openPreview(server: string, session: string, path: string, cwd?: string): Promise<PreviewOpen>;
  closePreview(grant: string): Promise<void>;
  /** Local servers only: the previewed file in its default app, or shown in the Finder. */
  previewExternal(grant: string, how: 'open' | 'reveal'): Promise<void>;
  /** An issue or pull request from api.github.com with the Mac's `gh` login (src/main/github.ts); null when unavailable. */
  githubIssue(repository: string, number: string, pull: boolean): Promise<GitHubIssueDetails | null>;
}

export type PreviewOpen =
  | ({ ok: true; grant: string; name: string; local: boolean } & ({ text: string } | { url: string }))
  | { ok: false; grant: string; name: string; local: boolean; error: string; status: number };
