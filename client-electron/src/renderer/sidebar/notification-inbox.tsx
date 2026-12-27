import { useRef, useState } from 'preact/hooks';
import { tr } from '../../shared/i18n.ts';
import { displayName, net, servers, summaryOf } from '../state/servers.ts';
import { select } from '../state/navigation.ts';
import { Icon } from '../ui/kit.ts';
import { Popover } from '../ui/popover.tsx';
import { relative } from '../ui/format.ts';

export function NotificationInbox() {
  const anchor = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const sources = servers.value;
  const count = sources.reduce((n, s) => n + (s.unread?.length ?? 0), 0);
  const rows = open ? sources.flatMap(s => (s.unread ?? []).map(n => ({
    ...n, server: s.view.id, source: displayName(s),
  }))).sort((a, b) => b.at - a.at) : [];

  // Submit only IDs on screen. The live inbox remains authoritative, including
  // new messages that arrive before a bulk request completes.
  async function read(items: typeof rows) {
    setSaving(true);
    setFailed(false);
    const grouped = new Map<string, string[]>();
    for (const { server, id } of items) {
      if (!grouped.has(server)) grouped.set(server, []);
      grouped.get(server)!.push(id);
    }
    const results = await Promise.allSettled([...grouped].map(([server, ids]) => net.call.readNotifications(server, ids)));
    const ok = results.every(result => result.status === 'fulfilled');
    setSaving(false);
    setFailed(!ok);
    return ok;
  }

  return <>
    <button ref={anchor} type="button" class="sb-bell" aria-label={tr('Unread notifications') + ', ' + tr('{0} unread', count)}
      title={tr('Unread notifications')} aria-haspopup="dialog" aria-expanded={open}
      onClick={() => { setFailed(false); setOpen(!open); }}>
      <Icon name="bell" size={15} />
      {count > 0 && <span class="inbox-badge">{count > 99 ? '99+' : count}</span>}
    </button>
    <Popover anchor={anchor.current} open={open} onClose={() => setOpen(false)} width={368} tallest={480} class="inbox" noFocus>
      <header>
        <strong>{tr('Unread notifications')}</strong>
        <span class="k-badge">{count}</span>
        {count > 0 && <button class="inbox-all" disabled={saving} onClick={() => void read(rows)}>{tr('Mark all as read')}</button>}
      </header>
      {failed && <div role="alert">{tr('Could not mark notifications as read.')}</div>}
      {!count && <div class="inbox-empty"><Icon name="checkmark.circle" size={20} />{tr('No unread notifications')}</div>}
      <div class="inbox-list">
        {rows.map(n => <div class="inbox-item" key={n.server + ':' + n.id}>
          <button class="inbox-open" disabled={saving} onClick={() => {
            select({ server: n.server, session: n.session });
            void read([n]).then(ok => { if (ok) setOpen(false); });
          }}>
            <span class="inbox-heading">
              {n.priority === 'high' && <span class="inbox-urgent" title={tr('Agent needs attention')}>!</span>}
              <strong>{n.title}</strong>
              <time title={new Date(n.at).toLocaleString()}>{relative(n.at)}</time>
            </span>
            <span class="inbox-message">{n.message}</span>
            <span class="inbox-origin">{n.source} · {summaryOf(n.server, n.session)?.title || n.session}</span>
          </button>
          <button class="inbox-read" title={tr('Mark as read')} aria-label={tr('Mark as read')} disabled={saving}
            onClick={() => void read([n])}><Icon name="checkmark" size={14} /></button>
        </div>)}
      </div>
    </Popover>
  </>;
}
