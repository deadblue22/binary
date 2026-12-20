// Incremental Markdown for a streaming assistant row. Finished top-level
// blocks are parsed and turned into DOM once and never touched again; only
// the last (still open) block is re-parsed and replaced when text arrives.

import { md } from './prep.ts';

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
    const rest = this.text.slice(this.stable);
    const tokens = md.parse(rest, {});
    const starts: number[] = [];
    for (const t of tokens) if (t.level === 0 && t.nesting !== -1 && t.map) starts.push(t.map[0]);
    if (starts.length > 1) {
      // All blocks but the last are final: the last can still grow or change type.
      const lastStartLine = starts[starts.length - 1];
      let cut = 0;
      for (let line = 0; line < lastStartLine; line++) cut = rest.indexOf('\n', cut) + 1;
      const finalText = rest.slice(0, cut);
      this.tail.insertAdjacentHTML('beforebegin', md.render(finalText));
      this.stable += cut;
      this.tail.innerHTML = md.render(this.text.slice(this.stable));
    } else {
      this.tail.innerHTML = md.renderer.render(tokens, md.options, {});
    }
    this.parseMs += performance.now() - t0;
    return true;
  }
}
