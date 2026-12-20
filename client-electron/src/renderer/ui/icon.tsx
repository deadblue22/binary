// <Icon name="folder" /> and <AgentIcon kind="claude" />: icons.ts as Preact components.

import { agentIcon, icon, type AgentKind } from './icons.ts';

export interface IconProps {
  /** The SF Symbol name the Swift code uses. */
  name: string;
  /** px; default 1em (follows the font size). */
  size?: number;
  class?: string;
  /** Accessible name; without it the icon is decorative. */
  label?: string;
}

// The markup is cached per name, size and label (mask ids stay unique: only
// icons without masks are cached).
const cache = new Map<string, string>();

function markup(key: string, make: () => string): string {
  let m = cache.get(key);
  if (m === undefined) {
    m = make();
    if (!m.includes('mask=')) cache.set(key, m);
  }
  return m;
}

export function Icon({ name, size, class: c, label }: IconProps) {
  const html = markup(`${name}|${size ?? ''}|${label ?? ''}`, () => icon(name, { size, label }));
  return <span class={'icon-box' + (c ? ' ' + c : '')} dangerouslySetInnerHTML={{ __html: html }} />;
}

export function AgentIcon({ kind, size, class: c, label }: { kind: AgentKind | string; size?: number; class?: string; label?: string }) {
  const html = markup(`agent:${kind}|${size ?? ''}|${label ?? ''}`, () => agentIcon(kind, { size, label }));
  return <span class={'icon-box' + (c ? ' ' + c : '')} dangerouslySetInnerHTML={{ __html: html }} />;
}
