// The virtualized session list (Views/SidebarView.swift, SidebarRows.swift).
// Only the rows overlapping the viewport (plus some overscan) exist as
// elements, recycled from a pool and positioned with transforms; an element
// is rewritten only when what its row shows changed (a signature per row).
// A frame asks the model for the rows of a pixel range, which costs the
// number of display blocks plus the rows returned, whatever the number of
// sessions. Drop feedback, selection and batch state live here and in the
// signatures, so rows mounted later (scrolling during a drag) show them too.

import { tr } from '../../shared/i18n.ts';
import type { ListRow, Node, SessionListModel, TreePos } from '../state/session-list.ts';
import { AGENT_PREVIEW, isDoneTitle } from '../state/session-list.ts';
import type { SessionRef } from '../state/navigation.ts';
import { relative } from '../ui/format.ts';
import { busyTasks, isUnseen, shownState, statusChipHtml, statusDotHtml } from '../ui/status.ts';
import { titleStatus, isDone } from '../ui/title-status.ts';
import { esc } from '../transcript/prep.ts';
import { agentIcon as agentIconRaw, icon as iconRaw, type IconOptions } from '../ui/icons.ts';

// Icon markup is the same for every row: built once per name and size (icons with masks carry unique ids, so not those).
const iconCache = new Map<string, string>();
function cached(key: string, make: () => string): string {
  let m = iconCache.get(key);
  if (m === undefined) {
    m = make();
    if (!m.includes('mask=')) iconCache.set(key, m);
  }
  return m;
}
const icon = (name: string, o: IconOptions = {}) => cached(`${name}|${o.size}|${o.class ?? ''}`, () => iconRaw(name, o));
const agentIcon = (kind: string, o: IconOptions = {}) => cached(`agent:${kind}|${o.size}`, () => agentIconRaw(kind, o));
import { sessionTooltip, snippetTooltip, stateTint, statusText, subagentTooltip, viewOnlyText } from './row-text.ts';
import type { ConnStatus } from '../../shared/protocol.ts';
import type { ServerInfo } from '../../shared/wire.ts';

const OVERSCAN = 240;
/** TreeMetrics: a top-level row's title starts here; each level indents this much. */
const TITLE_X = 46;
const STEP = 24;
const lineX = (depth: number) => TITLE_X + 5 + Math.max(depth - 1, 0) * STEP;
const contentX = (depth: number) => TITLE_X + depth * STEP - 2;

export const SESSIONS_MIME = 'application/x-binary-sessions';
export const GROUP_MIME = 'application/x-binary-group';

type RowEl = HTMLDivElement & { _sig?: string; _row?: ListRow };

/** What the list needs from the sidebar around it. */
export interface ListHooks {
  selected(): SessionRef | null;
  /** Rows in the batch (⌘/⇧-click), as `server\nid`. */
  batch(): ReadonlySet<string>;
  unreadCount(node: Node): number;
  serverName(id: string): string;
  serverStatus(id: string): ConnStatus;
  serverInfo(id: string): ServerInfo | undefined;
  serverUrl(id: string): string;
  /** More than one server is shown: merged areas tag rows with their server. */
  multiServer(): boolean;
  viewOnly(server: string, n: Node): boolean;
  /** Saved projects are available (the project header's star). */
  canStar(): boolean;
  /** Rows dragged: the batch when the row is in it. */
  dragTargets(ref: SessionRef): SessionRef[];
  /** A row was activated (click, keys, menu…); the sidebar decides what it means. */
  act(row: ListRow, act: string, e: MouseEvent | KeyboardEvent): void;
  menu(row: ListRow, e: MouseEvent, anchor?: HTMLElement): void;
  /** Sessions or a group dropped on a zone ('pinned' or 'g:<name>'). */
  drop(zone: string, data: { sessions?: SessionRef[]; group?: string }): void;
  /** An expanded row with subagents is in view: load its list. */
  wantSubagents(n: Node): void;
  step(d: number): void;
}

/** A drag in this window: what it carries (dataTransfer can't be read while hovering). */
let dragging: { sessions?: SessionRef[]; group?: string } | null = null;

export class SessionListView {
  readonly el: HTMLElement;
  private readonly spacer: HTMLElement;
  private readonly model: SessionListModel;
  private readonly hooks: ListHooks;
  private els: RowEl[] = [];
  private requested = false;
  private cursor: SessionRef | null = null;
  private beforeSearch?: { top: number; selected: SessionRef | null };
  /** Drop feedback: the zone under a session drag, and the reorder line for a group drag. */
  private zone: string | null = null;
  private line: { key: string; edge: 'top' | 'bottom' } | null = null;
  /** Rows bound in the last paint, and its time (tests, load run). */
  stats = { bound: 0, ms: 0, count: 0 };

  constructor(el: HTMLElement, model: SessionListModel, hooks: ListHooks) {
    this.el = el;
    this.model = model;
    this.hooks = hooks;
    el.tabIndex = 0;
    this.spacer = document.createElement('div');
    this.spacer.className = 'list-spacer';
    el.appendChild(this.spacer);
    el.addEventListener('scroll', () => this.request(), { passive: true });
    el.addEventListener('click', (e) => this.onClick(e));
    el.addEventListener('dblclick', (e) => this.onDouble(e));
    el.addEventListener('contextmenu', (e) => this.onContext(e));
    el.addEventListener('keydown', (e) => this.onKey(e));
    el.addEventListener('mouseover', (e) => this.onHover(e));
    el.addEventListener('dragstart', (e) => this.onDragStart(e));
    el.addEventListener('dragover', (e) => this.onDragOver(e));
    el.addEventListener('dragleave', (e) => {
      if (!el.contains(e.relatedTarget as globalThis.Node | null)) this.setDrop(null, null);
    });
    el.addEventListener('drop', (e) => this.onDrop(e));
    el.addEventListener('dragend', () => {
      dragging = null;
      this.setDrop(null, null);
    });
    new ResizeObserver(() => this.request()).observe(el);
    // Relative times move on their own.
    setInterval(() => this.request(), 15_000);
  }

  request(): void {
    if (this.requested) return;
    this.requested = true;
    requestAnimationFrame(() => {
      this.requested = false;
      this.paint();
    });
  }

  paint(): void {
    const t0 = performance.now();
    const H = this.model.height();
    if (this.spacer.style.height !== H + 'px') this.spacer.style.height = H + 'px';
    const top = this.el.scrollTop;
    const vh = this.el.clientHeight || 600;
    const rows = this.model.rowsIn(Math.max(0, top - OVERSCAN), top + vh + OVERSCAN);
    while (this.els.length < rows.length) {
      const div = document.createElement('div') as RowEl;
      div.className = 'lrow';
      this.el.appendChild(div);
      this.els.push(div);
    }
    let bound = 0;
    const now = Date.now();
    const ctx = { sel: this.hooks.selected(), batch: this.hooks.batch(), multi: this.hooks.multiServer(), now, dv: this.model.displayVersion };
    for (let k = 0; k < this.els.length; k++) {
      const el = this.els[k];
      if (k >= rows.length) {
        if (el._sig !== '') {
          el._sig = '';
          el._row = undefined;
          el.className = 'lrow';
          el.style.display = 'none';
        }
        continue;
      }
      const { row, y, h } = rows[k];
      el._row = row;
      const sig = this.signature(row, ctx) + '@' + y + ':' + h;
      if (sig === el._sig) continue;
      el._sig = sig;
      el.style.display = '';
      el.style.transform = `translateY(${y}px)`;
      // Root rows and headers leave the 2 pt gap below them (the Swift stack's spacing).
      el.style.height = (row.t === 'session' && !row.depth ? h - this.model.rowMetrics.gap : h) + 'px';
      this.bind(el, row, ctx);
      bound++;
      if (!this.model.searching && row.t === 'session' && row.expanded && (row.node.s.subagentCount ?? 0) > 0) this.hooks.wantSubagents(row.node);
    }
    this.stats = { bound, ms: performance.now() - t0, count: rows.length };
  }

  /** Repaints every row (display options, language). */
  invalidate(): void {
    for (const el of this.els) el._sig = undefined;
    this.request();
  }

  private isSel(n: Node, sel: SessionRef | null): boolean {
    return !!sel && !sel.agent && sel.server === n.server && sel.session === n.s.id;
  }

  private signature(r: ListRow, c: { sel: SessionRef | null; batch: ReadonlySet<string>; multi: boolean; now: number; dv: number }): string {
    switch (r.t) {
      case 'header': {
        const base = `h${r.key}|${r.indent}|${r.title}|${r.collapsed}|${r.list?.roots.length ?? 0}|${r.list?.busy ?? 0}|${c.dv}|${this.zone === r.zone}|${this.line?.key === r.key ? this.line.edge : ''}`;
        if (r.h === 'server') {
          const st = this.hooks.serverStatus(r.server!);
          const stats = this.model.serverStats(r.server!);
          return `${base}|${st.kind}|${st.kind === 'offline' ? st.message : ''}|${stats.total}|${stats.busy}|${stats.pending}|${c.multi}|${this.model.hiddenMirrors(r.server!).length}|${this.hooks.serverInfo(r.server!)?.version ?? ''}`;
        }
        if (r.h === 'other') return `${base}|${r.others!.map((L) => L.roots.length + ':' + L.busy).join()}`;
        if (r.h === 'project') return `${base}|${this.model.server(r.server!)?.projects.starred.includes(r.folder!)}`;
        return base;
      }
      case 'session': {
        const n = r.node;
        const batched = c.batch.size > 1 && c.batch.has(n.key);
        return `s${n.key}|${this.hooks.unreadCount(n)}|${this.model.query}|${this.isSel(n, this.cursor)}|${n.version}|${r.depth}|${r.pos ? r.pos.isLast + r.pos.continues.join() : ''}|${this.isSel(n, c.sel)}|${batched}|${r.kids}|${r.childPending}|${r.expanded}|${r.expandable}|${r.tag && c.multi}|${r.pin}|${r.indent}|${relative(n.s.updatedAt, c.now)}|${c.dv}|${!!r.zone && r.zone === this.zone}`;
      }
      case 'subagent': {
        const sel = !!c.sel && c.sel.agent === r.info.id && c.sel.session === r.session && c.sel.server === r.server;
        return `a${r.server}|${r.session}|${r.info.id}|${r.info.title}|${r.info.running}|${sel}|${r.depth}|${r.pos.isLast}${r.pos.continues.join()}|${relative(r.info.updatedAt ?? r.info.startedAt ?? 0, c.now)}`;
      }
      case 'more':
        return `m${r.parent.key}|${r.text}|${r.total}|${r.depth}|${r.pos.continues.join()}`;
      case 'loading':
        return `l${r.parent.key}|${r.supported}|${r.depth}`;
      case 'snippet':
        return `n${r.node.key}|${r.snippet.uuid}|${this.model.query}|${r.snippet.text}|${this.isSel(r.node, this.cursor)}|${this.model.org.showAgentIcons}`;
      case 'older':
        return `o${r.server}|${r.count}|${r.showing}`;
      case 'mirrors':
        return `x${r.server}|${r.count}|${r.hosts.join()}`;
      case 'empty':
        return `e${r.server ?? ''}|${r.text}|${r.zone ?? ''}|${r.indent}|${!!r.zone && r.zone === this.zone}`;
    }
  }

  private bind(el: RowEl, r: ListRow, c: { sel: SessionRef | null; batch: ReadonlySet<string>; multi: boolean; now: number }): void {
    el.draggable = false;
    el.removeAttribute('title');
    el.removeAttribute('aria-label');
    el.style.paddingLeft = '';
    switch (r.t) {
      case 'header':
        this.bindHeader(el, r);
        return;
      case 'session':
        this.bindSession(el, r, c);
        return;
      case 'subagent': {
        const sel = !!c.sel && c.sel.agent === r.info.id && c.sel.session === r.session && c.sel.server === r.server;
        const t = r.info.updatedAt ?? r.info.startedAt;
        el.className = 'lrow agent nested' + (sel ? ' selected' : '');
        el.title = subagentTooltip(r.info);
        el.innerHTML = this.lines(r.depth, r.pos) + `<span class="indent" style="width:${contentX(r.depth) - 6}px"></span>` +
          `<span class="title">${esc(r.info.title || tr('Subagent'))}</span><span class="fill"></span>` +
          (t ? `<span class="time faint">${esc(relative(t, c.now))}</span>` : '') + icon('person.2', { size: 11, class: 'sub-icon' }) +
          (r.info.running ? statusDotHtml('running', true, false) : '');
        return;
      }
      case 'more':
        el.className = 'lrow more nested';
        el.innerHTML = this.lines(r.depth, r.pos) + `<span class="indent" style="width:${contentX(r.depth) - 6}px"></span>` +
          `<a class="more-link" data-act="more">${esc(r.text === 'all' ? tr('Show all {0} subagents', r.total) : tr('Show only the latest {0}', AGENT_PREVIEW))}</a>`;
        return;
      case 'loading':
        el.className = 'lrow loading';
        el.innerHTML = `<span class="indent" style="width:${contentX(r.depth) - 6}px"></span><span class="faint">${esc(r.supported ? tr('Loading subagents…') : tr("This server can't list subagents"))}</span>`;
        return;
      case 'snippet': {
        const sn = r.snippet;
        el.className = 'lrow snippet' + (this.model.org.showAgentIcons ? ' with-icon' : '') + (this.isSel(r.node, this.cursor) ? ' current' : '');
        el.title = [snippetTooltip(sn.time), sn.text].filter(Boolean).join('\n');
        el.innerHTML = `<span class="sn-text">${highlight(searchPreview(sn.text, this.model.query), this.model.query)}</span>`;
        return;
      }
      case 'older':
        el.className = 'lrow line older';
        el.title = tr('Sessions with no activity in the last 3 days. Ones whose title leads with an open [status] always stay listed.');
        el.innerHTML = icon(r.showing ? 'chevron.up' : 'clock.arrow.circlepath', { size: 11 }) +
          `<span>${esc(r.showing ? tr('Including {0} older', r.count) : tr('{0} older hidden', r.count))}</span><a data-act="older">${esc(r.showing ? tr('Show less') : tr('Show more'))}</a>`;
        return;
      case 'mirrors':
        el.className = 'lrow line mirrors';
        el.title = tr("View-only copies Claude desktop keeps on this Mac of sessions that run on {0}. They're listed under that server.", r.hosts.join(tr(', ')));
        el.innerHTML = icon('rectangle.on.rectangle.slash', { size: 11 }) + `<span>${esc(tr('{0} copies hidden', r.count))}</span><a data-act="mirrors">${esc(tr('Show'))}</a>`;
        return;
      case 'empty': {
        const text = r.text === 'drop' ? tr('Drag sessions here, or use Move to Group in the context menu') : r.text === 'project' ? tr('No sessions yet. + starts one.')
          : r.text === 'matches' ? tr('No matches') : r.text === 'archived' ? tr('No archived sessions') : r.text === 'recent' ? tr('No activity in the last 3 days') : tr('No sessions');
        el.className = 'lrow line empty' + (r.text === 'drop' || r.text === 'project' ? ' sb-placeholder' : '') + (r.zone && r.zone === this.zone ? ' zone-on' : '');
        if (r.indent) el.style.paddingLeft = 14 * r.indent + 'px';
        // One line here (rows have fixed heights); the tooltip has all of it.
        el.title = text;
        el.innerHTML = `<span>${esc(text)}</span>`;
        return;
      }
    }
  }

  private bindHeader(el: RowEl, r: Extract<ListRow, { t: 'header' }>): void {
    const chev = (open: boolean) => `<span class="k-chevron${open ? ' k-open' : ''}">${icon('chevron.right', { size: 10 })}</span>`;
    const ind = r.indent ? ` style="margin-left:${14 * r.indent}px"` : '';
    if (r.h === 'section' && r.list) {
      el.className = 'lrow header period search-server';
      el.innerHTML = `<span class="name">${esc(r.title)}</span><span class="result-count">${r.list.roots.length}</span>`;
      return;
    }
    if (r.h === 'period' || r.h === 'section') {
      el.className = 'lrow header period';
      el.innerHTML = `<span class="name">${esc(r.h === 'period' ? periodLabel(r.title) : r.title)}</span>`;
      return;
    }
    if (r.h === 'server') {
      const id = r.server!;
      const st = this.hooks.serverStatus(id);
      const stats = this.model.serverStats(id);
      const hidden = this.model.hiddenMirrors(id);
      const info = this.hooks.serverInfo(id);
      const help = [this.hooks.serverUrl(id)];
      if (hidden.length) help.push(tr('{0} copies of sessions another server runs are hidden', hidden.length));
      if (info) help.push(`${info.hostname} · ${info.os}/${info.arch} · claude ${info.claudeVersion} · binaryd ${info.version}`);
      let html = chev(!r.collapsed) + `<span class="sdot ${st.kind}"></span><span class="name">${esc(r.title)}</span>`;
      if (st.kind === 'offline') html += `<span class="off">${esc(st.message)}</span>`;
      if (r.collapsed) {
        html += `<span class="count" title="${esc(tr('{0} sessions', stats.total))}">${stats.total}</span>`;
        if (stats.busy > 0) html += `<span class="busy" title="${esc(tr('{0} running', stats.busy))}">${statusDotHtml('running', true, false)}${stats.busy}</span>`;
      }
      html += '<span class="fill"></span>';
      if (stats.pending > 0) html += `<button class="k-chip pending" data-act="pending" style="--k-tint:var(--warning)">${icon('hand.raised.fill', { size: 10 })}<span class="k-chip-text">${esc(tr('{0} pending', stats.pending))}</span></button>`;
      html += `<button class="hbtn" data-act="menu" aria-haspopup="menu" aria-label="${esc(tr('More'))}">${icon('ellipsis', { size: 13 })}</button>`;
      el.className = 'lrow header server';
      el.title = help.join('\n');
      el.setAttribute('aria-label', r.title + (r.collapsed ? tr(', collapsed') : tr(', expanded')));
      el.innerHTML = `<div class="hbox">${html}</div>`;
      return;
    }
    const L = r.list;
    const count = r.h === 'other' ? r.others!.reduce((a, x) => a + x.roots.length, 0) : L?.roots.length ?? 0;
    const busy = r.h === 'other' ? r.others!.reduce((a, x) => a + x.busy, 0) : L?.busy ?? 0;
    const symbol = r.h === 'other' ? 'rectangle.stack' : r.h === 'pinned' ? 'pin.fill' : r.h === 'group' ? 'folder.fill' : 'folder';
    let html = icon(symbol, { size: 14, class: 'hicon' }) + `<span class="name">${esc(r.title)}</span><span class="k-badge">${count}</span><span class="fill"></span>`;
    if (r.h === 'project' && r.folder && r.folder !== '<scratch>' && this.hooks.canStar()) {
      const starred = this.model.server(r.server!)?.projects.starred.includes(r.folder) ?? false;
      html += `<button class="hbtn star" data-act="star" title="${esc(starred ? tr('Unstar') : tr('Star'))}">${icon(starred ? 'star.fill' : 'star', { size: 11 })}</button>`;
    }
    if (r.h === 'group' || r.h === 'project') html += `<button class="hbtn plus" data-act="new" title="${esc(tr('New Session in {0}', r.title))}">${icon('plus', { size: 12 })}</button>`;
    if ((r.h === 'project' || r.h === 'other') && r.collapsed && busy > 0) html += `<span class="busy" title="${esc(tr('{0} running', busy))}">${statusDotHtml('running', true, false)}${busy}</span>`;
    html += `<span class="hchev">${chev(!r.collapsed)}</span>`;
    const joining = !!r.zone && r.zone === this.zone && !(this.line && this.line.key === r.key);
    const line = this.line?.key === r.key ? ' line-' + this.line.edge : '';
    el.className = `lrow header ${r.h}${joining ? ' joining' : ''}${line}`;
    if (r.h === 'group') el.draggable = true;
    if (r.h === 'project') el.title = r.folder ?? '';
    const what = r.h === 'project' ? tr('Project {0}, {1} sessions, {2}', r.title, count, r.collapsed ? tr('collapsed') : tr('expanded'))
      : tr('Group {0}, {1} sessions, {2}', r.title, count, r.collapsed ? tr('collapsed') : tr('expanded'));
    el.setAttribute('aria-label', what);
    el.innerHTML = `<div class="hbox continuous"${ind}>${html}</div>`;
  }

  private bindSession(el: RowEl, r: Extract<ListRow, { t: 'session' }>, c: { sel: SessionRef | null; batch: ReadonlySet<string>; multi: boolean; now: number }): void {
    const n = r.node;
    const s = n.s;
    const org = this.model.org;
    const selected = this.isSel(n, c.sel);
    const batched = c.batch.size > 1 && c.batch.has(n.key);
    const lit = selected || batched;
    const nested = r.depth > 0;
    const search = this.model.searching;
    const ts = org.showStatusTags ? titleStatus(s.title) : undefined;
    const unseen = org.keepUnseenInFollowUp && isUnseen(s) && isDoneTitle(s);
    const showIcon = !nested && org.showAgentIcons;
    const unread = this.hooks.unreadCount(n);
    const notice = unread ? tr('Unread notifications') + ' · ' + tr('{0} unread', unread) : '';
    const viewOnly = this.hooks.viewOnly(n.server, n);
    const pending = s.pending + (r.expanded ? 0 : r.childPending);
    const st = shownState(s);
    const background = busyTasks(s).length > 0;
    let html = nested ? this.lines(r.depth, r.pos) + `<span class="indent" style="width:${contentX(r.depth) - 6}px"></span>` : '';
    if (!search && r.expandable) html += `<button class="disc" data-act="expand" title="${esc(r.expanded ? tr('Collapse') : tr('Show subtasks'))}"><span class="k-chevron${r.expanded ? ' k-open' : ''}">${icon('chevron.right', { size: 10 })}</span></button>`;
    else if (!search && !nested) html += '<span class="disc-space"></span>';
    if (showIcon) {
      const tint = unread ? undefined : stateTint(st, s.live, background);
      const name = { claude: 'Claude Code', codex: 'Codex', agy: 'Antigravity' }[s.agent ?? 'claude'] ?? s.agent ?? 'Claude Code';
      const label = esc(name + ' · ' + statusText(s) + (notice ? '\n' + notice : ''));
      html += `<span class="agent${unread ? ' unread-notice' : ''}" role="img" aria-label="${label}" title="${label}"${tint ? ` style="color:${tint}"` : ''}>${agentIcon(s.agent ?? 'claude', { size: 16 })}</span>`;
    }
    if (ts && !search) html += statusChipHtml(ts.status, isDone(ts), lit);
    const query = search ? this.model.query.trim().toLowerCase() : '';
    const title = search && s.title.toLowerCase().includes(query)
      ? highlight(searchPreview(s.title, query), query) : esc(ts?.subject || s.title);
    html += `<span class="title">${title}</span><span class="fill"></span>`;
    if (search && r.expandable && n.hit) {
      const label = r.expanded ? tr('Collapse') : tr('Preview {0} of {1} matches', n.hit.snippets.length, n.hit.hits);
      html += `<button class="match-count" data-act="matches" aria-expanded="${r.expanded}" title="${esc(label)}" aria-label="${esc(label)}">${n.hit.hits}${icon(r.expanded ? 'chevron.up' : 'chevron.down', { size: 9 })}</button>`;
    }
    if (n.pinned && r.pin) html += icon('pin.fill', { size: 10, class: 'meta-icon' });
    if (n.archived) html += icon('archivebox', { size: 11, class: 'meta-icon' });
    if (viewOnly) html += `<span class="meta-icon" title="${esc(viewOnlyText(s))}">${icon(s.sshHost ? 'network' : 'eye', { size: 11 })}</span>`;
    if (r.tag && c.multi) html += `<span class="stag">${esc(this.hooks.serverName(n.server))}</span>`;
    if (unseen && pending > 0) html += `<span class="ind unseen${lit ? ' lit' : ''}"></span>`;
    let slot = '';
    if (pending > 0) slot = `<span class="ind badge">${pending}</span>`;
    else if (unseen) slot = `<span class="ind unseen${lit ? ' lit' : ''}"></span>`;
    else if (s.requiresHandoff && !viewOnly) slot = `<span class="ind ${s.agentSource === 'Binary' ? 'paused' : 'history'}"></span>`;
    else if (!showIcon && (st !== 'idle' || s.live || background)) slot = statusDotHtml(st, s.live, background).replace(/ title="[^"]*"/, '');
    if (slot) html += `<span class="slot" title="${esc(statusText(s))}">${slot}</span>`;
    // Nested rows and rows with agent icons disabled already have a timestamp.
    const time = esc(relative(s.updatedAt, c.now));
    html += !showIcon && notice
      ? `<span class="time unread-notice" role="time" title="${esc(notice)}" aria-description="${esc(notice)}">${time}</span>`
      : `<span class="time">${time}</span>`;
    el.className = 'lrow session' + (nested ? ' nested' : '') + (selected ? ' selected' : batched ? ' batched' : '') + (unseen ? ' unseen' : '') + (r.zone && r.zone === this.zone ? ' zone-on' : '');
    if (search) {
      el.classList.add('result');
      if (this.isSel(n, this.cursor)) el.classList.add('current');
    }
    if (r.indent) el.style.paddingLeft = 14 * r.indent + 'px';
    el.draggable = true;
    // The tooltip is built when the pointer gets there (onHover), not for every row bound while scrolling.
    el.innerHTML = html;
  }

  /** Connector lines of a nested row: its "╰"/"├" joint and the lines of ancestor levels that go on. */
  private lines(depth: number, pos?: TreePos): string {
    if (!pos) return '';
    let d = '';
    pos.continues.forEach((on, i) => {
      if (on) d += `M${lineX(i + 1) + 0.5} 0V1000`;
    });
    const x = lineX(depth) + 0.5;
    d += `M${x} 0V{mid-5}Q${x} {mid} ${x + 5} {mid}H${x + 11}`;
    if (!pos.isLast) d += `M${x} {mid-5}V1000`;
    // The row's height is only known in CSS; the path uses 50% via a viewBox-free percentage trick: draw at a fixed 26 px midline.
    const mid = 13;
    d = d.replace(/\{mid-5\}/g, String(mid - 5)).replace(/\{mid\}/g, String(mid));
    return `<svg class="tree" aria-hidden="true"><path d="${d}"/></svg>`;
  }

  // ---- events ---------------------------------------------------------------------------

  private rowAt(e: Event): { el: RowEl; row: ListRow; act?: string; actEl?: HTMLElement } | null {
    const target = e.target as HTMLElement;
    const el = target.closest?.('.lrow') as RowEl | null;
    if (!el?._row) return null;
    const actEl = target.closest('[data-act]') as HTMLElement | null;
    return { el, row: el._row, act: actEl?.dataset.act, actEl: actEl ?? undefined };
  }

  private onClick(e: MouseEvent): void {
    const hit = this.rowAt(e);
    if (!hit) return;
    const { row, act } = hit;
    if (act === 'menu') {
      e.stopPropagation();
      this.hooks.menu(row, e, hit.actEl);
      return;
    }
    if (row.t === 'older' || row.t === 'mirrors') {
      if (act) this.hooks.act(row, act, e);
      return;
    }
    if (row.t === 'empty' || row.t === 'loading') return;
    this.hooks.act(row, act ?? 'click', e);
  }

  /** A session row's multi-line tooltip, for the row (and version) under the pointer. */
  private onHover(e: MouseEvent): void {
    const el = (e.target as HTMLElement).closest?.('.lrow.session') as (RowEl & { _tip?: string }) | null;
    const r = el?._row;
    if (!el || r?.t !== 'session' || el._tip === el._sig) return;
    el._tip = el._sig;
    const n = r.node;
    el.title = sessionTooltip(n.s, { viewOnly: this.hooks.viewOnly(n.server, n), children: r.kids, home: this.hooks.serverInfo(n.server)?.home });
  }

  private onDouble(e: MouseEvent): void {
    const hit = this.rowAt(e);
    if (!hit || hit.row.t !== 'session' || hit.act) return;
    this.hooks.act(hit.row, 'double', e);
  }

  private onContext(e: MouseEvent): void {
    const hit = this.rowAt(e);
    if (!hit) return;
    e.preventDefault();
    this.hooks.menu(hit.row, e);
  }

  clearCursor(): void {
    if (!this.cursor) return;
    this.cursor = null;
    this.request();
  }

  resetSearch(): void {
    this.clearCursor();
    if (this.model.searching) {
      this.beforeSearch ??= { top: this.el.scrollTop, selected: this.hooks.selected() };
      this.el.scrollTop = 0;
    } else if (this.beforeSearch) {
      const saved = this.beforeSearch;
      this.beforeSearch = undefined;
      // Restore the full list's height before scrolling back past the end of the results.
      this.spacer.style.height = this.model.height() + 'px';
      this.el.scrollTop = saved.top;
      const selected = this.hooks.selected();
      if (selected && selected !== saved.selected) this.scrollTo(selected);
    }
  }

  /** Navigate in the input without opening a remote session on every arrow press. */
  searchKey(e: KeyboardEvent): void {
    if (!this.model.searching || e.isComposing || e.keyCode === 229 || e.altKey || e.metaKey || e.ctrlKey || e.shiftKey) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      this.cursor = this.model.step(this.cursor, e.key === 'ArrowDown' ? 1 : -1);
      if (this.cursor) this.scrollTo(this.cursor);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const ref = this.cursor && this.model.indexOf(this.cursor) >= 0 ? this.cursor : this.model.step(null, 1);
      if (!ref) return;
      const i = this.model.indexOf(ref);
      const [row, preview] = this.model.rows(i, i + 2);
      if (row?.t !== 'session') return;
      this.hooks.act(preview?.t === 'snippet' ? preview : row, 'click', e);
    }
  }

  private onKey(e: KeyboardEvent): void {
    if (e.target !== this.el || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      e.preventDefault();
      this.hooks.step(e.key === 'ArrowUp' ? -1 : 1);
    }
  }

  private onDragStart(e: DragEvent): void {
    const hit = this.rowAt(e);
    const dt = e.dataTransfer;
    if (!hit || !dt) return;
    const r = hit.row;
    if (r.t === 'session') {
      const refs = this.hooks.dragTargets({ server: r.node.server, session: r.node.s.id });
      dragging = { sessions: refs };
      dt.setData(SESSIONS_MIME, JSON.stringify(refs));
      dt.effectAllowed = 'move';
      const n = refs.length;
      this.preview(dt, 'bubble.left.and.text.bubble.right', n > 1 ? tr('{0} sessions', n) : r.node.s.title);
    } else if (r.t === 'header' && r.h === 'group') {
      dragging = { group: r.title };
      dt.setData(GROUP_MIME, JSON.stringify({ name: r.title }));
      dt.effectAllowed = 'move';
      this.preview(dt, 'folder.fill', r.title);
    } else e.preventDefault();
  }

  /** The drag image: a capsule with the title or "N sessions"; a folder label for groups. */
  private preview(dt: DataTransfer, sym: string, text: string): void {
    const p = document.createElement('div');
    p.className = sym === 'folder.fill' ? 'drag-preview group' : 'drag-preview';
    p.innerHTML = icon(sym, { size: 13 }) + `<span>${esc(text)}</span>`;
    document.body.appendChild(p);
    dt.setDragImage(p, 12, 14);
    setTimeout(() => p.remove(), 0);
  }

  /** Which zone a pointer over `row` targets, for what is dragged. */
  private targetOf(e: DragEvent): { zone: string | null; line: { key: string; edge: 'top' | 'bottom' } | null } {
    const hit = this.rowAt(e);
    const types = e.dataTransfer?.types ?? [];
    const sessions = types.includes(SESSIONS_MIME);
    const group = types.includes(GROUP_MIME);
    if (!hit) return { zone: null, line: null };
    const r = hit.row;
    if (group) {
      // A group over another group's header: an insertion line where it would land.
      if (r.t !== 'header' || r.h !== 'group') return { zone: null, line: null };
      const names = this.model.shownGroups();
      const from = dragging?.group ? names.indexOf(dragging.group) : -1;
      const to = names.indexOf(r.title);
      if (dragging?.group === r.title) return { zone: null, line: null };
      return { zone: r.zone ?? null, line: { key: r.key, edge: from >= 0 && from < to ? 'bottom' : 'top' } };
    }
    if (!sessions) return { zone: null, line: null };
    const zone = r.t === 'header' ? r.zone : r.t === 'session' ? r.zone : r.t === 'empty' ? r.zone : undefined;
    return { zone: zone ?? null, line: null };
  }

  private onDragOver(e: DragEvent): void {
    const { zone, line } = this.targetOf(e);
    this.setDrop(zone, line);
    if (zone) {
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
    }
  }

  private onDrop(e: DragEvent): void {
    const { zone } = this.targetOf(e);
    this.setDrop(null, null);
    const dt = e.dataTransfer;
    if (!zone || !dt) return;
    e.preventDefault();
    const parse = <T>(type: string): T | undefined => {
      try {
        const v = dt.getData(type);
        return v ? (JSON.parse(v) as T) : undefined;
      } catch {
        return undefined;
      }
    };
    const sessions = parse<SessionRef[]>(SESSIONS_MIME)?.filter((x) => x && typeof x.server === 'string' && typeof x.session === 'string');
    const group = parse<{ name: string }>(GROUP_MIME)?.name;
    dragging = null;
    if (sessions?.length) this.hooks.drop(zone, { sessions: sessions.map((x) => ({ server: x.server, session: x.session })) });
    else if (typeof group === 'string') this.hooks.drop(zone, { group });
  }

  private setDrop(zone: string | null, line: { key: string; edge: 'top' | 'bottom' } | null): void {
    if (zone === this.zone && line?.key === this.line?.key && line?.edge === this.line?.edge) return;
    this.zone = zone;
    this.line = line;
    this.request();
  }

  /** The zone under a drag (tests). */
  get dropZone(): string | null {
    return this.zone;
  }

  // ---- scrolling -------------------------------------------------------------------------

  /** Scrolls a row into view, only when it is out of view (no anchor). */
  scrollTo(ref: SessionRef): boolean {
    const i = this.model.indexOf(ref);
    if (i < 0) return false;
    const y = this.model.offsetOf(i);
    const preview = this.model.searching && this.model.rows(i + 1, i + 2)[0]?.t === 'snippet';
    const h = this.rowHeight(i) + (preview ? this.rowHeight(i + 1) : 0);
    if (y < this.el.scrollTop) this.el.scrollTop = y;
    else if (y + h > this.el.scrollTop + this.el.clientHeight) this.el.scrollTop = y + h - this.el.clientHeight;
    this.request();
    return true;
  }

  private rowHeight(i: number): number {
    return this.model.offsetOf(i + 1) - this.model.offsetOf(i);
  }
}

/** The day range headers of Activity View. */
function periodLabel(p: string): string {
  switch (p) {
    case 'today': return tr('Today');
    case 'yesterday': return tr('Yesterday');
    case 'week': return tr('Last 7 days');
    case 'month': return tr('Last 30 days');
    default: return tr('Older');
  }
}

/** Keep the match in view even on narrow sidebars and in CJK text. */
export function searchPreview(text: string, query: string): string {
  const word = query.trim().toLowerCase().split(/\s+/)[0];
  const plain = /[\x60*]/.test(query) ? text : text.replace(/\x60+|\*\*/g, '');
  const at = word ? plain.toLowerCase().indexOf(word) : -1;
  if (at < 0) return plain;
  const prefix = Array.from(plain.slice(0, at));
  return prefix.length > 10 ? '…' + prefix.slice(-10).join('') + plain.slice(at) : plain;
}

/** The snippet's text with every word of the query in bold. */
export function highlight(text: string, query: string): string {
  const phrase = query.trim().toLowerCase();
  if (!phrase) return esc(text);
  const lower = text.toLowerCase();
  const words = lower.includes(phrase) ? [phrase] : [...new Set(phrase.split(/\s+/))];
  const marks = new Array<boolean>(text.length).fill(false);
  for (const w of words) {
    for (let i = lower.indexOf(w); i >= 0; i = lower.indexOf(w, i + w.length)) for (let k = i; k < i + w.length; k++) marks[k] = true;
  }
  let out = '';
  let open = false;
  for (let i = 0; i < text.length; i++) {
    if (marks[i] !== open) {
      out += marks[i] ? '<b>' : '</b>';
      open = marks[i];
    }
    out += esc(text[i]);
  }
  return out + (open ? '</b>' : '');
}
