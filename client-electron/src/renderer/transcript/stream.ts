// Incremental Markdown for a streaming assistant row. Finished top-level
// blocks are parsed and turned into DOM once and never touched again; only
// the still-open end (markdown.ts stableCut: the last block, or the last two
// when the last line can still change what the one before it holds) is
// re-parsed and replaced when text arrives.

import { renderBlocks, splitOpen } from './markdown.ts';

// Preserve animation times across DOM replacements. The offset counts
// rendered text before the current tail, not Markdown delimiters.
const fadeMs = 180;
type Batch = { start: number; time: number };

export class StreamFade {
  private batches: Batch[] = [];
  private rendered = 0;

  paint(el: HTMLElement, offset: number): void {
    const now = performance.now();
    const length = offset + el.textContent!.length;
    this.batches = this.batches.filter(b => now - b.time < fadeMs && b.start < length);
    // Don't animate large catch-up snapshots when returning to a session.
    if (length > this.rendered && length - this.rendered <= 256) {
      this.batches.push({ start: this.rendered, time: now });
    }
    this.rendered = length;
    fadeTail(el, this.batches, length, now);
  }
}

function fadeTail(el: HTMLElement, batches: Batch[], length: number, now: number): void {
  if (!batches.length) return;
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  while (walker.lastChild()) { /* seek the last text node */ }
  let i = batches.length - 1;
  for (let node = walker.currentNode; node !== el && i >= 0; ) {
    const text = node as Text;
    const prev = walker.previousNode();
    length -= text.length;
    while (i >= 0) {
      const { start, time } = batches[i];
      let offset = Math.max(0, start - length);
      if (offset < text.length && !text.parentElement?.closest('.code-hdr, .mk')) {
        // An incomplete surrogate pair may have arrived across two frames.
        if (offset && /[\uDC00-\uDFFF]/.test(text.data[offset])) offset--;
        const part = offset ? text.splitText(offset) : text;
        const span = document.createElement('span');
        span.className = 'stream-fade';
        span.style.animationDelay = (time - now) + 'ms';
        part.replaceWith(span);
        span.append(part);
      }
      if (start <= length) break;
      i--;
    }
    if (!prev || length <= batches[0].start) break;
    node = prev;
  }
}

export class StreamingMarkdown {
  readonly el: HTMLElement;
  text = '';
  private stable = 0; // text before this offset is committed as final blocks
  private tail: HTMLElement;
  private dirty = false;
  private fade = new StreamFade();
  private committed = 0;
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
    this.fade = new StreamFade();
    this.committed = 0;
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
      const blocks = document.createElement('template');
      blocks.innerHTML = renderBlocks(done);
      this.committed += blocks.content.textContent!.length;
      this.tail.before(blocks.content);
      this.stable += cut;
    }
    this.tail.innerHTML = renderBlocks(open);
    this.fade.paint(this.tail, this.committed);
    this.parseMs += performance.now() - t0;
    return true;
  }
}
