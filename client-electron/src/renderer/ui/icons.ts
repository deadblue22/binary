// Icons by SF Symbol name. The Swift client names SF Symbols everywhere
// (`Image(systemName: "folder")`); SF Symbols can't ship, so the same names
// map to Lucide icons (ISC license) vendored as inline SVG in
// icons.generated.ts (scripts/vendor-icons.mjs; test/icons.test.ts checks
// that every name in client/Sources/Binary is covered). Ask by the name the
// Swift code uses:
//
//   icon('folder')                         SVG markup (plain-class views: innerHTML)
//   icon('xmark', { size: 12 })            sized; default 1em, so it follows font-size
//   <Icon name="folder" size={14} />       the Preact component (ui/kit.ts)
//   iconUrl('checkmark')                   a data: URL for a CSS mask (`-webkit-mask: <url>`)
//   agentIcon('claude')                    an agent's monochrome mark, tinted with currentColor
//
// Icons draw in currentColor with a stroke of var(--icon-stroke, 2) (kit.css
// sets 1.8 for the SF-like weight); the `.icon` class sizes and aligns them.

import { AGENTS, SYMBOLS } from './icons.generated.ts';

export type AgentKind = 'claude' | 'codex' | 'agy';

let maskId = 0;
const warned = new Set<string>();

/** A box with a question mark: shown (and warned about once) for a name with no icon. */
const MISSING = '<rect x="3" y="3" width="18" height="18" rx="3"/><path d="M9.5 9.5a2.5 2.5 0 1 1 3.5 2.3c-.6.3-1 .8-1 1.5V14"/><path d="M12 17.5h.01"/>';

export function hasIcon(name: string): boolean {
  return name in SYMBOLS;
}

export function iconNames(): string[] {
  return Object.keys(SYMBOLS);
}

function body(name: string): string {
  let b = SYMBOLS[name];
  if (b === undefined) {
    if (!warned.has(name)) {
      warned.add(name);
      console.warn(`icon: no icon for SF Symbol "${name}"`);
    }
    b = MISSING;
  }
  // Masks need a document-unique id per use.
  return b.includes('{id}') ? b.replaceAll('{id}', `ki${++maskId}`) : b;
}

export interface IconOptions {
  /** Width and height in px; default 1em. */
  size?: number;
  /** Extra classes after `icon`. */
  class?: string;
  /** Accessible name; without one the icon is decorative (aria-hidden). */
  label?: string;
}

const attr = (s: string) => s.replace(/[&"<>]/g, (c) => ({ '&': '&amp;', '"': '&quot;', '<': '&lt;', '>': '&gt;' })[c]!);

function wrap(viewBox: string, inner: string, o: IconOptions, stroked: boolean): string {
  const size = o.size !== undefined ? ` width="${o.size}" height="${o.size}"` : '';
  const a11y = o.label ? ` role="img" aria-label="${attr(o.label)}"` : ' aria-hidden="true"';
  const paint = stroked ? ' fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"' : '';
  return `<svg class="icon${o.class ? ' ' + attr(o.class) : ''}" viewBox="${viewBox}"${size}${paint}${a11y} focusable="false">${inner}</svg>`;
}

/** SVG markup of the icon for an SF Symbol name. */
export function icon(name: string, o: IconOptions = {}): string {
  return wrap('0 0 24 24', body(name), o, true);
}

/** An agent's mark from BinaryAgents.xcassets (`claude`, `codex`, `agy`). */
export function agentIcon(kind: AgentKind | string, o: IconOptions = {}): string {
  const a = AGENTS[kind as AgentKind] ?? AGENTS.claude;
  return wrap(a.viewBox, a.body, { ...o, class: 'agent-icon' + (o.class ? ' ' + o.class : '') }, false);
}

const urls = new Map<string, string>();

/** The icon as a data: URL (black on transparent) for CSS masks; cached per name. */
export function iconUrl(name: string, strokeWidth = 2): string {
  const key = name + '|' + strokeWidth;
  let u = urls.get(key);
  if (!u) {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="#000" stroke-width="${strokeWidth}" stroke-linecap="round" stroke-linejoin="round">${body(name).replaceAll('currentColor', '#000')}</svg>`;
    u = `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
    urls.set(key, u);
  }
  return u;
}

/** An agent's mark as a data: URL for CSS masks. */
export function agentIconUrl(kind: AgentKind | string): string {
  const a = AGENTS[kind as AgentKind] ?? AGENTS.claude;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${a.viewBox}">${a.body.replaceAll('currentColor', '#000')}</svg>`;
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
}
