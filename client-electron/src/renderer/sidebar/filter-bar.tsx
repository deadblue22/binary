// The row under the search field (Views/Agents.swift AgentFilterBar):
// Activity View, one-click status filters for the states worth watching,
// and a menu for the agent and the other statuses. Neither filter is saved.

import type { CSSProperties } from 'preact';
import { tr } from '../../shared/i18n.ts';
import { list, listVersion, organizer, servers } from '../state/servers.ts';
import { ACTIVITIES, QUICK_ACTIVITIES, providerName, type Activity } from '../state/session-list.ts';
import { AgentIcon, Icon, cx, showMenu } from '../ui/kit.ts';
import { activityFilter, agentFilter } from './controller.ts';
import { ACTIVITY_SYMBOL, activityLabel } from './row-text.ts';

const AGENTS = ['claude', 'codex', 'agy'] as const;

function toggle(a: Activity): void {
  const next = new Set(activityFilter.peek());
  if (next.has(a)) next.delete(a);
  else next.add(a);
  activityFilter.value = next;
}

const QUICK_TINT: Partial<Record<Activity, string>> = { running: 'var(--running)', waiting: 'var(--warning)' };

export function FilterBar() {
  void listVersion.value;
  const ss = servers.value;
  if (!ss.length) return null;
  const states = list.activityCounts;
  const counts = list.agentCounts;
  const activity = activityFilter.value;
  const agent = agentFilter.value;
  const on = organizer.activityView;
  const others = ACTIVITIES.filter((a) => activity.has(a) && !QUICK_ACTIVITIES.includes(a));
  const multi = ss.some((s) => s.info?.agents);
  const active = !!agent || others.length > 0;
  const openMenu = async (el: HTMLElement) => {
    const total = [...counts.values()].reduce((a, b) => a + b, 0);
    const items = [];
    if (multi || agent) {
      items.push({ type: 'header' as const, label: tr('Agent') });
      items.push({ id: 'agent:', label: `${tr('All')}  ${total}`, checked: !agent });
      for (const k of AGENTS) items.push({ id: 'agent:' + k, label: `${providerName(k)}  ${counts.get(k) ?? 0}`, checked: agent === k });
    }
    items.push({ type: 'header' as const, label: tr('Filter by status') });
    items.push({ id: 'all', label: tr('All statuses'), enabled: activity.size > 0 });
    for (const a of ACTIVITIES) items.push({ id: 'st:' + a, label: `${activityLabel(a)}  ${states.get(a) ?? 0}`, checked: activity.has(a) });
    const id = await showMenu(items, el);
    if (!id) return;
    if (id.startsWith('agent:')) agentFilter.value = id.slice(6) || null;
    else if (id === 'all') activityFilter.value = new Set();
    else if (id.startsWith('st:')) toggle(id.slice(3) as Activity);
  };
  return (
    <div class="filter-bar">
      <div class="fb-row">
        <button class={cx('fb-btn fb-activity', on && 'on')} title={tr('Activity View')} aria-label={tr('Activity View')} aria-pressed={on}
          onClick={() => organizer.set('activityView', !on)}>
          <Icon name={on ? 'clock.fill' : 'clock'} size={13} />
        </button>
        <span class="fb-divider" />
        {QUICK_ACTIVITIES.map((a) => {
          const n = states.get(a) ?? 0;
          const sel = activity.has(a);
          return (
            <button key={a} class={cx('fb-btn fb-chip', sel && 'on', !n && !sel && 'dim')} style={{ '--tint': QUICK_TINT[a] ?? 'var(--success)' } as CSSProperties}
              title={activityLabel(a)} aria-label={activityLabel(a)} aria-pressed={sel} onClick={() => toggle(a)}>
              <Icon name={ACTIVITY_SYMBOL[a]} size={10} />
              <span class="fb-count">{n}</span>
            </button>
          );
        })}
        <span class="fill" />
        <button class={cx('fb-btn fb-menu', active && 'on')} title={tr('Filter by agent or status')} aria-label={tr('Filter by agent or status')} aria-haspopup="menu"
          onClick={(e) => void openMenu(e.currentTarget as HTMLElement)}>
          {agent ? <AgentIcon kind={agent} size={15} /> : <Icon name="line.3.horizontal.decrease" size={13} />}
        </button>
      </div>
      {others.length > 0 && (
        <button class="fb-summary" title={tr('Clear status filter')} aria-label={tr('Clear status filter')}
          onClick={() => activityFilter.value = new Set([...activity].filter((a) => !others.includes(a)))}>
          {others.map((a) => <Icon key={a} name={ACTIVITY_SYMBOL[a]} size={11} />)}
          <span class="fb-sum-text">{others.map(activityLabel).join(', ')}</span>
          <span class="fb-count">{others.reduce((n, a) => n + (states.get(a) ?? 0), 0)}</span>
          <span class="fill" />
          <Icon name="xmark" size={11} />
        </button>
      )}
    </div>
  );
}
