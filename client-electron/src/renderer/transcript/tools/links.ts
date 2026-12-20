// Link clicks in a transcript (FlowText.LinkRouter, FileLinks.handler):
// web and mail links open in the system's apps, anything else is a path on
// the session's server and opens the in-app file preview. Every link in
// Markdown (paragraphs, lists, headings, quotes and table cells alike) is an
// `<a href>` the transcript's click handler passes to its `link` hook; this
// installs that hook, so quotes and tables route like the rest (the Swift
// client skipped them: PARITY section 0, item 6).

import { routeLink } from '../../../shared/file-links.ts';
import { bridge, hasBridge } from '../../ui/bridge.ts';
import type { Transcript } from '../transcript.ts';
import { showFilePreview } from './file-preview.tsx';

/** Where a transcript's links resolve: its session, and that session's folder. */
export interface LinkContext {
  server: string;
  session: string;
  cwd?: string;
}

/** Opens a link from a message of `ctx`'s session. */
export function openLink(href: string, ctx: LinkContext | null): void {
  const target = routeLink(href);
  if (target.kind === 'external') {
    if (hasBridge()) void bridge().openExternal(target.url);
  } else if (target.kind === 'file' && ctx) {
    showFilePreview({ server: ctx.server, session: ctx.session, path: target.path, cwd: ctx.cwd });
  }
}

/** Routes the transcript's link clicks; `ctx` says which session is shown (null: none). */
export function installLinkHook(t: Transcript, ctx: () => LinkContext | null): void {
  t.hooks.link = (href) => openLink(href, ctx());
}
