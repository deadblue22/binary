// Electron main process: settings paths, the server list (tokens stay here
// and in the network process), the network utility process, and the window.
// Each renderer gets a MessagePort straight to the network process.

import { app, BrowserWindow, ipcMain, MessageChannelMain, nativeTheme, protocol, shell, utilityProcess, type UtilityProcess } from 'electron';
import { readFileSync } from 'node:fs';
import { extname, join, normalize } from 'node:path';
import { binaryHome, settingsDir } from './paths.ts';
import { localServer, ServerList } from './servers.ts';
import { ClientFiles } from './files.ts';
import { AppearanceStore } from './appearance.ts';
import { installUiIpc } from './ui.ts';
import { configureSettings, openSettings, type SettingsTab } from './settings-window.ts';
import type { MainToNet, NetToMain } from '../shared/protocol.ts';
import { acceptLanguage, tr } from '../shared/i18n.ts';

const DIST = join(__dirname, '..');
const background = process.env.BINARY_ELECTRON_BACKGROUND === '1';

// Settings (and Chromium's own data) live in the port's folder only.
const dir = settingsDir(app.getPath('appData'));
app.setPath('userData', dir);
app.setName('Binary Electron');
if (background) {
  // Test runs: no focus stealing, and frame callbacks keep running unfocused.
  app.commandLine.appendSwitch('disable-renderer-backgrounding');
  app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
}

protocol.registerSchemesAsPrivileged([{ scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true } }]);

const servers = new ServerList(join(dir, 'servers.json'));
const files = new ClientFiles(dir);
const appearance = new AppearanceStore(files, join(DIST, 'renderer', 'zh-Hans.json'));
let net: UtilityProcess | undefined;
let win: BrowserWindow | undefined;

const MIME: Record<string, string> = {
  '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.map': 'application/json',
};

function sendConfig(): void {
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

function startNet(): void {
  net = utilityProcess.fork(join(DIST, 'net', 'net.cjs'), [], {
    serviceName: 'Binary Network',
    stdio: 'inherit',
    env: { ...process.env, BINARY_ELECTRON_CACHE: join(dir, 'cache') },
  });
  net.on('message', (m: NetToMain) => {
    const fn = waiting.get(m.id);
    if (!fn) return;
    waiting.delete(m.id);
    fn(m);
  });
  net.on('exit', (code) => {
    if (app.isReady() && !quitting) {
      console.error(`network process exited (${code}); restarting`);
      startNet();
      if (win && !win.isDestroyed()) connectRenderer(win);
    }
  });
  sendConfig();
}

/** Hands the renderer one end of a channel whose other end goes to the network process. */
function connectRenderer(w: BrowserWindow): void {
  const { port1, port2 } = new MessageChannelMain();
  net!.postMessage({ t: 'port' } satisfies MainToNet, [port1]);
  w.webContents.postMessage('net-port', null, [port2]);
}

function createWindow(): BrowserWindow {
  const w = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 720,
    minHeight: 480,
    show: false,
    title: 'Binary',
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 14, y: 14 },
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#16181D' : '#F7F8FA',
    webPreferences: {
      preload: join(DIST, 'main', 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      spellcheck: false,
      backgroundThrottling: !background,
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
  w.once('ready-to-show', () => (background ? w.showInactive() : w.show()));
  void w.loadURL('app://app/renderer/index.html');
  return w;
}

let quitting = false;

app.whenReady().then(async () => {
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

  appearance.load();
  appearance.install();
  // A new language: the network process re-sends Accept-Language and reconnects every stream.
  appearance.onChange((a, old) => {
    if (a.language !== old.language) sendConfig();
  });
  installUiIpc(files);
  configureSettings({ dist: DIST, connect: connectRenderer, background });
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

  win = createWindow();
  if (process.env.BINARY_ELECTRON_E2E) {
    // End-to-end tests: a script driving the window (test/e2e/).
    const { run } = require(process.env.BINARY_ELECTRON_E2E) as { run: (ctx: unknown) => Promise<void> };
    const w = win;
    w.webContents.once('did-finish-load', () => {
      const exit = (code: number) => {
        quitting = true;
        // As a quit does: the cache is written back first.
        void ask({ t: 'flush', id: nextRequest++ }, 3000).then(() => {
          net?.kill();
          app.exit(code);
        });
      };
      run({ win: w, evaluate: (js: string) => w.webContents.executeJavaScript(js), app, openSettings, appearance }).then(
        () => exit(0),
        (err: unknown) => {
          console.error('E2E FAILED:', err);
          exit(1);
        },
      );
    });
  }
});

/** Asks a server for /info with the given token: its name, and "name · os/arch · claude version" as Settings shows it. */
async function testServer(url: string, token: string): Promise<{ ok: true; name: string; detail: string } | { ok: false; error: string }> {
  let u: URL;
  try {
    u = new URL(url.trim());
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error();
  } catch {
    return { ok: false, error: 'Invalid URL' };
  }
  try {
    const res = await fetch(`${u.origin}${u.pathname.replace(/\/+$/, '')}/api/v1/info`, {
      headers: { Authorization: `Bearer ${token.trim()}`, 'X-Binary-Agents': '1', 'Accept-Language': acceptLanguage(appearance.value.language) },
      signal: AbortSignal.timeout(30_000),
    });
    if (res.status === 401) return { ok: false, error: 'Invalid token' };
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

// Quitting writes back what the cache holds (transcripts waiting out their
// pause, the session lists) before the network process ends.
let flushed = false;
app.on('before-quit', (e) => {
  quitting = true;
  if (flushed || !net) {
    net?.kill();
    return;
  }
  e.preventDefault();
  void ask({ t: 'flush', id: nextRequest++ }, 3000).then(() => {
    flushed = true;
    net?.kill();
    app.quit();
  });
});

app.on('window-all-closed', () => app.quit());

app.on('activate', () => {
  if (!BrowserWindow.getAllWindows().length) win = createWindow();
});
