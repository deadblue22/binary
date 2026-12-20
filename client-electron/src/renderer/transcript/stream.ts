// Incremental Markdown for a streaming assistant row. Finished top-level
// blocks are parsed and turned into DOM once and never touched again; only
// the still-open end (markdown.ts stableCut: the last block, or the last two
// when the last line can still change what the one before it holds) is
// re-parsed and replaced when text arrives.

import { renderBlocks, splitOpen } from './markdown.ts';

export class StreamingMarkdown {
  readonly el: HTMLElement;
  text = '';
  private stable = 0; // text before this offset is committed as final blocks
  private tail: HTMLElement;
  private dirty = false;
  parseMs = 0;

  constructor(el: HTMLElement) {
    this.el = el;
    this.tail = document.createElement('div');
    this.tail.className = 'md-tail';
    this.el.appendChild(this.tail);
  }

  append(s: string): void {
    if (!s) return;
    this.text += s;
    this.dirty = true;
  }

  /** Sets the whole text: appends when it extends what is shown, else starts over. */
  set(full: string): void {
    if (full.startsWith(this.text)) {
      this.append(full.slice(this.text.length));
      return;
    }
    this.text = full;
    this.stable = 0;
    this.el.textContent = '';
    this.tail = document.createElement('div');
    this.tail.className = 'md-tail';
    this.el.appendChild(this.tail);
    this.dirty = true;
  }

  /** Applies pending text to the DOM. Returns true if the DOM changed. */
  flush(): boolean {
    if (!this.dirty) return false;
    this.dirty = false;
    const t0 = performance.now();
    // One parse of the open part: the blocks that became final are drawn once, before the tail.
    const { cut, done, open } = splitOpen(this.text.slice(this.stable));
    if (cut > 0) {
      this.tail.insertAdjacentHTML('beforebegin', renderBlocks(done));
      this.stable += cut;
    }
    this.tail.innerHTML = renderBlocks(open);
    this.parseMs += performance.now() - t0;
    return true;
  }
}
