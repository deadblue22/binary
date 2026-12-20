// Find in the conversation (⌘F; TranscriptView.searchBar and find()):
// "Find in conversation" with an options menu (Include Tools, Include
// Thinking, both off), a spinner while older pages load, the "i / n"
// counter, "Loaded messages only" while older pages exist, previous (⇧⌘G),
// next (⌘G, ↩) and close (Esc clears). After 250 ms the whole history is
// loaded, page by page, until none remain or a page adds nothing. One match
// per row, newest first; the selected match is opened, centered and marked,
// and stays open afterwards. Matching runs in the transcript worker.
//
// The bar is drawn with the UI kit (find-view.tsx).

import type { FindOptions } from './items.ts';
import { signal } from '@preact/signals';
import { renderFindBar } from './find-view.tsx';
import type { TranscriptSource } from './source.ts';
import type { Transcript } from './transcript.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class FindBar {
  readonly el: HTMLElement;
  /** Shown (a signal too, for the actions' enabled state). */
  readonly openSignal = signal(false);
  get isOpen(): boolean {
    return this.openSignal.peek();
  }
  query = '';
  options: FindOptions = { tools: false, thinking: false };
  matches: string[] = [];
  selected: string | null = null;
  finding = false;
  source: TranscriptSource | null = null;

  private serial = 0;
  private refresh: ReturnType<typeof setTimeout> | null = null;
  private readonly transcript: Transcript;

  constructor(transcript: Transcript) {
    this.transcript = transcript;
    const el = document.createElement('div');
    el.className = 'find-bar';
    el.hidden = true;
    this.el = el;
    transcript.onItemsChanged = () => this.itemsChanged();
    this.render();
  }

  /** Shows the bar and focuses its field (⌘F). */
  open(): void {
    this.openSignal.value = true;
    this.el.hidden = false;
    this.render();
    const input = this.el.querySelector('input');
    input?.focus();
    input?.select();
    this.transcript.markResized();
  }

  /** Hides the bar and clears the search (Esc, the close button, another session). */
  close(): void {
    const was = this.isOpen;
    this.openSignal.value = false;
    this.el.hidden = true;
    this.serial++;
    this.query = '';
    this.matches = [];
    this.selected = null;
    this.finding = false;
    this.transcript.setMarks({ query: '', matches: new Set(), selected: null });
    this.render();
    if (was) this.transcript.markResized();
  }

  setQuery(q: string): void {
    this.query = q;
    this.render();
    void this.run();
  }

  setOptions(o: Partial<FindOptions>): void {
    this.options = { ...this.options, ...o };
    void this.run();
  }

  /** Next (1) or previous (-1) match, wrapping around. */
  step(delta: number): void {
    const n = this.matches.length;
    if (!n) return;
    const i = this.selected ? this.matches.indexOf(this.selected) : -1;
    this.select(this.matches[((i < 0 ? 0 : i) + delta + n) % n]);
  }

  private select(id: string | null): void {
    const changed = id !== this.selected;
    this.selected = id;
    this.applyMarks();
    this.render();
    // The selected match opens and comes into view (and stays open afterwards).
    if (changed && id) void this.transcript.jump(id, { open: true, flash: false, isCurrent: () => this.selected === id && this.isOpen });
  }

  private applyMarks(): void {
    this.transcript.setMarks({ query: this.isOpen ? this.query : '', matches: new Set(this.matches), selected: this.isOpen ? this.selected : null });
  }

  /** Matches in the loaded rows now; after 250 ms, every older page too. */
  private async run(): Promise<void> {
    const serial = ++this.serial;
    this.selected = null;
    this.finding = false;
    await this.update(serial);
    if (serial !== this.serial) return;
    if (!this.isOpen || !this.query) {
      this.render();
      return;
    }
    await sleep(250);
    if (serial !== this.serial) return;
    const src = this.source;
    this.finding = true;
    this.transcript.follow = false;
    this.render();
    while (src && src.hasMore && serial === this.serial) {
      if (src.loadingOlder) {
        await sleep(100);
        continue;
      }
      const first = this.transcript.firstItemId();
      await src.loadOlder();
      await this.transcript.settled();
      if (serial !== this.serial) return;
      await this.update(serial);
      // A failed or offline request must not loop or claim a complete search.
      if (this.transcript.firstItemId() === first) break;
    }
    if (serial !== this.serial) return;
    this.finding = false;
    this.render();
  }

  private async update(serial: number): Promise<void> {
    const src = this.source;
    const ids = src && this.isOpen && this.query ? await src.find(this.query, this.options) : [];
    if (serial !== this.serial) return;
    this.matches = ids;
    if (!this.selected || !ids.includes(this.selected)) this.select(ids[0] ?? null);
    else {
      this.applyMarks();
      this.render();
    }
  }

  /** Rows arrived (live entries, a page): matches are taken again. */
  private itemsChanged(): void {
    if (!this.isOpen || !this.query || this.refresh) return;
    this.refresh = setTimeout(() => {
      this.refresh = null;
      void this.update(this.serial);
    }, 100);
  }

  private render(): void {
    renderFindBar(this, this.el);
  }
}
