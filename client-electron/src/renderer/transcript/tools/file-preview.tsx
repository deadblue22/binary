// The file preview (Views/FilePreview.swift FilePreviewView): a sheet with
// the file's name and path, "Open in Default App" and "Show in Finder" for
// a local server, Close (Esc), and the file drawn by Chromium in a
// sandboxed frame whose requests the main process answers from the server
// (src/main/file-preview.ts says how it is isolated). Errors: "Couldn't
// open the file" with the server's reason, or "The server isn't connected".
//
// Markdown, CSV and other text files show their text as plain text (as
// WebKit shows them); HTML pages run with their relative assets; images,
// SVG, JSON, audio and video show as Chromium draws them. A PDF (Chromium's
// viewer is a plugin, never loaded in a sandboxed frame), a Word file
// (served as application/octet-stream) or any other kind Chromium would
// only download shows "Couldn't open the file".

import { render } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { tr } from '../../../shared/i18n.ts';
import type { PreviewOpen } from '../../../shared/bridge.ts';
import { fileName } from '../../../shared/file-links.ts';
import { servers } from '../../state/servers.ts';
import { bridge, hasBridge } from '../../ui/bridge.ts';
import { Button, Icon, Sheet } from '../../ui/kit.ts';

export interface PreviewRequest {
  server: string;
  session: string;
  /** As written in the message: absolute, ~/…, or relative to the session's folder. */
  path: string;
  /** The session's folder (a local server's relative paths resolve against it). */
  cwd?: string;
}

type State = { t: 'loading' } | { t: 'offline' } | { t: 'open'; open: PreviewOpen };

/** The path cut in the middle, as SwiftUI's `.truncationMode(.middle)`: the head gives way first. */
function MiddleText({ text, class: c }: { text: string; class: string }) {
  const at = Math.max(text.length - Math.min(40, Math.floor(text.length / 2)), 0);
  return (
    <span class={c} title={text}>
      <span class="fp-a">{text.slice(0, at)}</span>
      <span class="fp-b">{text.slice(at)}</span>
    </span>
  );
}

export function FilePreview({ req, onClose }: { req: PreviewRequest; onClose: () => void }) {
  const [st, setSt] = useState<State>({ t: 'loading' });
  useEffect(() => {
    const s = servers.peek().find((x) => x.view.id === req.server);
    if (!s || s.status.kind !== 'online' || !hasBridge()) {
      setSt({ t: 'offline' });
      return;
    }
    let grant: string | null = null;
    let live = true;
    void bridge().openPreview(req.server, req.session, req.path, req.cwd).then(
      (open) => {
        grant = open.grant;
        if (live) setSt({ t: 'open', open });
        else void bridge().closePreview(open.grant);
      },
      (err: unknown) => live && setSt({ t: 'open', open: { ok: false, grant: '', name: fileName(req.path), local: false, error: String(err), status: 0 } }),
    );
    return () => {
      live = false;
      if (grant) void bridge().closePreview(grant);
    };
  }, [req.server, req.session, req.path]);

  const open = st.t === 'open' ? st.open : null;
  const external = (how: 'open' | 'reveal') => open && void bridge().previewExternal(open.grant, how);
  return (
    <Sheet open onCancel={onClose} onDefault={onClose} width={1000} class="file-preview">
      <div class="fp-head">
        <Icon name="doc.richtext" class="fp-icon" />
        <div class="fp-titles">
          <span class="fp-name">{fileName(req.path)}</span>
          <MiddleText class="fp-path" text={req.path} />
        </div>
        <span class="fp-sp" />
        {open?.local && (
          <>
            <Button compact onClick={() => external('open')}>{tr('Open in Default App')}</Button>
            <Button compact onClick={() => external('reveal')}>{tr('Show in Finder')}</Button>
          </>
        )}
        <Button kind="primary" compact onClick={onClose}>{tr('Close')}</Button>
      </div>
      <div class="fp-body">
        {st.t === 'offline' && <div class="fp-note">{tr("The server isn't connected")}</div>}
        {open?.ok && 'text' in open && <pre class="fp-text">{open.text}</pre>}
        {open?.ok && 'url' in open && (
          // Sandboxed: an opaque origin, no access to the app, no popups, no top navigation.
          <iframe class="fp-frame" sandbox="allow-scripts" src={open.url} title={open.name} />
        )}
        {open && !open.ok && (
          <div class="fp-fail">
            <Icon name="exclamationmark.triangle" size={26} />
            <div class="fp-fail-title">{tr("Couldn't open the file")}</div>
            <div class="fp-fail-text">{open.status === 415 ? tr("This kind of file can't be shown here.") : open.error}</div>
          </div>
        )}
      </div>
    </Sheet>
  );
}

let host: HTMLElement | null = null;

/** Shows the preview sheet (one at a time; a new one replaces it). */
export function showFilePreview(req: PreviewRequest): void {
  if (host) render(null, host);
  else {
    host = document.createElement('div');
    document.body.appendChild(host);
  }
  const h = host;
  const close = () => {
    render(null, h);
    h.remove();
    if (host === h) host = null;
  };
  render(<FilePreview key={`${req.server}|${req.session}|${req.path}`} req={req} onClose={close} />, h);
}
