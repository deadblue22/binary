// The file preview's main-process side (the Swift client's
// Views/FilePreview.swift FileSchemeHandler). A file a message links to is
// shown as literal text or in a sandboxed <iframe> whose address
// is binary-file://<grant>-c/<path> (shared/file-links.ts). Every request
// of that frame, the file itself and an HTML page's relative assets, comes
// here and goes to GET /sessions/{id}/file?path= through the network
// process, which holds the server's token: the page never sees one and has
// no network access of its own.
//
// Isolation of what is previewed (it is the server's content, not the app's):
//   - the frame is sandboxed (`allow-scripts` only, so an opaque origin:
//     no access to the app's DOM, storage or `window.binary`, no popups, no
//     top navigation, no downloads); the preload runs in the main frame only;
//   - every response carries a Content-Security-Policy that allows the
//     binary-file: scheme, data: and blob: only, so nothing reaches the
//     network, and only this window may frame it;
//   - requests from preview frames to any other scheme are cancelled;
//   - a grant names one server and session; it is made when the sheet opens
//     and dropped when it closes, so a page reaches nothing else.
// "Open in Default App" and "Show in Finder" work for local servers only and
// take the grant, never a path from the page.

import { ipcMain, protocol, session, shell, type IpcMainInvokeEvent } from 'electron';
import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { canOpenExternally, documentType, fileName, localPath, PREVIEW_SCHEME, previewable, previewTarget, previewUrl } from '../shared/file-links.ts';
import type { NetToMain } from '../shared/protocol.ts';
import type { PreviewOpen } from '../shared/bridge.ts';

export type FileReply = Extract<NetToMain, { t: 'file' }>;

export interface FilePreviewDeps {
  /** GET /sessions/{id}/file?path= through the network process (null: no answer). */
  fetchFile(server: string, session: string, path: string): Promise<FileReply | null>;
  /** Whether a server is this Mac's binaryd. */
  isLocal(server: string): boolean;
}


interface Grant {
  server: string;
  session: string;
  path: string;
  local: string | null;
  sender: number;
  /** The first answer, kept for the frame's first request (no second download). */
  first: FileReply | null;
}

const grants = new Map<string, Grant>();

/** The policy every previewed response carries: nothing but the preview's own scheme. */
export const PREVIEW_CSP = `default-src ${PREVIEW_SCHEME}: data: blob: 'unsafe-inline' 'unsafe-eval'; form-action 'none'; base-uri ${PREVIEW_SCHEME}:; frame-ancestors app:`;

/** For protocol.registerSchemesAsPrivileged (main.ts registers every scheme in one call). */
export const PREVIEW_SCHEME_PRIVILEGES = {
  scheme: PREVIEW_SCHEME,
  privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true },
};

function response(r: FileReply, top: boolean): Response {
  if (!r.ok) {
    return new Response(r.error, { status: r.status || 502, headers: { 'content-type': 'text/plain; charset=utf-8', 'content-security-policy': PREVIEW_CSP } });
  }
  return new Response(r.data as Uint8Array<ArrayBuffer>, {
    headers: {
      'content-type': top ? documentType(r.type) : r.type,
      'content-security-policy': PREVIEW_CSP,
      'access-control-allow-origin': '*',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    },
  });
}

/** The binary-file:// handler: a grant's file and its assets, from the server. */
export async function serveFile(url: string, deps: FilePreviewDeps): Promise<Response> {
  const t = previewTarget(url);
  const g = t && grants.get(t.grant);
  if (!t || !g) return new Response('', { status: 404 });
  const top = t.path === g.path;
  let r: FileReply | null;
  if (top && g.first) {
    r = g.first;
    g.first = null;
  } else r = await deps.fetchFile(g.server, g.session, t.path);
  if (!r) return new Response('', { status: 504 });
  return response(r, top);
}

export function installFilePreview(deps: FilePreviewDeps): void {
  protocol.handle(PREVIEW_SCHEME, (req) => serveFile(req.url, deps));

  // Preview frames reach nothing but their own scheme (the policy says so too).
  session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] }, (details, cb) => {
    const from = details.frame?.url ?? details.referrer ?? '';
    cb({ cancel: from.startsWith(PREVIEW_SCHEME + ':') });
  });

  ipcMain.handle('preview:open', async (e: IpcMainInvokeEvent, server: string, sess: string, path: string, cwd?: string): Promise<PreviewOpen> => {
    const grant = randomBytes(8).toString('hex');
    const local = deps.isLocal(server) ? localPath(path, cwd, homedir()) : null;
    const g: Grant = { server, session: sess, path, local, sender: e.sender.id, first: null };
    grants.set(grant, g);
    const name = fileName(path);
    const r = await deps.fetchFile(server, sess, path);
    if (!r) return { ok: false, grant, name, local: !!local, error: '', status: 0 };
    if (!r.ok) return { ok: false, grant, name, local: !!local, error: r.error, status: r.status };
    if (!previewable(r.type)) return { ok: false, grant, name, local: !!local, error: '', status: 415 };
    // Send plain text once, as a string for the themed preview's text node.
    if (documentType(r.type).startsWith('text/plain;')) {
      return { ok: true, grant, name, local: !!local, text: new TextDecoder().decode(r.data) };
    }
    g.first = r;
    return { ok: true, grant, url: previewUrl(grant, path), name, local: !!local };
  });
  // A web or mail link in a message (shared/file-links.ts routeLink): the system opens it.
  ipcMain.handle('links:open-external', async (_e, url: string) => {
    if (typeof url === 'string' && canOpenExternally(url)) await shell.openExternal(url);
  });
  ipcMain.handle('preview:close', (_e, grant: string) => {
    grants.delete(grant);
  });
  // Local servers only: the file in its default app, or selected in the Finder.
  ipcMain.handle('preview:external', async (_e, grant: string, how: 'open' | 'reveal') => {
    const p = grants.get(grant)?.local;
    if (!p) return;
    if (how === 'reveal') shell.showItemInFolder(p);
    else await shell.openPath(p);
  });
}

/** Drops a closed window's grants. */
export function dropGrants(sender: number): void {
  for (const [k, g] of grants) if (g.sender === sender) grants.delete(k);
}

/** Tests: the grants made so far. */
export function grantCount(): number {
  return grants.size;
}
