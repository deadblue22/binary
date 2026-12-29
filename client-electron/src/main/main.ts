// Electron main process: settings paths, the server list (tokens stay here
// and in the network process), the network utility process, the windows,
// the application menu, notifications and the badge, and the app's
// lifecycle (one instance; closing the last window keeps it running on
// macOS; quitting writes everything back first). Each renderer gets a
// MessagePort straight to the network process; so does the main process
// itself, for notifications (session-watch.ts), so they run with no window.

import { app, BrowserWindow, clipboard, ClipboardItem, dialog, ipcMain, MessageChannelMain, nativeImage, nativeTheme, protocol, screen, shell, utilityProcess, type MessagePortMain, type UtilityProcess } from 'electron';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join, normalize, resolve } from 'node:path';
import { binaryHome, settingsDir } from './paths.ts';
import { localServer, ServerList } from './servers.ts';
import { ClientFiles } from './files.ts';
import { AppearanceStore } from './appearance.ts';
import { installUiIpc } from './ui.ts';
import { configureSettings, openSettings, settingsWindow, type SettingsTab } from './settings-window.ts';
import { isLocalUrl, type MainToNet, type NetToMain, type NetToRenderer, type RendererToNet } from '../shared/protocol.ts';
import { installComposerIpc } from './composer.ts';
import { installGitHubIpc } from './github.ts';
import { acceptLanguage, tr } from '../shared/i18n.ts';
import { ShortcutStore } from './shortcuts.ts';
import { AppMenu } from './menu.ts';
import { installPerformanceHud } from './performance-hud.ts';
import { Notifier, type NotifierSink } from './notifier.ts';
import { flushWindow, runQuitHooks } from './lifecycle.ts';
import { MIN_HEIGHT, minWidth, readFrame, usableFrame, writeFrame, type WindowFrame } from './window-state.ts';
import { refusedSwitch } from './hardening.ts';
import { AppLog, firstLine } from './log.ts';
import { preview as previewImport, toImport } from './import.ts';
import { latestBackup, migrateSettings, migrationPending, runningBlockers, type Blocker, type MigrateResult } from './migrate.ts';
import { format } from 'node:util';
import { dropGrants, installFilePreview, PREVIEW_SCHEME_PRIVILEGES } from './file-preview.ts';
import { PREVIEW_SCHEME } from '../shared/file-links.ts';

const DIST = join(__dirname, '..');
const background = process.env.BINARY_ELECTRON_BACKGROUND === '1';

// Settings (and Chromium's own data) live in one folder, decided before
// anything opens a file there: BINARY_ELECTRON_DIR, else <appData>/Binary,
// taken over from the native app and from "Binary Electron" at first launch
// (migrate.ts). Test builds may name another <appData> (BINARY_ELECTRON_APP_DATA)
// so the migration runs on temporary copies; the production bundle has no such variable.
const testAppData = __BINARY_TEST_BUILD__ ? process.env.BINARY_ELECTRON_APP_DATA : undefined;
const appData = testAppData ? resolve(testAppData) : app.getPath('appData');
const { dir, migration, blockers } = settingsFolder();
app.setPath('userData', dir);
app.setName(__BINARY_APP_NAME__);
const log = new AppLog(join(dir, 'logs'));
installLog();
if (migration) for (const a of migration.actions) log.info('main', `settings: ${a}`);
// The production bundle runs with no remote debugging port (hardening.ts).
const refused = refusedSwitch(__BINARY_TEST_BUILD__, (s) => app.commandLine.hasSwitch(s));
if (refused) {
  console.error(`--${refused} is not available in this build`);
  app.exit(1);
}
/** Devtools: development and test builds only (the preload's `testHooks` is the same build-time constant). */
const hookPrefs = { devTools: __BINARY_TEST_BUILD__ };
// One instance per settings folder: a second launch brings the first forward and ends.
// (Not while blocked: that run only asks the user to quit the old apps, from a temporary folder.)
const primary = !blockers.length && app.requestSingleInstanceLock();
if (!primary && !blockers.length) app.quit();
if (background) {
  // Test runs: no focus stealing, and frame callbacks keep running unfocused.
  app.commandLine.appendSwitch('disable-renderer-backgrounding');
  app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
}

protocol.registerSchemesAsPrivileged([{ scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true } }, PREVIEW_SCHEME_PRIVILEGES]);

const servers = new ServerList(join(dir, 'servers.json'));
const files = new ClientFiles(dir);
const appearance = new AppearanceStore(files, join(DIST, 'renderer', 'zh-Hans.json'));
const shortcuts = new ShortcutStore(files);
let net: UtilityProcess | undefined;
let win: BrowserWindow | undefined;
/** An end-to-end driver (test/e2e/), in development and test builds only: the production bundle has no such code. */
const e2e = __BINARY_TEST_BUILD__ && !!process.env.BINARY_ELECTRON_E2E;
/** Tests: notifications and the badge are recorded here, never shown. */
const sink: NotifierSink | undefined = e2e ? { notes: [], badge: 0 } : undefined;
/** The selection the main window last had, or one a notification asked for: a new main window starts on it. */
let lastSelection: { server: string; session: string } | null = null;
let secondInstances = 0;

const mainWindow = () => (win && !win.isDestroyed() ? win : undefined);

const notifier = new Notifier({
  open: (server, session, noticeId) => {
    openSession(server, session);
    watchPort?.postMessage({ t: 'call', id: ++watchCall, method: 'readNotifications', args: [server, [noticeId]] } satisfies RendererToNet);
  }, sink,
  viewing: (server, session) => !!mainWindow()?.isFocused() && lastSelection?.server === server && lastSelection.session === session,
  previews: () => appearance.value.agentPreviews,
});
const menu = new AppMenu({
  shortcuts,
  appearance,
  mainWindow,
  openSettings: () => {
    openSettings();
  },
  revealLog: () => shell.showItemInFolder(log.path),
});

/**
 * The settings folder, migrated (migrate.ts) unless BINARY_ELECTRON_DIR names
 * one. While the native Binary or Binary Electron runs and there is something
 * to move, nothing is moved: a temporary folder stands in, and once ready the
 * app asks the user to quit them (askToQuitBlockers).
 */
function settingsFolder(): { dir: string; migration?: MigrateResult; blockers: Blocker[] } {
  if (process.env.BINARY_ELECTRON_DIR) return { dir: settingsDir(appData, __BINARY_APP_NAME__), blockers: [] };
  // Running apps are looked for on the real folders only (test runs migrate copies no app uses).
  const blockers = !testAppData && process.platform === 'darwin' && migrationPending(appData, __BINARY_APP_NAME__) ? otherApps() : [];
  if (blockers.length) return { dir: mkdtempSync(join(tmpdir(), 'binary-blocked-')), blockers };
  const migration = migrateSettings({ appData, name: __BINARY_APP_NAME__, version: app.getVersion() });
  return { dir: migration.dir, migration, blockers };
}

function otherApps(): Blocker[] {
  try {
    return runningBlockers(execFileSync('/bin/ps', ['-axww', '-o', 'pid=,ppid=,comm='], { encoding: 'utf8' }), process.pid);
  } catch {
    return [];
  }
}

/** Asks the user to quit the apps holding the old folders; Try Again starts the app afresh once they are gone. */
function askToQuitBlockers(): void {
  for (;;) {
    const names = [...new Set(otherApps().map((b) => (b.kind === 'native' ? tr('Binary (the macOS app)') : 'Binary Electron')))];
    if (!names.length) {
      app.relaunch();
      app.exit(0);
      return;
    }
    const r = dialog.showMessageBoxSync({
      type: 'warning',
      message: tr('Quit {0} first', names.join(tr(' and '))),
      detail: tr('Binary moves their settings into its own folder the first time it starts. Quit them, then choose Try Again.'),
      buttons: [tr('Try Again'), tr('Quit')],
      defaultId: 0,
      cancelId: 1,
    });
    if (r !== 0) {
      app.exit(0);
      return;
    }
  }
}

/**
 * The log (log.ts): this process's warnings, errors and crashes, every
 * page's console errors and every renderer or helper that goes away. The
 * network process's output comes in through its pipes (startNet).
 */
function installLog(): void {
  log.info('main', `${__BINARY_APP_NAME__} ${app.getVersion()} (Electron ${process.versions.electron}, ${app.isPackaged ? 'packaged' : 'from source'}, ${process.platform}/${process.arch})`);
  for (const level of ['warn', 'error'] as const) {
    const original = console[level].bind(console);
    console[level] = (...args: unknown[]) => {
      log.write('main', level, format(...args));
      original(...args);
    };
  }
  // Monitor only: Electron's own handling of an uncaught exception stays as it is.
  process.on('uncaughtExceptionMonitor', (err, origin) => log.error('main', `${origin}: ${err?.stack ?? String(err)}`));
  // (Read here: this runs before the module's `e2e` constant is set.)
  if (__BINARY_TEST_BUILD__ && process.env.BINARY_ELECTRON_E2E) {
    // An end-to-end run: an uncaught exception fails the run (the runner sees the exit code) instead of
    // leaving Electron's error dialog on the screen. Production keeps Electron's handling.
    process.on('uncaughtException', (err) => {
      console.error('E2E FAILED: uncaught exception in the main process:', err?.stack ?? String(err));
      app.exit(1);
    });
  }
  process.on('unhandledRejection', (reason) => log.error('main', `unhandled rejection: ${reason instanceof Error ? reason.stack : String(reason)}`));
  app.on('child-process-gone', (_e, d) => log.error('main', `${d.type}${d.name ? ` (${d.name})` : ''} process gone: ${d.reason}, exit code ${d.exitCode}`));
  app.on('web-contents-created', (_e, wc) => {
    const page = () => {
      try {
        return new URL(wc.getURL()).searchParams.get('view') ?? 'main';
      } catch {
        return 'page';
      }
    };
    wc.on('console-message', (e) => {
      // A previewed file's own page (binary-file://) is the server's content, not the app's: never logged.
      if (e.frame?.url.startsWith(PREVIEW_SCHEME + ':') || e.sourceId.startsWith(PREVIEW_SCHEME + ':')) return;
      if (e.level === 'error') log.error('renderer', `${page()}: ${firstLine(e.message)} (${e.sourceId.split('/').pop()}:${e.lineNumber})`);
    });
    wc.on('preload-error', (_e, _path, err) => log.error('renderer', `${page()}: preload: ${firstLine(err.stack ?? err.message)}`));
    wc.on('render-process-gone', (_e, d) => log.error('renderer', `${page()}: renderer gone: ${d.reason}, exit code ${d.exitCode}`));
    wc.on('unresponsive', () => log.warn('renderer', `${page()}: not responding`));
    wc.on('responsive', () => log.info('renderer', `${page()}: responding again`));
  });
}

/** The network process's output, line by line, into the log (and the terminal when run from source). */
function pipeToLog(stream: NodeJS.ReadableStream | null | undefined, level: 'info' | 'error', echo: NodeJS.WriteStream): void {
  if (!stream) return;
  let rest = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk: string) => {
    if (!app.isPackaged) echo.write(chunk);
    const lines = (rest + chunk).split('\n');
    rest = lines.pop() ?? '';
    for (const l of lines) if (l.trim()) log.write('net', level, l);
  });
}

const MIME: Record<string, string> = {
  '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.map': 'application/json',
};

function sendConfig(): void {
  log.setSecrets(servers.servers.map((s) => s.token));
  // The UI language ('en' or 'zh'); a change reconnects every stream (NetCore.setLanguage).
  net?.postMessage({ t: 'config', servers: servers.servers, lang: appearance.value.language } satisfies MainToNet);
}

// Requests to the network process that it answers over the parent port.
let nextRequest = 1;
const waiting = new Map<number, (m: NetToMain) => void>();

function ask(msg: MainToNet & { id: number }, timeoutMs: number): Promise<NetToMain | null> {
  return new Promise((resolve) => {
    if (!net) return resolve(null);
    const t = setTimeout(() => {
      waiting.delete(msg.id);
      resolve(null);
    }, timeoutMs);
    waiting.set(msg.id, (m) => {
      clearTimeout(t);
      resolve(m);
    });
    net.postMessage(msg);
  });
}

/** app://app/image/<server>/<session>/<key>: an image from a user message, through the network process's cache. */
async function serveImage(path: string): Promise<Response> {
  const parts = path.split('/').map((p) => {
    try {
      return decodeURIComponent(p);
    } catch {
      return '';
    }
  });
  if (parts.length !== 3 || parts.some((p) => !p)) return new Response('', { status: 400 });
  const [server, session, key] = parts;
  const r = await ask({ t: 'image', id: nextRequest++, server, session, key }, 60_000);
  if (!r || r.t !== 'image') return new Response('', { status: 504 });
  if (!r.ok) return new Response('', { status: r.status });
  return new Response(r.data as Uint8Array<ArrayBuffer>, { headers: { 'content-type': r.type, 'cache-control': 'private, max-age=604800, immutable' } });
}

/** Restarts of the network process: 1 s doubling to 30 s while it keeps ending within a minute of starting. */
let netStarted = 0;
let netRestartDelay = 0;

function startNet(): void {
  netStarted = Date.now();
  net = utilityProcess.fork(join(DIST, 'net', 'net.cjs'), [], {
    serviceName: 'Binary Network',
    stdio: 'pipe',
    env: { ...process.env, BINARY_ELECTRON_CACHE: join(dir, 'cache') },
  });
  pipeToLog(net.stdout, 'info', process.stdout);
  pipeToLog(net.stderr, 'error', process.stderr);
  net.on('message', (m: NetToMain) => {
    const fn = waiting.get(m.id);
    if (!fn) return;
    waiting.delete(m.id);
    fn(m);
  });
  const proc = net;
  proc.on('exit', (code) => {
    if (net !== proc || !app.isReady() || quitting) return;
    netRestartDelay = Date.now() - netStarted > 60_000 ? 0 : Math.min(30_000, Math.max(1000, netRestartDelay * 2));
    console.error(`network process exited (${code}); restarting${netRestartDelay ? ` in ${netRestartDelay / 1000} s` : ''}`);
    net = undefined;
    setTimeout(() => {
      if (quitting || net) return;
      startNet();
      if (win && !win.isDestroyed()) connectRenderer(win);
      const sw = settingsWindow();
      if (sw) connectRenderer(sw);
    }, netRestartDelay);
  });
  watchSessions();
  sendConfig();
}

let watchPort: MessagePortMain | undefined;
let watchCall = 0;

/** The main process's own port to the network process: agent notifications and the unread badge. */
function watchSessions(): void {
  watchPort?.close();
  notifier.watch.reset();
  const { port1, port2 } = new MessageChannelMain();
  net!.postMessage({ t: 'port' } satisfies MainToNet, [port1]);
  port2.on('message', (e) => notifier.watch.handle(e.data as NetToRenderer));
  port2.start();
  watchPort = port2;
}

/** Hands the renderer one end of a channel whose other end goes to the network process. */
function connectRenderer(w: BrowserWindow): void {
  // While the network process restarts, windows are connected once it is back (startNet's exit handler).
  if (!net) return;
  const { port1, port2 } = new MessageChannelMain();
  net.postMessage({ t: 'port' } satisfies MainToNet, [port1]);
  w.webContents.postMessage('net-port', null, [port2]);
}

function createWindow(): BrowserWindow {
  const frame = usableFrame(readFrame(dir), screen.getAllDisplays().map((d) => d.workArea));
  const w = new BrowserWindow({
    ...(frame.bounds ?? { width: 1280, height: 820 }),
    minWidth: minWidth(appearance.value.inspector),
    minHeight: MIN_HEIGHT,
    show: false,
    title: 'Binary',
    // macOS: content under the title bar, as the Swift window's unified toolbar. Elsewhere the system frame (and its window controls).
    ...(process.platform === 'darwin' ? { titleBarStyle: 'hiddenInset' as const, trafficLightPosition: { x: 14, y: 14 } } : {}),
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#16181D' : '#F7F8FA',
    webPreferences: {
      preload: join(DIST, 'main', 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      spellcheck: false,
      backgroundThrottling: !background,
      ...hookPrefs,
    },
  });
  w.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });
  w.webContents.on('will-navigate', (e, url) => {
    e.preventDefault();
    if (/^https?:\/\//.test(url)) void shell.openExternal(url);
  });
  w.webContents.on('did-finish-load', () => connectRenderer(w));
  w.once('ready-to-show', () => {
    if (frame.maximized) w.maximize();
    if (frame.fullScreen) w.setFullScreen(true);
    if (background) w.showInactive();
    else w.show();
  });
  // The frame, saved a moment after it stops changing and when the window closes.
  let saveTimer: NodeJS.Timeout | undefined;
  const saveFrame = () => {
    clearTimeout(saveTimer);
    if (w.isDestroyed()) return;
    const f: WindowFrame = { bounds: w.getNormalBounds(), maximized: w.isMaximized(), fullScreen: w.isFullScreen() };
    writeFrame(dir, f);
  };
  const later = () => {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(saveFrame, 500);
  };
  for (const ev of ['resize', 'move', 'maximize', 'unmaximize', 'enter-full-screen', 'leave-full-screen'] as const) w.on(ev as 'resize', later);
  // Closing: the page writes what it holds (drafts) first.
  let flushedOnClose = false;
  w.on('close', (e) => {
    saveFrame();
    if (quitting || flushedOnClose) return;
    e.preventDefault();
    flushedOnClose = true;
    void flushWindow(w).then(() => {
      if (!w.isDestroyed()) w.close();
    });
  });
  const contentsId = w.webContents.id;
  w.on('closed', () => {
    dropGrants(contentsId);
    clearTimeout(saveTimer);
    if (win === w) {
      win = undefined;
      menu.windowClosed();
    }
  });
  notifier.windowCreated(w);
  void w.loadURL('app://app/renderer/index.html');
  return w;
}

/** The main window, opened when none is (the Dock icon, a notification, a second launch); brought forward unless in the background (tests). */
function showMain(): BrowserWindow {
  const w = mainWindow() ?? (win = createWindow());
  if (!background) {
    if (w.isMinimized()) w.restore();
    if (w.isVisible()) w.focus();
    app.focus({ steal: true });
  }
  return w;
}

/** A notification's click: activate and select the session (Navigation.selection). */
function openSession(server: string, session: string): void {
  lastSelection = { server, session };
  const w = showMain();
  if (!w.webContents.isLoading()) w.webContents.send('shell:select', lastSelection);
}

let quitting = false;

app.whenReady().then(async () => {
  if (blockers.length) return askToQuitBlockers();
  if (!primary) return;
  if (background) app.setActivationPolicy?.('accessory');
  protocol.handle('app', (req) => {
    const url = new URL(req.url);
    if (url.pathname.startsWith('/image/')) return serveImage(url.pathname.slice('/image/'.length));
    const file = normalize(join(DIST, decodeURIComponent(url.pathname)));
    if (!file.startsWith(DIST)) return new Response('', { status: 403 });
    try {
      return new Response(readFileSync(file), { headers: { 'content-type': MIME[extname(file)] ?? 'application/octet-stream' } });
    } catch {
      return new Response('', { status: 404 });
    }
  });

  // The file preview (binary-file://): files a message links to, through the network process.
  installFilePreview({
    fetchFile: async (server, session, path) => {
      const r = await ask({ t: 'file', id: nextRequest++, server, session, path }, 120_000);
      return r && r.t === 'file' ? r : null;
    },
    // As the sidebar decides it (by host), not by how the server was added.
    isLocal: (server) => isLocalUrl(servers.servers.find((s) => s.id === server)?.url ?? ''),
  });

  appearance.load();
  appearance.install();
  // A new language: the network process re-sends Accept-Language and reconnects every stream.
  appearance.onChange((a, old) => {
    if (a.language !== old.language) sendConfig();
    if (a.inspector !== old.inspector) mainWindow()?.setMinimumSize(minWidth(a.inspector), MIN_HEIGHT);
  });
  shortcuts.load();
  shortcuts.install();
  menu.install();
  // View → Show Performance: the main process's readings for the overlay, only while it shows.
  installPerformanceHud(appearance, mainWindow);
  // The main window's selection, for the next main window (the Swift Navigation store outlives windows).
  ipcMain.on('shell:selection', (e, ref: { server: string; session: string } | null) => {
    if (e.sender === mainWindow()?.webContents) lastSelection = ref;
  });
  ipcMain.handle('shell:initial-selection', () => lastSelection);
  installUiIpc(files);
  installComposerIpc();
  installGitHubIpc(ipcMain);
  configureSettings({ dist: DIST, connect: connectRenderer, background, webPreferences: hookPrefs });
  ipcMain.handle('settings:open', (_e, tab?: SettingsTab, addServer?: boolean) => {
    openSettings(tab, { addServer });
  });

  servers.load(binaryHome());
  startNet();

  // Servers (B3): the list order is the display order; an update reconnects
  // that server, a removal has no confirmation. Tokens come in here and never go back out.
  ipcMain.handle('servers:add', (_e, s: { name: string; url: string; token: string }) => {
    const cfg = servers.add({ name: s.name, url: s.url, token: s.token });
    sendConfig();
    return { ok: true, id: cfg.id };
  });
  ipcMain.handle('servers:update', (_e, id: string, s: { name: string; url: string; token?: string }) => {
    const cfg = servers.update(id, s);
    sendConfig();
    return cfg ? { ok: true, id } : { ok: false, error: 'Unknown server' };
  });
  ipcMain.handle('servers:move', (_e, id: string, to: number) => {
    servers.move(id, to);
    sendConfig();
  });
  // The transcript's image viewer: Copy, and Open in Preview (a temporary file in the default app).
  ipcMain.handle('image:copy', async (_e, data: Uint8Array) => {
    const img = nativeImage.createFromBuffer(Buffer.from(data));
    if (img.isEmpty()) throw new Error('Invalid clipboard image');
    await clipboard.write([new ClipboardItem({ 'image/png': new Blob([new Uint8Array(img.toPNG())], { type: 'image/png' }) })]);
  });
  ipcMain.handle('image:open', async (_e, data: Uint8Array, ext: string) => {
    const safe = /^[a-z0-9]{1,5}$/.test(ext) ? ext : 'png';
    const file = join(tmpdir(), `binary-image-${randomUUID().slice(0, 8)}.${safe}`);
    writeFileSync(file, Buffer.from(data), { mode: 0o600 });
    await shell.openPath(file);
  });
  ipcMain.handle('servers:remove', (_e, id: string) => {
    servers.remove(id);
    sendConfig();
  });
  // Test Connection: a typed token, or the saved one of server `id` when none was typed.
  ipcMain.handle('servers:test', (_e, s: { url: string; token?: string; id?: string }) =>
    testServer(s.url, s.token?.trim() || (s.id ? servers.token(s.id) ?? '' : '')));
  ipcMain.handle('servers:local', () => {
    const l = localServer(binaryHome());
    return l ? { name: l.name, url: l.url } : null;
  });
  ipcMain.handle('servers:import-local', () => {
    const l = localServer(binaryHome());
    if (!l) return { ok: false, error: tr('No binaryd config found on this Mac') };
    const cfg = servers.add({ name: l.name, url: l.url, token: l.token });
    sendConfig();
    return { ok: true, id: cfg.id };
  });

  // Import Servers from the macOS App Backup… (import.ts): the backup's file is read only here, on the user's action.
  ipcMain.handle('servers:native-available', () => !!nativeBackup());
  ipcMain.handle('servers:native-preview', () => {
    const from = nativeBackup();
    return from ? previewImport(servers.servers, from) : { ok: false, error: tr('There is no backup of the macOS app\'s settings on this Mac.') };
  });
  ipcMain.handle('servers:native-import', (_e, ids: unknown) => {
    if (!Array.isArray(ids) || !ids.every((x) => typeof x === 'string')) return { ok: false, error: 'Invalid request' };
    const from = nativeBackup();
    if (!from) return { ok: false, error: tr('There is no backup of the macOS app\'s settings on this Mac.') };
    const r = toImport(servers.servers, from, ids);
    if (!r.ok) return r;
    const added = r.add.map((s) => servers.addWithId(s)?.id).filter((id): id is string => !!id);
    if (added.length) {
      log.info('main', `imported ${added.length} server(s) from the macOS app backup`);
      sendConfig();
    }
    return { ok: true, added };
  });

  win = createWindow();
  if (__BINARY_TEST_BUILD__ && e2e) {
    // End-to-end tests: a script driving the window (test/e2e/).
    const { run } = require(process.env.BINARY_ELECTRON_E2E!) as { run: (ctx: unknown) => Promise<void> };
    const w = win;
    w.webContents.once('did-finish-load', () => {
      const exit = (code: number) => {
        quitting = true;
        // As a quit does: the windows save their drafts and the cache is written back first.
        void Promise.all(BrowserWindow.getAllWindows().map((x) => flushWindow(x))).then(() => ask({ t: 'flush', id: nextRequest++ }, 3000)).then(() => {
          net?.kill();
          app.exit(code);
        });
      };
      const shellHooks = {
        mainWindow,
        showMain,
        menu,
        notifier,
        sink,
        shortcuts,
        secondInstances: () => secondInstances,
        dir,
      };
      run({ win: w, evaluate: (js: string) => w.webContents.executeJavaScript(js), app, openSettings, appearance, shell: shellHooks }).then(
        () => exit(0),
        (err: unknown) => {
          console.error('E2E FAILED:', err);
          exit(1);
        },
      );
    });
  }
});

/**
 * The native app's settings, as migrate.ts left them: the newest
 * "Binary (macOS app backup …)" folder. Test builds may name another
 * (BINARY_ELECTRON_IMPORT_DIR); only an existing folder counts.
 */
function nativeBackup(): string | undefined {
  const override = __BINARY_TEST_BUILD__ ? process.env.BINARY_ELECTRON_IMPORT_DIR : undefined;
  if (override) return existsSync(override) ? resolve(override) : undefined;
  return latestBackup(appData, __BINARY_APP_NAME__);
}

/** Asks a server for /info with the given token: its name, and "name · os/arch · claude version" as Settings shows it. */
async function testServer(url: string, token: string): Promise<{ ok: true; name: string; detail: string } | { ok: false; error: string }> {
  let u: URL;
  try {
    u = new URL(url.trim());
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error();
  } catch {
    return { ok: false, error: tr('Invalid URL') };
  }
  try {
    const res = await fetch(`${u.origin}${u.pathname.replace(/\/+$/, '')}/api/v1/info`, {
      headers: { Authorization: `Bearer ${token.trim()}`, 'X-Binary-Agents': '1', 'Accept-Language': acceptLanguage(appearance.value.language) },
      signal: AbortSignal.timeout(30_000),
    });
    if (res.status === 401) return { ok: false, error: tr('Invalid token') };
    if (!res.ok) {
      let msg = `HTTP ${res.status}`;
      try {
        msg = ((await res.json()) as { error?: string }).error || msg;
      } catch {}
      return { ok: false, error: msg };
    }
    const info = (await res.json()) as { name?: string; os?: string; arch?: string; claudeVersion?: string };
    const name = info.name ?? '';
    return { ok: true, name, detail: `${name} · ${info.os ?? ''}/${info.arch ?? ''} · claude ${info.claudeVersion ?? ''}` };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}

// Quitting writes back what every window holds (drafts), then what main
// process modules hold (onQuit), then what the cache holds (transcripts
// waiting out their pause, the session lists), before the network process ends.
let flushed = false;
app.on('before-quit', (e) => {
  quitting = true;
  // Windows write their drafts even while the network process restarts (then there is no cache to flush: ask answers null at once).
  if (flushed) {
    net?.kill();
    return;
  }
  e.preventDefault();
  if (flushing) return;
  flushing = true;
  void (async () => {
    await Promise.all(BrowserWindow.getAllWindows().map((w) => flushWindow(w)));
    await runQuitHooks();
    await ask({ t: 'flush', id: nextRequest++ }, 3000);
    flushed = true;
    net?.kill();
    app.quit();
  })();
});
let flushing = false;

// macOS: the app stays with no window (streams, notifications and the badge
// go on) and the Dock icon opens one again. Windows and Linux have no Dock
// to bring it back from, so closing the last window quits there.
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('activate', () => {
  if (primary && app.isReady() && !mainWindow()) win = createWindow();
});

app.on('second-instance', () => {
  secondInstances++;
  if (app.isReady()) showMain();
});
