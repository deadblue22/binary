// Links in messages and the file preview's addresses (the Swift client's
// Views/FilePreview.swift FileLinks and FileSchemeHandler). Pure functions,
// shared by the page (which link opens what) and the main process (the
// binary-file:// protocol that serves a previewed file and its assets).

/** The preview's scheme (registered privileged in the main process). */
export const PREVIEW_SCHEME = 'binary-file';

const SCHEME = /^([a-zA-Z][a-zA-Z0-9+.-]*):/;

/** The link's scheme, lowercased, or null for a path. `name.ext:12` is a path with a line, not a scheme. */
export function linkScheme(href: string): string | null {
  const m = SCHEME.exec(href.trim());
  if (!m) return null;
  if (/^[^/:]+:\d+(:\d+)?$/.test(href.trim())) return null;
  return m[1].toLowerCase();
}

/** Web and mail links (any scheme but `file`) go to the system; anything else is a file path. */
export function isExternalLink(href: string): boolean {
  const s = linkScheme(href);
  return s !== null && s !== 'file';
}

/** Schemes never handed to the system from a message. */
const REFUSED = new Set(['javascript', 'vbscript', 'data', 'blob', 'app', 'about', 'chrome', 'devtools', PREVIEW_SCHEME]);

/** Whether an external link may be opened (the main process checks again). */
export function canOpenExternally(href: string): boolean {
  const s = linkScheme(href);
  return s !== null && s !== 'file' && !REFUSED.has(s);
}

function decode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/**
 * The path a link names (FileLinks.path): a file: URL's path, else the link
 * percent-decoded; without a `#…` fragment and a trailing `:line` or
 * `:line:col`. Empty when the link names no file (a bare `#anchor`).
 */
export function linkPath(href: string): string {
  let p: string;
  if (linkScheme(href) === 'file') {
    try {
      p = decode(new URL(href.trim()).pathname);
    } catch {
      p = decode(href.trim().replace(/^file:(\/\/[^/]*)?/i, ''));
    }
  } else p = decode(href.trim());
  const hash = p.indexOf('#');
  if (hash >= 0) p = p.slice(0, hash);
  return p.replace(/:\d+(:\d+)?$/, '');
}

export type LinkTarget = { kind: 'external'; url: string } | { kind: 'file'; path: string } | { kind: 'none' };

/** What clicking a link in a message does (FlowText.LinkRouter + FileLinks.handler). */
export function routeLink(href: string): LinkTarget {
  if (isExternalLink(href)) return canOpenExternally(href) ? { kind: 'external', url: href.trim() } : { kind: 'none' };
  const path = linkPath(href);
  return path.trim() ? { kind: 'file', path } : { kind: 'none' };
}

// ---- the preview's addresses -----------------------------------------------------------

/**
 * binary-file://<grant>-c/<relative path> and binary-file://<grant>-r/<absolute path>
 * (Swift: binary-file://cwd/… and binary-file://root/…). The grant names one
 * open preview (a server and a session) in the main process, so a page can
 * reach that session's files only, and only while its preview is open. A
 * page's relative assets resolve against its own address, so they come
 * through the same grant; `..` cannot climb out of the host.
 */
export function previewUrl(grant: string, path: string): string {
  const abs = path.startsWith('/');
  const rest = (abs ? path.slice(1) : path).split('/').map((s) => encodeURIComponent(s)).join('/');
  return `${PREVIEW_SCHEME}://${grant}-${abs ? 'r' : 'c'}/${rest}`;
}

/** The grant and the server path of a preview address, or null when it is not one. */
export function previewTarget(url: string): { grant: string; path: string } | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.protocol !== PREVIEW_SCHEME + ':') return null;
  const m = /^([a-z0-9]+)-([cr])$/.exec(u.hostname);
  if (!m) return null;
  const rel = decode(u.pathname.slice(1));
  if (!rel) return null;
  return { grant: m[1], path: m[2] === 'r' ? '/' + rel : rel };
}

/** The absolute path on this machine of a path as a message wrote it (local servers only), or null. */
export function localPath(path: string, cwd: string | undefined, home: string): string | null {
  let p = path;
  if (p === '~' || p.startsWith('~/')) p = home + p.slice(1);
  if (p.startsWith('/')) return normalize(p);
  if (!cwd || !cwd.startsWith('/')) return null;
  return normalize(cwd.replace(/\/+$/, '') + '/' + p);
}

function normalize(p: string): string {
  const out: string[] = [];
  for (const part of p.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') out.pop();
    else out.push(part);
  }
  return '/' + out.join('/');
}

/** The file's name, as the preview's header shows it (lastPathComponent). */
export function fileName(path: string): string {
  const parts = path.replace(/\/+$/, '').split('/');
  return parts[parts.length - 1] || path;
}

/**
 * Whether the preview can show a file of this media type itself (as the
 * top document): text, the image formats Chromium draws, JSON, audio and
 * video it plays. Anything else (a Word file arrives as
 * application/octet-stream) shows "Couldn't open the file" instead of a
 * download. Not PDF: Chromium's viewer is a plugin, which a sandboxed frame
 * never loads (the sheet stayed blank).
 */
export function previewable(type: string): boolean {
  const t = type.split(';')[0].trim().toLowerCase();
  if (t.startsWith('text/')) return true;
  return [
    'image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/svg+xml', 'image/x-icon', 'image/bmp', 'image/avif',
    'application/json', 'video/mp4', 'video/webm', 'audio/mpeg', 'audio/wav',
  ].includes(t);
}

/**
 * The type a file is served with as the top document: text other than HTML
 * (Markdown, CSV, source code) as plain text, so it shows as text instead of
 * being downloaded (WebKit shows it as text too).
 */
export function documentType(type: string): string {
  const t = type.split(';')[0].trim().toLowerCase();
  if (t.startsWith('text/') && t !== 'text/html') return 'text/plain; charset=utf-8';
  return type;
}
