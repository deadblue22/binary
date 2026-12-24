// The DOM of each transcript row kind, after the Swift row views
// (Views/TranscriptView.swift UserMessageView, ThinkingView, SystemRow,
// TaskNotificationRow, ResultRow, ActivityRow, PartialView;
// Views/TableTranscript.swift NativeLineCell; Views/ToolCallView.swift).
// Built as strings and set once per mount; the engine (transcript.ts) owns
// positions, heights and clicks. Styles: styles/transcript.css.
//
// The first child of a tool row is always its header: the collapsed line,
// or the card's header that closes it (the benchmark clicks it).

import type { CommandGroup } from './commands.ts';
import { webLinks } from './markdown.ts';
import { tr } from '../../shared/i18n.ts';
import { clock } from '../ui/format.ts';
import { esc } from '../ui/html.ts';
import { iconUrl } from '../ui/icons.ts';
import { KIND, LONG_TEXT, ST, type RowMeta, type ToolBody } from './prep.ts';
import { toolCardBodyHtml, toolHeaderSummary } from './tools/registry.ts';

/** The SF Symbols the transcript draws. */
const SYMBOLS = [
  'terminal', 'doc.text', 'doc', 'square.and.pencil', 'pencil.line', 'magnifyingglass', 'folder.badge.questionmark', 'globe', 'network', 'person.2', 'checklist', 'wand.and.stars', 'questionmark.bubble', 'list.bullet.clipboard', 'puzzlepiece.extension', 'wrench.and.screwdriver', 'sparkle', 'chevron.right', 'chevron.up', 'chevron.down', 'checkmark.circle.fill', 'xmark.circle.fill', 'circle.dashed', 'circle', 'circle.inset.filled', 'bell', 'exclamationmark.octagon', 'xmark.octagon', 'rectangle.stack', 'bubble.left.and.text.bubble.right', 'checkmark.seal', 'clock', 'app.badge', 'arrow.clockwise.circle', 'rectangle.compress.vertical', 'arrow.down.right.and.arrow.up.left', 'stop.circle', 'exclamationmark.triangle', 'info.circle', 'hand.raised.fill', 'photo', 'photo.badge.exclamationmark', 'arrow.down', 'line.3.horizontal.decrease.circle', 'xmark', 'bubble.left.and.bubble.right', 'text.alignleft', 'doc.on.doc', 'checkmark',
  // Markdown code blocks, question cards (transcript/markdown.ts, tools/registry.ts).
  'chevron.left.forwardslash.chevron.right', 'square',
];

let iconsInstalled = false;

/**
 * Icons as CSS masks from the UI kit's set (ui/icons.ts iconUrl): one style
 * rule per symbol, so a row holds an empty span per icon, not an SVG.
 */
export function installIconStyles(): void {
  if (iconsInstalled || typeof document === 'undefined') return;
  iconsInstalled = true;
  const css = SYMBOLS.map((n) => `.i-${n.replace(/\./g, '-')} { --icon: ${iconUrl(n, 1.8)}; }`);
  css.push(`.transcript { --i-ok: ${iconUrl('checkmark.circle.fill', 1.8)}; --i-err: ${iconUrl('xmark.circle.fill', 1.8)}; --i-dashed: ${iconUrl('circle.dashed', 1.8)}; --i-chev: ${iconUrl('chevron.right', 2.2)}; }`);
  const style = document.createElement('style');
  style.dataset.transcriptIcons = '';
  style.textContent = css.join('\n');
  document.head.appendChild(style);
}

/** An icon by SF Symbol name (a mask span; installIconStyles). */
export function sym(name: string, extra = ''): string {
  return `<span class="sym i-${name.replace(/\./g, '-')}${extra ? ' ' + extra : ''}"></span>`;
}

const chevron = (open: boolean) => sym('chevron.right', 'chev' + (open ? ' down' : ''));

/** What a row is built from besides its own metadata. */
export interface BuildContext {
  body: string;
  expanded: boolean;
  grouped?: boolean;
  /** Session cwd and the server's home, for paths in card bodies. */
  cwd?: string;
  home?: string;
  /** A Task / Agent call has a subagent conversation to open. */
  subagent?: (input: unknown) => boolean;
}

/** The status mark: done, failed, or (no result) a pending mark while the tool name shimmers. */
function toolStatus(status: number | undefined, streaming = false): string {
  return `<span class="st ${streaming || status === ST.pending ? 'pend' : status === ST.err ? 'err' : 'ok'}"></span>`;
}

/**
 * A collapsed line's label, title + two spaces + summary, cut in the middle
 * by CSS: the head ellipsizes first, the tail keeps the end in view.
 */
function lineLabel(title: string, summary: string): string {
  let head = summary;
  let tail = '';
  if (summary.length > 16) {
    const at = Math.max(summary.length - Math.min(48, Math.floor(summary.length / 2)), 8);
    head = summary.slice(0, at);
    tail = summary.slice(at);
  }
  return `<span class="a"><span class="nm">${esc(title)}</span>\u00a0\u00a0${esc(head)}</span>${tail ? `<span class="b">${esc(tail)}</span>` : ''}`;
}

/** An open card's summary, one line cut in the middle (truncationMode(.middle)) as the collapsed line's. */
function cardSummary(summary: string, mono: boolean): string {
  let head = summary;
  let tail = '';
  if (summary.length > 16) {
    const at = Math.max(summary.length - Math.min(48, Math.floor(summary.length / 2)), 8);
    head = summary.slice(0, at);
    tail = summary.slice(at);
  }
  return `<span class="csum${mono ? ' mono' : ''}"><span class="a">${esc(head)}</span>${tail ? `<span class="b">${esc(tail)}</span>` : ''}</span>`;
}

/** The same disclosure line stays above the detail in both states. */
export function toolLineHtml(m: RowMeta, streaming = false, expanded = false, grouped = false): string {
  const rename = m.name === 'set_thread_title';
  const icon = grouped ? (rename ? 'pencil.line' : 'terminal') : m.icon ?? 'wrench.and.screwdriver';
  const name = grouped ? (rename ? tr('Renamed chat') : tr('Ran')) : m.name ?? '';
  const summary = m.line ?? '';
  const line = grouped ? summary.replace(/^\/bin\/(?:zsh|bash|sh) -lc (['"])(.*)\1$/, '$2') : summary;
  const contents = sym(icon, grouped ? 'ti' : 'ti t-' + (m.tint ?? 'muted')) + lineLabel(name, line) +
    (grouped ? '' : toolStatus(m.status, streaming));
  if (streaming) return `<div class="hdr line">${contents}</div>`;
  return `<button type="button" class="hdr line" data-t="1" aria-expanded="${expanded}">${contents}${chevron(expanded)}</button>`;
}

function toolDetails(m: RowMeta, ctx: BuildContext): string {
  let tb: ToolBody;
  try {
    tb = JSON.parse(ctx.body) as ToolBody;
  } catch {
    tb = { result: null };
  }
  const hdr = m.card ? `<div class="hdr ch" data-t="1"><span class="tile t-${m.tint ?? 'muted'}">${sym(m.icon ?? 'wrench.and.screwdriver')}</span>` +
    `<span class="ttl">${esc(m.name ?? '')}</span>${cardSummary(toolHeaderSummary(m.line ?? ''), !!m.mono)}<span class="sp"></span>` +
    `${toolStatus(m.status)}${chevron(ctx.expanded)}</div><div class="sep"></div>` : '';
  const name = m.tool ?? m.name ?? '';
  return hdr + toolCardBodyHtml(name, tb, { expanded: ctx.expanded, cwd: ctx.cwd, home: ctx.home, subagent: ctx.subagent });
}

/** A single disclosure above the first command. Its children remain virtualized. */
export function commandRow(group: CommandGroup, first: boolean, child?: HTMLElement): HTMLElement {
  const el = document.createElement('div');
  el.className = 'row command-row';
  if (first) {
    const label = group.last - group.first + 1 > group.commands
      ? tr('Ran {0} commands, renamed chat', group.commands)
      : tr('Ran {0} commands', group.commands);
    el.innerHTML = `<button type="button" class="hdr commands" data-act="commands" aria-expanded="${group.open}">${sym('terminal')}<span>${esc(label)}</span>${chevron(group.open)}</button>`;
  }
  if (child) {
    child.classList.remove('row');
    el.appendChild(child);
  }
  return el;
}

/** A user message (UserMessageView); `status` replaces the time ("Sending…", "Sent"). */
export function userHtml(text: string, images: readonly (string | null)[] | undefined, time: string | undefined, status: string | undefined, expanded: boolean): string {
  let html = '';
  if (images?.length) {
    const h = images.length === 1 ? 240 : 150;
    html += `<div class="strip" style="height:${h}px">`;
    for (let i = 0; i < images.length; i++) {
      html += `<span class="thumb ph" data-img="${i}" style="--h:${h}px">${sym('photo')}</span>`;
    }
    html += '</div>';
  }
  if (text) {
    const long = text.length > LONG_TEXT;
    html += `<div class="bubble"><div class="utext"></div>${long ? `<span class="btn ghost compact" data-act="more">${esc(expanded ? tr('Collapse') : tr('Show all'))}</span>` : ''}</div>`;
  }
  const t = status ?? clock(time);
  if (t) html += `<div class="time">${esc(t)}</div>`;
  return html;
}

/** Sets a user row's text (plain text, never HTML). */
export function fillUserText(el: HTMLElement, text: string, expanded: boolean): void {
  const box = el.querySelector('.utext');
  if (!box) return;
  const truncated = text.length > LONG_TEXT && !expanded;
  const shown = truncated ? text.slice(0, LONG_TEXT) : text;
  box.replaceChildren();
  let pos = 0;
  for (const { start, end, href } of webLinks(shown)) {
    if (truncated && end === shown.length) break;
    const a = document.createElement('a');
    a.href = href;
    a.textContent = shown.slice(start, end);
    box.append(shown.slice(pos, start), a);
    pos = end;
  }
  box.append(shown.slice(pos) + (truncated ? '…' : ''));
}

function notificationHtml(m: RowMeta, ctx: BuildContext): string {
  const dim = m.v !== 'task';
  const hasBody = !!m.open;
  const tint = m.err ? 'danger' : dim ? 'faint' : 'success';
  let html = `<div class="nhdr" title="${esc(m.line ?? '')}"><div class="nhit"${hasBody ? ' data-t="1"' : ''}>` +
    `<span class="tile t-${tint}">${sym(m.icon ?? 'bell')}</span><span class="nsum${hasBody ? ' one' : ''}">${esc(m.line ?? '')}</span><span class="sp"></span>` +
    `${hasBody ? chevron(ctx.expanded) : ''}</div>`;
  if (m.task) html += `<span class="btn secondary compact" data-act="output">${sym('text.alignleft')}<span>${esc(tr('View output'))}</span></span>`;
  html += '</div>';
  if (hasBody && ctx.expanded) html += `<div class="sep"></div><div class="nbody md">${ctx.body}</div>`;
  return html;
}

/** Builds a row's element (not positioned). */
export function buildRowEl(m: RowMeta, ctx: BuildContext): HTMLElement {
  const el = document.createElement('div');
  switch (m.k) {
    case KIND.user:
      el.className = 'row user';
      el.innerHTML = userHtml(ctx.body, m.images, m.time, undefined, ctx.expanded);
      fillUserText(el, ctx.body, ctx.expanded);
      break;
    case KIND.assistant:
      el.className = 'row md';
      el.innerHTML = ctx.body;
      break;
    case KIND.thinking:
      el.className = 'row thinking' + (ctx.expanded ? ' open' : '');
      el.innerHTML = `<button type="button" class="hdr think" data-t="1" aria-expanded="${ctx.expanded}">${sym('sparkle')}<span>${esc(tr('Thinking'))}</span>${chevron(ctx.expanded)}</button>`;
      if (ctx.expanded) {
        const t = document.createElement('div');
        t.className = 'think-text';
        t.textContent = ctx.body;
        el.appendChild(t);
      }
      break;
    case KIND.tool:
      el.className = 'row tool' + (m.card ? ' card' : m.mono ? ' mono' : '') +
        (ctx.expanded ? ' open' : '') + (m.status === ST.err ? ' err' : '');
      el.innerHTML = (m.card ? '' : toolLineHtml(m, false, ctx.expanded, ctx.grouped)) +
        (ctx.expanded || m.card ? toolDetails(m, ctx) : '');
      break;
    case KIND.system:
      if (m.v === 'pill') {
        el.className = 'row pill-row' + (m.left ? ' left' : '');
        el.innerHTML = `<div class="pill${m.err ? ' err' : ''}${ctx.expanded ? ' all' : ''}">${sym(m.icon ?? 'info.circle')}<span class="ptext" data-act="pill"></span></div>`;
        (el.querySelector('.ptext') as HTMLElement).textContent = ctx.body;
      } else if (m.v === 'summary') {
        el.className = 'row summary' + (ctx.expanded ? ' open' : '');
        el.innerHTML = `<span class="capsule" data-t="1">${sym('rectangle.compress.vertical')}<span>${esc(tr('Conversation summary (continued after compaction)'))}</span>${chevron(ctx.expanded)}</span>` +
          (ctx.expanded ? `<div class="scard md">${ctx.body}</div>` : '');
      } else {
        el.className = `row note${m.v !== 'task' ? ' dim' : ''}${m.err ? ' err' : ''}${m.open ? ' has-body' : ''}${ctx.expanded ? ' open' : ''}`;
        el.innerHTML = notificationHtml(m, ctx);
      }
      break;
    case KIND.result:
      if (m.err) {
        el.className = 'row result err';
        el.innerHTML = `${sym('xmark.octagon')}<span class="rtext"></span>`;
        (el.querySelector('.rtext') as HTMLElement).textContent = m.line ?? '';
      } else if (m.empty) {
        el.className = 'row result empty';
      } else {
        el.className = 'row result';
        el.innerHTML = `<span class="hair"></span><span class="rtext">${sym('checkmark.seal')}${esc(m.line ?? '')}</span><span class="hair"></span>`;
      }
      break;
  }
  return el;
}

/** Whether a row of this metadata is a fixed-height collapsed line when closed. */
export function isLineMeta(m: RowMeta): boolean {
  return (m.k === KIND.tool && !m.card) || m.k === KIND.thinking;
}

// ---- rows around the transcript ------------------------------------------------------

/** "Thinking…", "Preparing Bash (120 bytes)", or the session's activity (ActivityRow). */
export function activityHtml(text: string, waiting: boolean): string {
  return `<div class="activity">${waiting ? sym('hand.raised.fill', 'wait') : ''}<span class="atext${waiting ? '' : ' shimmer'}">${esc(text)}</span></div>`;
}

/** What a streaming block that is not text shows (PartialView). */
export function partialLabel(type: string, name: string | undefined, size: number): string {
  if (type === 'thinking') return tr('Thinking…');
  return tr('Preparing {0}', name ?? tr('tool call')) + (size > 0 ? tr(' ({0} bytes)', size) : '…');
}

export function loadingHtml(): string {
  return `<span class="shimmer">${esc(tr('Loading…'))}</span>`;
}

export function emptyHtml(): string {
  return `${sym('bubble.left.and.bubble.right', 'huge')}<div>${esc(tr('No messages yet'))}</div>`;
}

// ---- search highlight (SearchHighlight.swift) -------------------------------------------

/**
 * Marks every case-insensitive occurrence of `query` in the row's text:
 * yellow behind black text, orange in the selected row. Marks are inline and
 * add no size, so the row's height does not change.
 */
export function highlight(el: HTMLElement, query: string, selected: boolean): void {
  if (!query) return;
  const q = query.toLowerCase();
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, {
    acceptNode: (n) => ((n.parentElement?.closest('.sym, .chev, button:not(.line), .btn, .code-hdr') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT)),
  });
  const nodes: Text[] = [];
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    if ((n as Text).data.toLowerCase().includes(q)) nodes.push(n as Text);
  }
  const cls = selected ? 'hl sel' : 'hl';
  for (const node of nodes) {
    const text = node.data;
    const lower = text.toLowerCase();
    const frag = document.createDocumentFragment();
    let at = 0;
    for (let i = lower.indexOf(q); i >= 0; i = lower.indexOf(q, i + q.length)) {
      if (i > at) frag.appendChild(document.createTextNode(text.slice(at, i)));
      const mark = document.createElement('mark');
      mark.className = cls;
      mark.textContent = text.slice(i, i + q.length);
      frag.appendChild(mark);
      at = i + q.length;
    }
    if (at < text.length) frag.appendChild(document.createTextNode(text.slice(at)));
    node.replaceWith(frag);
  }
}

/** A row whose collapsed form shows no searchable text (Swift does not mark it). */
export function skipsHighlight(m: RowMeta, expanded: boolean): boolean {
  return m.k === KIND.thinking && !expanded;
}
