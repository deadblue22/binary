// Incremental Markdown for a streaming assistant row. Finished top-level blocks
// are parsed and turned into DOM once and never touched again; only the last
// (still open) block is re-parsed and replaced when text arrives.

import { md } from "../shared/prep.js";

export class StreamingMarkdown {
  constructor(el) {
    this.el = el; // the row's content element
    this.text = "";
    this.stable = 0; // text before this offset is committed as final blocks
    this.tail = document.createElement("div");
    this.tail.className = "md-tail";
    this.el.appendChild(this.tail);
    this.dirty = false;
    this.parseMs = 0;
  }

  append(s) {
    this.text += s;
    this.dirty = true;
  }

  // Applies pending text to the DOM. Returns true if the DOM changed.
  flush() {
    if (!this.dirty) return false;
    this.dirty = false;
    const t0 = performance.now();
    const rest = this.text.slice(this.stable);
    const tokens = md.parse(rest, {});
    // Top-level block starts (line numbers relative to `rest`).
    const starts = [];
    for (const t of tokens) if (t.level === 0 && t.nesting !== -1 && t.map) starts.push(t);
    if (starts.length > 1) {
      // All blocks but the last are final: the last can still grow or change type.
      const lastStartLine = starts[starts.length - 1].map[0];
      let cut = 0;
      for (let line = 0; line < lastStartLine; line++) cut = rest.indexOf("\n", cut) + 1;
      const finalText = rest.slice(0, cut);
      const finalTokens = md.parse(finalText, {});
      const html = md.renderer.render(finalTokens, md.options, {});
      this.tail.insertAdjacentHTML("beforebegin", html);
      this.stable += cut;
      const tailTokens = md.parse(this.text.slice(this.stable), {});
      this.tail.innerHTML = md.renderer.render(tailTokens, md.options, {});
    } else {
      this.tail.innerHTML = md.renderer.render(tokens, md.options, {});
    }
    this.parseMs += performance.now() - t0;
    return true;
  }
}
