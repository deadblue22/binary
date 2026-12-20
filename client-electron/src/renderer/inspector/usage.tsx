// Plan usage views (Views/UsageViews.swift): the sidebar footer (one
// server's windows, each row marked with its agent; a menu to pin a server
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
import { AgentIcon, Button, cx, Icon, IconButton, MenuButton, Popover } from '../ui/kit.ts';
import { UsageBar } from './pieces.tsx';
import { footerRows, footerServer, noUsageText, percentText, planName, showsAgentHeader, usageAt, usages, usageWarns } from './usage-model.ts';

const nameOf = (id: string) => {
  const s = servers.peek().find((x) => x.view.id === id);
  return s ? s.view.name || s.info?.name || s.view.url : id;
};

/** Servers with readable usage, in the servers' order. */
const withUsage = computed(() => {
  const by = usageByServer.value;
  return servers.value.map((s) => s.view.id).filter((id) => usages(by.get(id)).length > 0);
});

/** "Week ▓▓▓░░ 60%" for one plan window; `showReset` adds "resets … · in …" under it. */
export function PlanWindowRow({ label, window: w, showReset, agent }: { label: string; window: PlanUsage['windows'][number]; showReset?: boolean; agent?: AgentId }) {
  const reset = showReset ? planReset(w) : undefined;
  return (
    <div class={cx('pw', !!agent && 'with-agent')} title={planWindow(w)}>
      <div class="pw-line">
        {agent && <AgentIcon kind={agent} size={12} class="pw-agent" />}
        <span class="pw-label">{label}</span>
        <UsageBar percent={w.percent} />
        <span class={cx('pw-pct', usageWarns(w.percent) && 'warn')}>{percentText(w.percent)}</span>
      </div>
      {reset && <div class="pw-reset">{reset}</div>}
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
  if (id && list.length) {
    const several = withUsage.value.length > 1;
    return (
      <div class="usage-footer" ref={anchor}>
        <div class="uf-head">
          <MenuButton class={cx('uf-server', !several && 'single')} help={tr("Plan usage of this server's agent accounts")}
            items={() => [
              { id: '', label: tr('Follow Selected Session') },
              { type: 'separator' },
              ...withUsage.peek().map((s) => ({ id: 's:' + s, label: nameOf(s), checked: s === shown.peek() })),
            ]}
            onPick={(x) => pinUsageServer(x.startsWith('s:') ? x.slice(2) : '')}>
            {nameOf(id)}
          </MenuButton>
          <span class="uf-spacer" />
          <IconButton icon="chart.bar.xaxis" size={20} iconSize={11} help={tr('All servers')} onClick={() => (open.value = !open.value)} />
        </div>
        {footerRows(list).map((r) => <PlanWindowRow key={r.agent + r.label} label={r.label} window={r.window} agent={r.agent} />)}
        {popover}
      </div>
    );
  }
  if (!any) return null;
  return (
    <div class="usage-footer empty" ref={anchor}>
      <Button kind="ghost" class="uf-empty" onClick={() => (open.value = !open.value)}>
        <Icon name="chart.bar.xaxis" />
        <span class="uf-spacer">{tr('Plan usage')}</span>
        <Icon name="chevron.up" />
      </Button>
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
                {item.usage.windows.map((w) => <PlanWindowRow key={w.kind} label={planWindowName(w.kind)} window={w} showReset />)}
              </div>
            )) : <div class="ud-empty">{noUsageText()}</div>}
          </div>
        );
      })}
    </div>
  );
}
