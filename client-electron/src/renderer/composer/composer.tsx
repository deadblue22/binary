// The message box (send only for now): ↩ sends, ⇧↩ / ⌥↩ insert a line
// break, and ↩ while an input method is composing confirms the candidate.
// While a turn runs, a stop button interrupts it (⌘.).

import { useEffect, useRef, useState } from 'preact/hooks';
import { tr } from '../../shared/i18n.ts';
import type { SessionController } from '../state/session.ts';
import { isViewOnly } from '../state/servers.ts';
import { isBusy, status } from '../ui/status.ts';

export function Composer({ ctl }: { ctl: SessionController }) {
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [queued, setQueued] = useState(false);
  const box = useRef<HTMLTextAreaElement>(null);
  const s = ctl.summary.value;
  const busy = s ? isBusy(status(s)) : false;
  const viewOnly = !!s && isViewOnly(ctl.server, s);

  useEffect(() => {
    setText('');
    box.current?.focus({ preventScroll: true });
  }, [ctl]);

  useEffect(() => {
    // Grow with the text up to a third of the window.
    const el = box.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = Math.min(el.scrollHeight, Math.round(window.innerHeight / 3)) + 'px';
  }, [text]);

  const send = async () => {
    const t = text.trim();
    if (!t || sending) return;
    setSending(true);
    setText('');
    const r = await ctl.send(t);
    setSending(false);
    if (!r.ok) setText(t); // back in the box to try again
    else if (r.queued) {
      setQueued(true);
      setTimeout(() => setQueued(false), 3000);
    }
  };

  if (viewOnly) return <div class="composer readonly">{tr('This session can only be viewed here.')}</div>;
  return (
    <div class="composer">
      {queued && <div class="composer-hint">{tr('Queued: it will be sent when the current turn ends.')}</div>}
      <div class="composer-box">
        <textarea
          ref={box}
          rows={1}
          value={text}
          placeholder={tr('Message')}
          spellcheck={false}
          onInput={(e) => setText((e.target as HTMLTextAreaElement).value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.altKey && !e.isComposing && e.keyCode !== 229) {
              e.preventDefault();
              void send();
            } else if (e.key === '.' && e.metaKey && busy) {
              e.preventDefault();
              void ctl.interrupt();
            }
          }}
        />
        {busy && (
          <button class="round stop" title={tr('Interrupt (⌘.)')} aria-label={tr('Interrupt')} onClick={() => void ctl.interrupt()}>
            <span />
          </button>
        )}
        <button class="round send" title={tr('Send')} aria-label={tr('Send')} disabled={!text.trim() || sending} onClick={() => void send()}>
          <span />
        </button>
      </div>
    </div>
  );
}
