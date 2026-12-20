// Copy on a Markdown code block's header (CodeBlockView): the raw code goes
// to the clipboard and the button says "Copied" (checkmark, success tint)
// for 1.2 s. One delegated listener for every Markdown view (rows, cards,
// permission cards), so rows carry no handlers of their own.

import { tr } from '../../../shared/i18n.ts';
import { bridge, hasBridge } from '../../ui/bridge.ts';

export const COPIED_MS = 1200;

let installed = false;

function copyText(text: string): Promise<void> {
  return hasBridge() ? bridge().copyText(text) : navigator.clipboard.writeText(text);
}

/** Handles Copy in every code block of the document. */
export function installCodeCopy(doc: Document = document): void {
  if (installed) return;
  installed = true;
  doc.addEventListener('click', (e) => {
    const btn = (e.target as Element | null)?.closest?.('.md-copy') as HTMLElement | null;
    const pre = btn?.closest('.code')?.querySelector('pre');
    if (!btn || !pre) return;
    e.preventDefault();
    void copyText(pre.textContent ?? '').then(() => {
      const label = btn.querySelector('.cl');
      const icon = btn.querySelector('.sym');
      btn.classList.add('copied');
      if (label) label.textContent = tr('Copied');
      icon?.classList.replace('i-doc-on-doc', 'i-checkmark');
      clearTimeout(Number(btn.dataset.timer));
      btn.dataset.timer = String(
        setTimeout(() => {
          btn.classList.remove('copied');
          if (label) label.textContent = tr('Copy');
          icon?.classList.replace('i-checkmark', 'i-doc-on-doc');
        }, COPIED_MS),
      );
    });
  });
}
