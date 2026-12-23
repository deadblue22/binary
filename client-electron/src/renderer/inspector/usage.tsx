// Plan usage views (Views/UsageViews.swift): the sidebar footer (one
// server's usage rings, one per agent; a menu to pin a server
// or follow the selected session; a button for every server's detail), the
// window row, and the detail popover with Refresh per server.

import { computed, useComputed, useSignal } from '@preact/signals';
import { useRef } from 'preact/hooks';
import { tr } from '../../shared/i18n.ts';
import type { AgentId, PlanUsage } from '../../shared/wire.ts';
import { agentName } from '../composer/format.ts';
import { selection } from '../state/navigation.ts';
import { servers } from '../state/servers.ts';
import { pinnedUsageServer, pinUsageServer, refreshingUsage, refreshUsage, usageByServer } from '../state/usage.ts';
import { planReset, planWindow, planWindowName, relative } from '../ui/format.ts';
import { AgentIcon, cx, IconButton, MenuButton, Popover } from '../ui/kit.ts';
import { UsageBar } from './pieces.tsx';
import { barFraction, footerServer, noUsageText, percentText, planName, showsAgentHeader, usageArcs, usageAt, type UsageArc, usages, usageWarns } from './usage-model.ts';

const nameOf = (id: string) => {
  const s = servers.peek().find((x) => x.view.id === id);
  return s ? s.view.name || s.info?.name || s.view.url : id;
};

/** Servers with readable usage, in the servers' order. */
const withUsage = computed(() => {
  const by = usageByServer.value;
  return servers.value.map((s) => s.view.id).filter((id) => usages(by.get(id)).length > 0);
});

/** The detail popover retains the full breakdown, including model-specific windows. */
function PlanWindowRow({ window: w }: { window: PlanUsage['windows'][number] }) {
  const reset = planReset(w);
  return (
    <div class="pw" title={planWindow(w)}>
      <div class="pw-line">
        <span class="pw-label">{planWindowName(w.kind)}</span>
        <UsageBar percent={w.percent} />
        <span class={cx('pw-pct', usageWarns(w.percent) && 'warn')}>{percentText(w.percent)}</span>
      </div>
      {reset && <div class="pw-reset">{reset}</div>}
    </div>
  );
}

function arcClass(w: UsageArc['window']) {
  return cx(w.kind === 'five_hour' ? 'uf-five' : 'uf-week', usageWarns(w.percent) && 'warn');
}

function Ring({ agent, arcs }: { agent: AgentId; arcs: UsageArc[] }) {
  return (
    <>
      <svg class="uf-dial" width="40" height="40" viewBox="0 0 40 40" fill="none" stroke="currentColor" stroke-width="3.25" stroke-linecap="round" aria-hidden="true">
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
      <AgentIcon kind={agent} size={20} />
    </>
  );
}

function RingTip({ server, agent, arcs }: { server: string; agent: AgentId; arcs: UsageArc[] }) {
  return (
    <div id="uf-tip" class="uf-tip k-popover" role="tooltip" data-side="above">
      <div class="uf-tip-head">{agentName(agent)}<span>{server}</span></div>
      {arcs.map(({ window: w }) => (
        <div key={w.kind} class={cx('uf-tip-row', arcClass(w))}>
          <span>{planWindowName(w.kind)}</span>
          <span>{tr('{0} used', percentText(w.percent))}</span>
          <span class="uf-reset">{planReset(w)}</span>
        </div>
      ))}
    </div>
  );
}

/** Plan usage at the bottom of the sidebar (the `usageFooter` mount point). */
export function UsageFooter() {
  const open = useSignal(false);
  const anchor = useRef<HTMLDivElement>(null);
  const shown = useComputed(() => footerServer(withUsage.value, pinnedUsageServer.value, selection.value?.server));
  const id = shown.value;
  const list = id ? usages(usageByServer.value.get(id)) : [];
  const any = servers.value.length > 0;
  const popover = <Popover anchor={anchor.current} open={open.value} onClose={() => (open.value = false)} width={340}><UsageDetail /></Popover>;
  const preview = useSignal<AgentId | null>(null);
  if (!any) return null;
  const server = id ? nameOf(id) : '';
  const rings = list.map(({ agent, usage }) => ({ agent, arcs: usageArcs(usage) }));
  const active = !open.value && rings.find(r => r.agent === preview.value);
  const toggle = () => {
    preview.value = null;
    open.value = !open.value;
  };
  return (
    <div class="usage-footer" ref={anchor}>
      {id && (
        <MenuButton iconOnly icon="server.rack" help={server + ' · ' + tr("Plan usage of this server's agent accounts")}
          items={() => [
            { id: '', label: tr('Follow Selected Session') },
            { type: 'separator' },
            ...withUsage.peek().map((s) => ({ id: 's:' + s, label: nameOf(s), checked: s === shown.peek() })),
          ]}
          onPick={(x) => pinUsageServer(x.startsWith('s:') ? x.slice(2) : '')} />
      )}
      <div class="uf-rings">
        {rings.map(({ agent, arcs }) => (
          <button type="button" key={agent} class="uf-ring" aria-haspopup="dialog"
            aria-label={[server, agentName(agent), tr('Usage'), ...arcs.map(({ window: w }) => planWindowName(w.kind) + ' ' + percentText(w.percent))].join(' · ')}
            aria-describedby={active && active.agent === agent ? 'uf-tip' : undefined}
            onMouseEnter={() => (preview.value = agent)} onMouseLeave={() => (preview.value = null)}
            onFocus={() => (preview.value = agent)} onBlur={() => (preview.value = null)}
            onKeyDown={(e) => { if (e.key === 'Escape') preview.value = null; }} onClick={toggle}>
            <Ring agent={agent} arcs={arcs} />
          </button>
        ))}
      </div>
      <IconButton icon="chart.bar.xaxis" help={id ? tr('All servers') : tr('Plan usage')} onClick={toggle} />
      {active && <RingTip server={server} agent={active.agent} arcs={active.arcs} />}
      {popover}
    </div>
  );
}

/** Every server's plan windows, with reset times, and Refresh per server. */
export function UsageDetail() {
  const by = usageByServer.value;
  const busy = refreshingUsage.value;
  return (
    <div class="usage-detail">
      {servers.value.map((s) => {
        const id = s.view.id;
        const u = by.get(id);
        const list = usages(u);
        const at = usageAt(u);
        const spinning = busy.has(id);
        return (
          <div class="ud-server" key={id}>
            <div class="ud-head">
              <span class="ud-name">{s.view.name || s.info?.name || s.view.url}</span>
              <span class="uf-spacer" />
              {at && !Number.isNaN(Date.parse(at)) && <span class="ud-at">{tr('as of {0}', relative(at, Date.now(), true))}</span>}
              <IconButton icon="arrow.clockwise" size={22} iconSize={11} busy={spinning} disabled={spinning} help={spinning ? tr('Refreshing…') : tr('Refresh')}
                onClick={() => void refreshUsage(id, true)} />
            </div>
            {list.length ? list.map((item) => (
              <div class="ud-agent" key={item.agent}>
                {showsAgentHeader(list, item.agent) && (
                  <div class="ud-agent-head">
                    <AgentIcon kind={item.agent} size={13} />
                    <span>{agentName(item.agent)}</span>
                    {item.usage.plan && <span class="ud-plan">{planName(item.usage.plan)}</span>}
                  </div>
                )}
                {item.usage.windows.map((w) => <PlanWindowRow key={w.kind} window={w} />)}
              </div>
            )) : <div class="ud-empty">{noUsageText()}</div>}
          </div>
        );
      })}
    </div>
  );
}
