// Permission mode, model and effort under the message box
// (ComposerView.swift SessionControls, ModelMenuItems, ControlLabel). The bar
// drops detail as the window narrows, as ViewThatFits does: full (agent
// name, status text, cost), compact, then icons only. It reads a
// ControlsModel, so an open session and the new-session screen share it.

import type { ComponentChildren, Ref } from 'preact';
import { useLayoutEffect, useRef } from 'preact/hooks';
import { tr } from '../../shared/i18n.ts';
import type { AgentId, Summary } from '../../shared/wire.ts';
import { AgentIcon, cx, Icon, showMenu, StatusDot, prompt, type MenuItemSpec } from '../ui/kit.ts';
import { busyTasks, shownState } from '../ui/status.ts';
import { agentName, contextText, cost, modelSetting, modeLabel, modesFor, processLabel, supportsFast, unrestricted, type ScopedInfo } from './format.ts';
import type { SettingSteps } from './steps.ts';
import { EffortButton } from './effort.tsx';

export interface ControlsModel {
  agent: AgentId;
  info: ScopedInfo;
  /** An open session's summary: the status button, cost and context. The new-session screen has none. */
  summary?: Summary;
  mode: string;
  setMode(mode: string): void;
  lastModel?: string;
  setModel(model: string): void;
  fastMode: boolean;
  setFastMode(enabled: boolean): void;
  /** Effort and model, with what is pending (steps.effort(), steps.model()). */
  steps: SettingSteps;
  /** The effort levels the model offers; none: no effort button. */
  levels: string[];
  /** A process runs (the effort footnote). */
  live: boolean;
  /** The status button: show what the process is running (the inspector). */
  onStatus?: () => void;
}

/** A compact menu label: icon, text, small chevron, hover highlight. */
export function ControlLabel({ icon, text, note, showText = true, tint, help, onClick, class: c, ref, disabled }: {
  icon: string; text: string; note?: string; showText?: boolean; tint?: string; help?: string; onClick: (e: MouseEvent) => void; class?: string; ref?: Ref<HTMLButtonElement>; disabled?: boolean;
}) {
  // The value too: the icons-only bar hides it.
  const tip = [help, showText ? (note ? `${note} · ${text}` : text) : ''].filter(Boolean).join('\n');
  return (
    <button ref={ref} type="button" class={cx('ctl-label continuous', c)} style={tint ? { color: tint } : undefined} title={tip} aria-haspopup="menu" disabled={disabled} onClick={onClick}>
      <Icon name={icon} class="ctl-icon" />
      <span class="ctl-text">
        {note && <span class="ctl-note">{note + ' ·'}</span>}
        <span class="ctl-value">{text}</span>
      </span>
      <span class="chev" />
    </button>
  );
}

const CUSTOM = '\u0000custom';

/** The model picker's items, shared by the bar and the effort panel. */
export function modelMenuItems(m: ControlsModel): MenuItemSpec[] {
  const current = m.steps.model();
  const cur = current === 'default' ? '' : current;
  const models = m.info.models.filter((x) => x.value !== 'default');
  const items: MenuItemSpec[] = [{ id: '', label: modelSettingText(m), checked: cur === '' }];
  for (const x of models) items.push({ id: x.value, label: x.displayName, checked: cur === x.value });
  if (cur && !models.some((x) => x.value === cur)) items.push({ id: cur, label: cur, checked: true });
  if (m.agent !== 'agy') items.push({ type: 'separator' }, { id: CUSTOM, label: tr('Custom…') });
  return items;
}

const modelSettingText = (m: ControlsModel) => {
  const s = modelSetting(undefined, m.lastModel, m.info);
  return s.note ? `${s.note} · ${s.value}` : s.value;
};

/** Acts on a model menu choice: a model, or Custom… (a text alert). */
export async function pickModel(m: ControlsModel, id: string): Promise<void> {
  if (id !== CUSTOM) {
    m.setModel(id);
    return;
  }
  const v = await prompt({
    title: tr('Custom Model'),
    placeholder: m.agent === 'claude' ? tr('Model ID or alias, e.g. claude-opus-5-5') : tr('Model ID'),
    value: m.summary?.model ?? '',
    confirm: tr('Use'),
  });
  if (v !== null) m.setModel(v.trim());
}

type Density = 'full' | 'compact' | 'icons';

/**
 * `leading`: controls before the settings (the new-session screen's server,
 * project, branch and group menus); they take the agent mark's place, and
 * the settings move to the right.
 */
export function ControlsBar({ m, leading }: { m: ControlsModel; leading?: ComponentChildren }) {
  const wrap = useRef<HTMLDivElement>(null);
  const bar = useRef<HTMLDivElement>(null);
  const s = m.summary;

  // ViewThatFits: the most detailed density that fits the width, after every render (the labels change) and on resize.
  const fit = () => {
    const w = wrap.current;
    const b = bar.current;
    if (!w || !b) return;
    for (const d of ['full', 'compact', 'icons'] as Density[]) {
      b.dataset.density = d;
      if (b.scrollWidth <= w.clientWidth + 0.5 || d === 'icons') break;
    }
  };
  useLayoutEffect(fit);
  useLayoutEffect(() => {
    // One observer for the bar's life, not one per render.
    const ro = new ResizeObserver(() => fit());
    ro.observe(wrap.current!);
    return () => ro.disconnect();
  }, []);

  const mode = m.mode;
  const risky = unrestricted(mode);
  const model = modelSetting(m.steps.model(), m.lastModel, m.info);
  const showStatus = !!s && (shownState(s) !== 'idle' || s.live || busyTasks(s).length > 0);
  const c = cost(s?.costUsd);
  const ctx = s?.context;

  const modeMenu = async (e: MouseEvent) => {
    const modes = modesFor(m.info);
    const id = await showMenu(modes.map((x) => ({ id: x, label: modeLabel(x, m.agent), checked: x === mode })), e.currentTarget as HTMLElement);
    if (id !== null && id !== mode) m.setMode(id);
  };
  const modelMenu = async (e: MouseEvent) => {
    const id = await showMenu(modelMenuItems(m), e.currentTarget as HTMLElement);
    if (id !== null) await pickModel(m, id);
  };

  return (
    <div class="controls-wrap" ref={wrap}>
      <div class="controls" ref={bar} data-density="full">
        {leading ?? (
          <>
            <AgentIcon kind={m.agent} size={15} class="ctl-agent" />
            <span class="ctl-agent-name full-only">{agentName(m.agent)}</span>
            <Icon name="lock" class="ctl-lock full-only" />
          </>
        )}
        {leading && <span class="ctl-spacer" />}
        <ControlLabel icon={risky ? 'exclamationmark.shield' : 'lock.shield'} text={modeLabel(mode, m.agent)} tint={risky ? 'var(--warning)' : undefined}
          help={leading ? tr('Permission mode') : tr('Permission mode. Requests that need approval appear above the message box.')} onClick={modeMenu} class="ctl-mode" />
        {!leading && <span class="ctl-spacer" />}
        {showStatus && s && <StatusButton s={s} onClick={m.onStatus} />}
        {c && <span class="ctl-cost full-only" title={tr('Session cost so far (list price)')}>{c}</span>}
        {ctx && (
          <span class="ctl-context not-icons" title={tr('Context window: {0}', contextText(ctx))}>
            <span class="ctl-dim">{tr('Context')}</span>
            <span class="usage-bar"><span style={{ width: `max(4px, ${Math.min(Math.max(ctx.percent, 0), 100)}%)`, background: ctx.percent >= 80 ? 'var(--warning)' : 'var(--focus)' }} /></span>
            <span class={cx('ctl-pct', ctx.percent >= 80 && 'warn')}>{Math.round(ctx.percent)}%</span>
          </span>
        )}
        <ControlLabel icon="cpu" text={model.value} note={model.note} help={tr('Model. Switches right away while the process runs.')} onClick={modelMenu} class="ctl-model" />
        {supportsFast(m.info, m.steps.model()) && (
          <button type="button" class="ctl-label ctl-fast" aria-pressed={m.fastMode} aria-label={tr('Fast mode')}
            disabled={m.steps.modelDraft.value !== undefined} title={tr('Fast mode for this session. May use more quota or cost more.')}
            onClick={() => m.setFastMode(!m.fastMode)}>
            <svg width="13" height="13" viewBox="0 0 16 16" aria-hidden="true">
              <path d="M9.5 1 3 9h4l-.5 6L13 7H9z" fill={m.fastMode ? 'currentColor' : 'none'} stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" />
            </svg>
            <span class="not-icons">Fast</span>
          </button>
        )}
        {m.levels.length > 0 && <EffortButton m={m} showText />}
      </div>
    </div>
  );
}

function StatusButton({ s, onClick }: { s: Summary; onClick?: () => void }) {
  const st = shownState(s);
  const idle = st === 'idle';
  const bg = busyTasks(s).length;
  const label = processLabel(s);
  const color = !idle ? `var(--${st === 'starting' || st === 'running' ? 'running' : st === 'waiting' ? 'warning' : st === 'error' ? 'danger' : 'external'})` : bg > 0 ? 'var(--text-muted)' : 'var(--text-faint)';
  return (
    <button type="button" class="ctl-status" style={{ color }} title={label + ' · ' + tr('Show what the process is running')} onClick={onClick}>
      <StatusDot state={st} live={s.live} background={bg > 0} />
      <span class="full-only">{label}</span>
    </button>
  );
}
