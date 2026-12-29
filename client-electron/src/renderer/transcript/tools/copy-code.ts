// Copy on a Markdown code block's header (CodeBlockView): the raw code goes
// to the clipboard and the button says "Copied" (checkmark, success tint)
// for 1.2 s. One delegated listener for every Markdown view (rows, cards,
// permission cards), so rows carry no handlers of their own.

import { tr } from '../../../shared/i18n.ts';
import { performCopy, writeText } from '../../ui/clipboard.ts';

let installed = false;

/** Handles Copy in every code block of the document. */
export function installCodeCopy(doc: Document = document): void {
  if (installed) return;
  installed = true;
  doc.addEventListener('click', (e) => {
    const btn = (e.target as Element | null)?.closest?.('.md-copy') as HTMLElement | null;
    const pre = btn?.closest('.code')?.querySelector('pre');
    if (!btn || !pre) return;
    e.preventDefault();
    const text = pre.textContent ?? '';
    void performCopy(() => writeText(text), (copied) => {
      const label = btn.querySelector('.cl');
      const icon = btn.querySelector('.sym');
      btn.classList.toggle('copied', copied);
      if (label) label.textContent = copied ? tr('Copied') : tr('Copy');
      icon?.classList.toggle('i-doc-on-doc', !copied);
      icon?.classList.toggle('i-checkmark', copied);
    });
  });
}
