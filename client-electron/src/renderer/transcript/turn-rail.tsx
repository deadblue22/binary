// A bounded window over the conversation. Only an actual change of turn,
// viewport size or history page needs to redraw the marks.
import { render } from 'preact';
import { tr } from '../../shared/i18n.ts';
import type { SessionRef } from '../state/navigation.ts';
import type { Transcript } from './transcript.ts';
import { TurnIndex, type Turn } from './turns.ts';

const STEP = 11;
const clamp = (v: number, max: number) => Math.max(0, Math.min(v, max));

function savedIds(key: string): Set<string> {
  try {
    const ids: unknown = JSON.parse(localStorage.getItem(key) ?? '[]');
    if (Array.isArray(ids)) return new Set(ids.filter(id => typeof id === 'string'));
  } catch { /* Still usable without persisted bookmarks. */ }
  return new Set();
}

export class TurnRail {
  private readonly el = document.createElement('nav');
  private readonly transcript: Transcript;
  private readonly resize: ResizeObserver;
  private index = new TurnIndex();
  private storageKey = '';
  private saved = new Set<string>();
  private active = -1;
  private start = 0;
  private size = 0;
  private height = 0;
  private hover?: Turn;
  private dirty = false;
  private loading = false;
  private wheel = 0;
  private warmup?: ReturnType<typeof setTimeout>;
  private lastBookmark?: string;

  constructor(transcript: Transcript) {
    this.transcript = transcript;
    this.el.className = 'turn-rail';
    this.el.setAttribute('aria-label', tr('Conversation'));
    this.el.hidden = true;
    transcript.scroller.after(this.el);
    // Keep the fan of marks in the gutter, even with both side panels open.
    this.resize = new ResizeObserver(([entry]) => {
      const room = (entry.contentRect.width - transcript.column.clientWidth) / 2 - 12;
      this.el.style.setProperty('--rail-scale', String(Math.min(1, Math.max(.5, room / 28))));
    });
    this.resize.observe(transcript.scroller);
    transcript.onBatch = op => {
      if (op.op === 'remove' || op.op === 'update') return;
      if (op.op === 'reset') {
        this.index = new TurnIndex();
        this.hover = undefined;
        this.loading = false;
        clearTimeout(this.warmup);
        // The initial tail can consist entirely of tools. Give the selected
        // session one extra page, never a full scan on each fast switch.
        if (op.hasMore) this.warmup = setTimeout(() => {
          const pager = transcript.pager;
          if (!this.hover && transcript.follow && this.index.turns.length < 6 &&
            pager?.canPrefetch && pager.hasMore && !pager.loadingOlder) void pager.loadOlder();
        }, 1000);
      }
      const count = this.index.turns.length;
      this.index.apply(op);
      if (op.op === 'prepend' && this.hover) this.start += this.index.turns.length - count;
      this.dirty = true;
    };
    transcript.onViewport = () => this.update();
    this.el.addEventListener('pointerleave', () => this.close());
    this.el.addEventListener('focusout', e => {
      if (!this.el.contains(e.relatedTarget as Node | null)) this.close();
    });
    this.el.addEventListener('keydown', e => this.key(e));
    this.el.addEventListener('wheel', e => {
      e.preventDefault();
      this.wheel += e.deltaY * (e.deltaMode === 1 ? STEP : 1);
      const steps = Math.trunc(this.wheel / STEP);
      if (!steps) return;
      this.wheel %= STEP;
      if (steps < 0 && !this.start && this.transcript.hasMore) return void this.older();
      this.move(steps);
    }, { passive: false });
  }

  reset(ref: SessionRef | null): void {
    this.index = new TurnIndex();
    clearTimeout(this.warmup);
    this.lastBookmark = undefined;
    this.storageKey = ref ? 'turns:' + JSON.stringify([ref.server, ref.session, ref.agent]) : '';
    this.saved = ref ? savedIds(this.storageKey) : new Set();
    this.hover = undefined;
    this.active = -1;
    this.start = this.wheel = 0;
    this.loading = false;
    this.el.hidden = true;
    render(null, this.el);
  }

  destroy(): void {
    this.resize.disconnect();
    this.transcript.onBatch = this.transcript.onViewport = null;
    this.reset(null);
    this.el.remove();
  }

  private update(): void {
    const t = this.transcript;
    const n = this.index.turns.length;
    const row = t.row(t.rowAt(t.top + Math.min(70, t.vh * 0.2)));
    const active = t.follow || row?.zone === 2 ? n - 1 : row?.zone === 1 ? this.index.at(row.pos) : -1;
    if (!this.dirty && active === this.active && this.height === t.vh) return;
    this.dirty = false;
    this.height = t.vh;
    this.active = active;
    this.size = clamp(Math.floor((this.height - 92) / STEP), 64);
    if (!this.hover) this.center();
    this.draw();
  }

  private center(): void {
    this.start = clamp(this.active - Math.floor(this.size / 2), this.index.turns.length - this.size);
  }

  private close(): void {
    this.hover = undefined;
    this.center();
    this.draw();
  }

  private move(delta: number): void {
    const turns = this.index.turns;
    const offset = this.hover ? this.index.at(this.hover.pos) - this.start : 0;
    this.start = clamp(this.start + delta, turns.length - this.size);
    this.hover = turns[this.start + offset];
    this.draw();
  }

  private async older(): Promise<void> {
    const pager = this.transcript.pager;
    if (this.loading || !pager?.hasMore || pager.loadingOlder) return;
    const index = this.index;
    const count = index.turns.length;
    this.loading = true;
    this.draw();
    try {
      // A long tool run can span several pages without a user message.
      while (index === this.index && pager.hasMore && index.turns.length === count) {
        const first = this.transcript.firstItemId();
        await pager.loadOlder();
        await this.transcript.settled();
        if (first === this.transcript.firstItemId()) break;
      }
    } finally {
      if (index === this.index) {
        this.loading = false;
        this.start = Math.max(0, index.turns.length - count - Math.ceil(this.size / 2));
        this.hover = undefined;
        this.draw();
      }
    }
  }

  private peek(turn: Turn): void {
    if (this.hover === turn) return;
    this.hover = turn;
    this.draw();
  }

  private jump(turn: Turn): void {
    const t = this.transcript;
    const row = t.rowById(turn.id);
    if (!row) return;
    t.center(row, true);
    t.flash(turn.id);
  }

  private async nextBookmark(): Promise<void> {
    if (this.loading || !this.saved.size) return;
    const ids = [...this.saved];
    const next = (ids.indexOf(this.lastBookmark ?? '') + 1) % ids.length;
    this.lastBookmark = ids[next];
    this.hover = undefined;
    const index = this.index;
    this.loading = true;
    this.draw();
    try {
      await this.transcript.jump(ids[next], { alignTop: true, isCurrent: () => this.index === index });
    } finally {
      if (this.index === index) {
        this.loading = false;
        this.close();
      }
    }
  }

  private bookmark(turn: Turn): void {
    if (!this.saved.delete(turn.id)) this.saved.add(turn.id);
    try {
      if (this.saved.size) localStorage.setItem(this.storageKey, JSON.stringify([...this.saved]));
      else localStorage.removeItem(this.storageKey);
    } catch { /* Keep the in-memory marks. */ }
    this.draw();
  }

  private key(e: KeyboardEvent): void {
    if (e.key === 'Escape') {
      this.close();
      (document.activeElement as HTMLElement)?.blur();
      e.stopPropagation();
      return;
    }
    if (!this.hover || !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return;
    e.stopPropagation();
    e.preventDefault();
    const turns = this.index.turns;
    const next = e.key === 'Home' ? 0 : e.key === 'End' ? turns.length - 1 :
      this.index.at(this.hover.pos) + (e.key === 'ArrowDown' ? 1 : -1);
    if (next < 0 && this.transcript.hasMore) return void this.older();
    if (!turns[next]) return;
    this.start = Math.max(0, Math.min(next, Math.max(this.start, next - this.size + 1)));
    this.peek(turns[next]);
    this.el.querySelector<HTMLElement>('.turn-tick.peek')?.focus({ preventScroll: true });
  }

  private draw(): void {
    const turns = this.index.turns;
    const older = !this.start && this.transcript.hasMore;
    const page = turns.slice(this.start, this.start + this.size);
    this.el.hidden = !this.size || (!page.length && !older && !this.saved.size);
    if (this.el.hidden) return;
    const focus = this.hover;
    const selected = focus ? page.indexOf(focus) : -1;
    const pin = focus && this.saved.has(focus.id);
    const bookmarkIcon = (filled: boolean) => (
      <svg viewBox="0 0 16 16" width="15" height="15" stroke="currentColor" stroke-width="1.35"
        stroke-linejoin="round" fill={filled ? 'currentColor' : 'none'}>
        <path d="M4.8 1.75h6.4a2 2 0 0 1 2 2v9.5c0 .7-.6 1-1.2.7l-4-2.4-4 2.4c-.6.3-1.2 0-1.2-.7v-9.5a2 2 0 0 1 2-2Z" />
      </svg>
    );
    this.el.style.bottom = (this.height - page.length * STEP) / 2 + 'px';
    const mid = (selected + 0.5) * STEP;
    const y = Math.max(64 - (this.height - page.length * STEP) / 2, Math.min(mid, (this.height + page.length * STEP) / 2 - 64));
    render(<>
      {!!this.saved.size && <button class="turn-edge bookmarks" type="button" title={tr('Go to next bookmark')}
        aria-label={tr('Go to next bookmark')} disabled={this.loading} onClick={() => void this.nextBookmark()}>
        {bookmarkIcon(true)}
      </button>}
      {(older || this.start > 0) && <button class="turn-edge earlier" type="button" title={tr('Older')}
        disabled={this.loading} onPointerEnter={() => { this.hover = undefined; this.draw(); }}
        onClick={() => older ? void this.older() : this.move(-Math.max(1, this.size - 1))}>{this.loading ? '…' : '⌃'}</button>}
      {page.map((turn, i) => {
        const current = i + this.start === this.active;
        const distance = selected < 0 ? Infinity : Math.abs(i - selected);
        const marked = this.saved.has(turn.id);
        const width = [28, 21, 15, 10][distance] ?? (current ? 15 : marked ? 11 : 6);
        return <button key={turn.id} type="button" data-turn={turn.id} aria-label={turn.question || tr('Image')}
          class={'turn-tick' + (distance === 0 ? ' peek' : '') + (marked ? ' saved' : '')}
          aria-current={current ? 'step' : undefined} tabIndex={i === clamp(this.active - this.start, page.length - 1) ? 0 : -1}
          style={{ height: STEP + 'px', '--tick': width + 'px' }}
          onPointerEnter={() => this.peek(turn)} onFocus={() => this.peek(turn)} onClick={() => this.jump(turn)} />;
      })}
      {this.start + page.length < turns.length && <button class="turn-edge later" type="button" title={tr('Latest')}
        onClick={() => this.move(Math.max(1, this.size - 1))}>⌄</button>}
      {focus && selected >= 0 && <div class="turn-preview" style={{ top: y + 'px' }}>
        <div class="turn-card">
          <button class="turn-jump" type="button" onClick={() => this.jump(focus)}>
            <strong>{focus.question || tr('Image')}</strong>
            {focus.answer && <span>{focus.answer}</span>}
          </button>
          <button class="turn-pin" type="button" aria-pressed={!!pin} title={pin ? tr('Unstar') : tr('Star')}
            aria-label={pin ? tr('Unstar') : tr('Star')} onClick={() => this.bookmark(focus)}>
            {bookmarkIcon(!!pin)}
          </button>
        </div>
      </div>}
    </>, this.el);
  }
}
