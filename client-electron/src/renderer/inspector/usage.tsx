// Sidebar plan usage: one server, one ring per agent, refresh on hover or focus.

import { computed, useComputed, useSignal } from '@preact/signals';
import type { ComponentChildren } from 'preact';
import { useEffect, useRef } from 'preact/hooks';
import { tr } from '../../shared/i18n.ts';
import type { AgentId, PlanUsage } from '../../shared/wire.ts';
import { agentName } from '../composer/format.ts';
import { selection } from '../state/navigation.ts';
import { servers } from '../state/servers.ts';
import { pinnedUsageServer, pinUsageServer, refreshingUsage, refreshUsage, usageByServer } from '../state/usage.ts';
import { planReset, planWindowName, relative } from '../ui/format.ts';
import { AgentIcon, cx, IconButton, MenuButton } from '../ui/kit.ts';
import { agyQuotaGroups, resetIn, barFraction, footerServer, noUsageText, percentText, planName, usageArcs, type AgentUsage, type UsageArc, usages, usageWarns } from './usage-model.ts';

const nameOf = (id: string) => {
  const s = servers.peek().find((x) => x.view.id === id);
  return s ? s.view.name || s.info?.name || s.view.url : id;
};

/** Servers with readable usage, in the servers' order. */
const withUsage = computed(() => {
  const by = usageByServer.value;
  return servers.value.map((s) => s.view.id).filter((id) => usages(by.get(id)).length > 0);
});

function arcClass(w: UsageArc['window']) {
  return cx(w.kind === 'five_hour' ? 'uf-five' : 'uf-week', usageWarns(w.percent) && 'warn');
}

function Ring({ agent, arcs }: { agent: AgentId; arcs: UsageArc[] }) {
  return (
    <>
      <svg class="uf-dial" width="26" height="26" viewBox="0 0 40 40" fill="none" stroke="currentColor" stroke-width="3.25" stroke-linecap="round" aria-hidden="true">
        {arcs.map(({ window: w, start, sweep }) => {
          const fraction = barFraction(w.percent);
          return (
            <g key={w.kind} class={arcClass(w)} transform={`rotate(${start - 90} 20 20)`}>
              <circle cx="20" cy="20" r="17.5" pathLength="360" opacity="0.2" stroke-dasharray={`${sweep} 360`} />
              {fraction > 0 && <circle cx="20" cy="20" r="17.5" pathLength="360" stroke-dasharray={`${sweep * fraction} 360`} />}
            </g>
          );
        })}
      </svg>
      <AgentIcon kind={agent} size={14} />
    </>
  );
}

function AntigravityQuota({ usage }: { usage: PlanUsage }) {
  const now = Date.now();
  const showReset = usage.windows.some(w => w.resetsAt && Date.parse(w.resetsAt) > now);
  return (
    <table class="uf-quota" aria-label={tr('Plan Usage')}>
      {agyQuotaGroups(usage).map(({ label, rows }, i) => (
        <tbody key={label}>
          <tr>
            <th scope="rowgroup">{label}</th>
            {i === 0 && <th scope="col">{tr('Used')}</th>}
            {i === 0 && showReset && <th scope="col">{tr('Resets in')}</th>}
          </tr>
          {rows.map(({ name, window: w }) => (
            <tr key={w.kind} title={planReset(w, now)}>
              <th scope="row">{name}</th>
              <td class={usageWarns(w.percent) ? 'warn' : ''}>{percentText(w.percent)}</td>
              {showReset && <td>{resetIn(w.resetsAt, now)}</td>}
            </tr>
          ))}
        </tbody>
      ))}
    </table>
  );
}

function UsageTip({ server, item }: { server: string; item?: AgentUsage }) {
  const busy = refreshingUsage.value.has(server);
  const usage = item?.usage;
  const title = item ? agentName(item.agent) : tr('Plan usage');
  const at = usage?.at;
  const updated = at && !Number.isNaN(Date.parse(at)) && relative(at, Date.now(), true);
  const detail = [
    usage?.plan && planName(usage.plan),
    updated && (item?.agent === 'agy' ? updated : tr('as of {0}', updated)),
  ].filter(Boolean).join(' · ');
  return (
    <div class="uf-tip k-popover" role="group" aria-label={title} data-side="above">
      <div class="uf-tip-head">
        {title}
        <span>{nameOf(server)}</span>
        <IconButton icon="arrow.clockwise" size={22} iconSize={12} busy={busy} aria-disabled={busy}
          help={busy ? tr('Refreshing…') : tr('Refresh')} onClick={() => void refreshUsage(server, true)} />
      </div>
      <div class="uf-meta">{item ? detail : noUsageText()}</div>
      {item?.agent === 'agy' ? <AntigravityQuota usage={item.usage} /> : usage?.windows.map(w => (
        <div key={w.kind} class={cx('uf-tip-row', arcClass(w))}>
          <span>{planWindowName(w.kind)}</span>
          <span>{tr('{0} used', percentText(w.percent))}</span>
          <span class="uf-reset">{planReset(w)}</span>
        </div>
      ))}
    </div>
  );
}

type Preview = AgentId | 'empty' | null;

/** Keep the trigger and Refresh in the same pointer and keyboard focus region. */
function UsageTarget({ children, server, item, preview, select }: {
  children: ComponentChildren; server: string; item?: AgentUsage;
  preview: Preview; select: (next: Preview, pointer?: boolean) => void;
}) {
  const key = item?.agent ?? 'empty';
  const active = preview === key;
  return (
    <div class="uf-target" onMouseEnter={() => select(key, true)} onMouseLeave={() => select(null, true)}
      onFocusCapture={() => select(key)}
      onBlurCapture={e => { if (active && !e.currentTarget.contains(e.relatedTarget as Node | null)) select(null); }}
      onKeyDown={e => {
        if (e.key !== 'Escape' || !active) return;
        e.stopPropagation();
        (e.currentTarget.firstElementChild as HTMLElement).focus();
        select(null);
      }}>
      {children}
      {active && <UsageTip server={server} item={item} />}
    </div>
  );
}

export function UsageFooter() {
  // Without any readings, let the user pick a server to refresh.
  const choices = useComputed(() => withUsage.value.length ? withUsage.value : servers.value.map(s => s.view.id));
  const shown = useComputed(() => footerServer(choices.value, pinnedUsageServer.value, selection.value?.server));
  const preview = useSignal<Preview>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const id = shown.value;
  if (!id) return null;
  const list = usages(usageByServer.value.get(id));
  const select = (next: Preview, pointer = false) => {
    clearTimeout(timer.current);
    // A diagonal path to Refresh may briefly cross the next ring. Open
    // immediately, but wait before switching or closing an existing panel.
    if (pointer && preview.peek() && preview.peek() !== next) {
      timer.current = setTimeout(() => { preview.value = next; }, 140);
    } else {
      preview.value = next;
    }
  };
  const target = { server: id, preview: preview.value, select };
  const menu = (
    <MenuButton iconOnly icon="server.rack" help={nameOf(id) + ' · ' + tr("Plan usage of this server's agent accounts")}
      items={() => [
        { id: '', label: tr('Follow Selected Session') },
        { type: 'separator' },
        ...choices.peek().map((s) => ({ id: 's:' + s, label: nameOf(s), checked: s === shown.peek() })),
      ]}
      onPick={(x) => pinUsageServer(x.startsWith('s:') ? x.slice(2) : '')} />
  );
  return (
    <div class="usage-footer">
      {list.length ? menu : <UsageTarget {...target}>{menu}</UsageTarget>}
      <div class="uf-rings">
        {list.map(item => {
          const { agent, usage } = item;
          const arcs = usageArcs(usage);
          return (
            <UsageTarget key={agent} {...target} item={item}>
              <div class="uf-ring" tabIndex={0} role="group"
                aria-label={[nameOf(id), agentName(agent), tr('Usage'), ...arcs.map(({ window: w }) => planWindowName(w.kind) + ' ' + percentText(w.percent))].join(' · ')}>
                <Ring agent={agent} arcs={arcs} />
              </div>
            </UsageTarget>
          );
        })}
      </div>
    </div>
  );
}
