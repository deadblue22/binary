// The row under the search field (Views/Agents.swift AgentFilterBar):
// Activity View, one-click status filters for the states worth watching,
// and a menu for the agent and the other statuses. Search replaces quick filters with scopes.

import type { CSSProperties } from 'preact';
import { tr } from '../../shared/i18n.ts';
import type { MenuItemSpec } from '../../shared/menu.ts';
import { FILTERS, SORTS, type SessionFilter, type SessionSort } from '../state/sidebar-organizer.ts';
import { list, listVersion, organizer, servers } from '../state/servers.ts';
import { ACTIVITIES, QUICK_ACTIVITIES, providerName, type Activity } from '../state/session-list.ts';
import { AgentIcon, Icon, cx, showMenu } from '../ui/kit.ts';
import { activityFilter, agentFilter, changeSearchScope } from './controller.ts';
import { ACTIVITY_SYMBOL, activityLabel } from './row-text.ts';

const AGENTS = ['claude', 'codex', 'agy'] as const;
const filterLabel = (f: SessionFilter) => (f === 'recent' ? tr('Recent') : f === 'followUp' ? tr('Follow-up') : f === 'all' ? tr('All') : tr('Archived'));
const sortLabel = (s: SessionSort) => (s === 'updated' ? tr('Recent Activity') : s === 'created' ? tr('Created') : s === 'title' ? tr('Title') : tr('Project Folder'));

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
  const searching = list.searching;
  const others = ACTIVITIES.filter((a) => activity.has(a) && (searching || !QUICK_ACTIVITIES.includes(a)));
  const multi = ss.some((s) => s.info?.agents);
  const active = !!agent || activity.size > 0 || organizer.hideRunningElsewhere || (!searching && organizer.filter !== 'recent') || organizer.sort !== 'updated';
  const label = on ? tr('Activity View') : filterLabel(organizer.filter);
  const openMenu = async (el: HTMLElement) => {
    const total = [...counts.values()].reduce((a, b) => a + b, 0);
    const items: MenuItemSpec[] = [];
    if (!searching) {
      items.push({ type: 'header', label: tr('Show') });
      for (const f of FILTERS) items.push({ id: 'filter:' + f, label: filterLabel(f), checked: !on && organizer.filter === f });
      items.push({ type: 'separator' });
    }
    if (multi || agent) {
      items.push({ type: 'submenu', label: tr('Agent'), items: [
        { id: 'agent:', label: `${tr('All')}  ${total}`, checked: !agent },
        ...AGENTS.map(k => ({ id: 'agent:' + k, label: `${providerName(k)}  ${counts.get(k) ?? 0}`, checked: agent === k })),
      ] });
    }
    items.push({ type: 'submenu', label: tr('Filter by status'), items: [
      { id: 'all', label: tr('All statuses'), enabled: activity.size > 0 || organizer.hideRunningElsewhere },
      ...ACTIVITIES.map(a => ({ id: 'st:' + a, label: `${activityLabel(a)}  ${states.get(a) ?? 0}`, checked: activity.has(a) })),
      { type: 'separator' },
      { id: 'hideElsewhere', label: tr('Hide Sessions Running in Other Apps'), checked: organizer.hideRunningElsewhere },
    ] });
    items.push({ type: 'submenu', label: tr('Sort'), items: SORTS.map(s => ({ id: 'sort:' + s, label: sortLabel(s), checked: organizer.sort === s })) });
    const id = await showMenu(items, el);
    if (!id) return;
    if (id.startsWith('filter:')) {
      organizer.set('activityView', false);
      organizer.set('filter', id.slice(7) as SessionFilter);
    } else if (id.startsWith('sort:')) {
      if (!searching) organizer.set('activityView', false);
      organizer.set('sort', id.slice(5) as SessionSort);
    } else if (id.startsWith('agent:')) agentFilter.value = id.slice(6) || null;
    else if (id === 'hideElsewhere') organizer.set('hideRunningElsewhere', !organizer.hideRunningElsewhere);
    else if (id === 'all') {
      activityFilter.value = new Set();
      organizer.set('hideRunningElsewhere', false);
    } else if (id.startsWith('st:')) toggle(id.slice(3) as Activity);
  };
  return (
    <div class="filter-bar">
      <div class="fb-row">
        {searching ? <div class="fb-scopes" role="group" aria-label={tr('Search titles, folders, content, groups')}>
          {(['all', 'titles', 'messages'] as const).map(scope => (
            <button type="button" key={scope} aria-pressed={list.searchScope === scope}
              onMouseDown={e => e.preventDefault()} onClick={() => changeSearchScope(scope)}>
              {scope === 'all' ? tr('All') : scope === 'titles' ? tr('Titles') : tr('Messages')}
            </button>
          ))}
        </div> : <>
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
        </>}
        <span class="fill" />
        <button class={cx('fb-btn fb-menu', active && 'on')} title={tr('Filter and Sort')} aria-label={tr('Filter and Sort')} aria-haspopup="menu"
          onClick={(e) => void openMenu(e.currentTarget as HTMLElement)}>
          {agent && <AgentIcon kind={agent} size={14} />}
          {!searching && <span class="fb-view">{label}</span>}
          <Icon name="line.3.horizontal.decrease" size={13} />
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
