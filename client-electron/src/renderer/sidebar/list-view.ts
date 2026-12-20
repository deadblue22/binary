// The virtualized session list. Every row has the same height, so the row
// at an offset is a division; only the rows in view (plus a little overscan)
// exist as elements, recycled from a pool, and an element is rewritten only
// when what its row shows changed (a signature per row). A repaint costs
// O(rows in view + sections), whatever the number of sessions.

import { tr } from '../../shared/i18n.ts';
import type { ListRow, SessionListModel } from '../state/session-list.ts';
import type { SessionRef } from '../state/navigation.ts';
import { relative } from '../ui/format.ts';
import { indicator, indicatorHtml, statusChipHtml } from '../ui/status.ts';
import { titleStatus, isDone } from '../ui/title-status.ts';
import { esc } from '../transcript/prep.ts';

export const ROW_H = 30;
const OVERSCAN = 8;

type RowEl = HTMLDivElement & { _sig?: string; _row?: ListRow };

export interface ListViewHooks {
  select(ref: SessionRef): void;
  selected(): SessionRef | null;
  /** Several servers are listed: merged sections tag rows with their server. */
  serverName(id: string): string;
  multiServer(): boolean;
  serverStatus(id: string): { kind: string; message?: string };
  reconnect(id: string): void;
}

export class SessionListView {
  readonly el: HTMLElement;
  private readonly spacer: HTMLElement;
  private readonly model: SessionListModel;
  private readonly hooks: ListViewHooks;
  private els: RowEl[] = [];
  private rows: ListRow[] = [];
  private first = 0;
  private requested = false;
  /** Rows bound in the last paint, for timing (see measure()). */
  stats = { bound: 0, ms: 0, count: 0 };

  constructor(el: HTMLElement, model: SessionListModel, hooks: ListViewHooks) {
    this.el = el;
    this.model = model;
    this.hooks = hooks;
    this.spacer = document.createElement('div');
    this.spacer.className = 'list-spacer';
    el.appendChild(this.spacer);
    el.addEventListener('scroll', () => this.request(), { passive: true });
    el.addEventListener('click', (e) => this.onClick(e));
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
    const count = this.model.count();
    this.spacer.style.height = count * ROW_H + 'px';
    const top = this.el.scrollTop;
    const vh = this.el.clientHeight;
    const first = Math.max(0, Math.floor(top / ROW_H) - OVERSCAN);
    const last = Math.min(count, Math.ceil((top + vh) / ROW_H) + OVERSCAN);
    this.rows = this.model.rows(first, last);
    this.first = first;
    const need = this.rows.length;
    while (this.els.length < need) {
      const div = document.createElement('div') as RowEl;
      div.className = 'lrow';
      this.el.appendChild(div);
      this.els.push(div);
    }
    let bound = 0;
    const now = Date.now();
    const sel = this.hooks.selected();
    const multi = this.hooks.multiServer();
    for (let k = 0; k < this.els.length; k++) {
      const el = this.els[k];
      if (k >= need) {
        if (el._sig !== '') {
          el._sig = '';
          el.style.display = 'none';
        }
        continue;
      }
      const row = this.rows[k];
      el._row = row;
      const y = (first + k) * ROW_H;
      const sig = this.signature(row, sel, now, multi) + '@' + y;
      if (sig === el._sig) continue;
      el._sig = sig;
      el.style.display = '';
      el.style.transform = `translateY(${y}px)`;
      this.bind(el, row, sel, now, multi);
      bound++;
    }
    this.stats = { bound, ms: performance.now() - t0, count };
  }

  private signature(r: ListRow, sel: SessionRef | null, now: number, multi: boolean): string {
    switch (r.t) {
      case 'header': {
        const st = r.section.server ? this.hooks.serverStatus(r.section.server) : undefined;
        return `h${r.section.key}|${r.section.version}|${r.section.collapsed}|${st?.kind}|${st?.message ?? ''}|${r.count}`;
      }
      case 'session': {
        const n = r.node;
        const isSel = !!sel && sel.server === n.server && sel.session === n.s.id;
        return `s${n.key}|${n.version}|${r.depth}|${isSel}|${r.children}|${r.childPending}|${r.expanded}|${relative(n.s.updatedAt, now)}|${multi && r.section.kind !== 'server'}`;
      }
      case 'older':
        return `o${r.server}|${r.count}|${r.showing}`;
      case 'empty':
        return `e${r.server}|${r.text}`;
    }
  }

  private bind(el: RowEl, r: ListRow, sel: SessionRef | null, now: number, multi: boolean): void {
    switch (r.t) {
      case 'header': {
        const sec = r.section;
        let html = `<span class="chev${sec.collapsed ? '' : ' open'}"></span>`;
        let cls = 'lrow header';
        if (sec.kind === 'server') {
          const e = this.model.server(sec.server!)!;
          const st = this.hooks.serverStatus(sec.server!);
          cls += ' server';
          html += `<span class="sdot ${st.kind}"></span><span class="name">${esc(sec.title)}</span>`;
          if (st.kind === 'offline') html += `<span class="off" title="${esc(st.message ?? '')}">${esc(st.message ?? '')}</span>`;
          if (sec.collapsed) {
            html += `<span class="count">${e.nodes.size}</span>`;
            if (e.busy) html += `<span class="ind dot dot-running"></span><span class="count">${e.busy}</span>`;
          }
          html += '<span class="fill"></span>';
          if (e.pending) html += `<span class="pending-chip">${esc(tr('{0} pending', e.pending))}</span>`;
          if (st.kind === 'offline') html += `<button class="k-btn k-secondary k-compact continuous" data-act="reconnect">${esc(tr('Reconnect'))}</button>`;
        } else {
          html += `<span class="name">${esc(sec.kind === 'pinned' ? tr('Pinned') : sec.title)}</span><span class="count">${r.count}</span>`;
        }
        el.className = cls;
        el.innerHTML = html;
        break;
      }
      case 'session': {
        const n = r.node;
        const s = n.s;
        const isSel = !!sel && sel.server === n.server && sel.session === s.id;
        const st = titleStatus(s.title);
        const title = st ? st.subject || s.title : s.title;
        const pending = s.pending + r.childPending;
        let html = `<span class="indent" style="width:${r.depth * 24}px"></span>`;
        html += r.children ? `<span class="chev${r.expanded ? ' open' : ''}" data-act="expand"></span>` : '<span class="chev-space"></span>';
        if (!r.depth) html += `<span class="agent agent-${s.agent ?? 'claude'}"></span>`;
        if (st) html += statusChipHtml(st.status, isDone(st), isSel);
        html += `<span class="title">${esc(title)}</span>`;
        if (r.section.kind === 'pinned') html += '';
        if (multi && r.section.kind !== 'server') html += `<span class="stag">${esc(this.hooks.serverName(n.server))}</span>`;
        html += `<span class="slot">${indicatorHtml(indicator(s, pending, !!s.sshHost || s.cwdExists === false))}</span>`;
        html += `<span class="time">${esc(relative(s.updatedAt, now))}</span>`;
        el.className = 'lrow session' + (isSel ? ' selected' : '') + (r.depth ? ' nested' : '');
        el.title = s.title;
        el.innerHTML = html;
        break;
      }
      case 'older':
        el.className = 'lrow older';
        el.innerHTML = r.showing
          ? `<span class="ic-older up"></span>${esc(tr('Including {0} older', r.count))} <a data-act="older">${esc(tr('Show less'))}</a>`
          : `<span class="ic-older"></span>${esc(tr('{0} older hidden', r.count))} <a data-act="older">${esc(tr('Show more'))}</a>`;
        break;
      case 'empty':
        el.className = 'lrow empty';
        el.textContent = r.text === 'matches' ? tr('No matches') : r.text === 'recent' ? tr('No activity in the last 3 days') : tr('No sessions');
        break;
    }
  }

  private onClick(e: MouseEvent): void {
    const target = e.target as HTMLElement;
    const el = target.closest('.lrow') as RowEl | null;
    const row = el?._row;
    if (!row) return;
    const act = (target.closest('[data-act]') as HTMLElement | null)?.dataset.act;
    if (row.t === 'header') {
      if (act === 'reconnect' && row.section.server) this.hooks.reconnect(row.section.server);
      else this.model.toggleSection(row.section);
    } else if (row.t === 'older') {
      if (act === 'older') this.model.toggleOlder(row.server);
      else return;
    } else if (row.t === 'session') {
      if (act === 'expand') this.model.toggleExpanded(row.node);
      else this.hooks.select({ server: row.node.server, session: row.node.s.id });
    } else return;
    this.request();
  }

  /** Scrolls a session's row into view. */
  reveal(ref: SessionRef): void {
    const i = this.model.indexOf(ref.server, ref.session);
    if (i < 0) return;
    const y = i * ROW_H;
    if (y < this.el.scrollTop) this.el.scrollTop = y;
    else if (y + ROW_H > this.el.scrollTop + this.el.clientHeight) this.el.scrollTop = y + ROW_H - this.el.clientHeight;
  }

  /** The flat index of the first painted row (tests). */
  get firstIndex(): number {
    return this.first;
  }
}
