// The inspector's building blocks (SessionInspector.swift "Pieces"): the
// foldable card, info rows, toggle rows, subtask and background task rows,
// action rows, the context bar. Rows take their values as signals, so a
// summary update re-renders only the rows whose value changed; a row whose
// value is undefined is not shown.

import type { ComponentChildren } from 'preact';
import type { ReadonlySignal } from '@preact/signals';
import { useState } from 'preact/hooks';
import type { SessionState } from '../../shared/wire.ts';
import { tr } from '../../shared/i18n.ts';
import { Chevron, cx, Icon, IconButton, IconTile, StatusDot, Switch } from '../ui/kit.ts';
import { writeText } from '../ui/clipboard.ts';
import { CopyButton as CopyControl } from '../ui/copy.tsx';
import { tokens } from '../ui/format.ts';
import { contextWarns } from './model.ts';
import { counted } from './renders.ts';
import { barFraction, percentText, usageWarns } from './usage-model.ts';

export type Val = ReadonlySignal<string | undefined> | string | undefined;

export const read = (v: Val): string | undefined => (typeof v === 'object' && v !== null ? v.value : v);

// Titles can be translated or change as GitHub details arrive. Store one
// preference per section, shared across sessions even when a card disappears.
type Section = 'session' | 'github' | 'process' | 'organize' | 'usage' | 'subtasks' | 'subagent' | 'prompt';

export function InspectorCard({ section, title, trailing, inlineCount, children, class: c }: {
  section: Section;
  title: string;
  trailing?: Val;
  inlineCount?: number;
  children: ComponentChildren;
  class?: string;
}) {
  const key = 'inspector.open.' + section;
  const [open, setOpen] = useState(() => {
    const saved = localStorage.getItem(key);
    return saved === null ? !['session', 'organize', 'usage', 'prompt'].includes(section) : saved === 'true';
  });
  const toggle = () => {
    setOpen(!open);
    localStorage.setItem(key, String(!open));
  };
  const t = read(trailing);
  return (
    <section class={cx('icard', c)}>
      <button type="button" class="icard-head" aria-expanded={open} onClick={toggle}>
        <span class="icard-title">{title}</span>
        {inlineCount != null && <span class="icard-count">{inlineCount}</span>}
        <Chevron expanded={open} class="icard-chev" />
        <span class="icard-spacer" />
        {t && !open && <span class="icard-trailing" title={t}>{t}</span>}
      </button>
      {open && <div class="icard-body">{children}</div>}
    </section>
  );
}

/**
 * Icon, label, value. `scrollable`: long values (paths, ids) get a line of
 * their own, selectable and scrolled to their end, as the Swift
 * SelectablePath; otherwise the value is cut at its start to fit.
 */
export function InfoRow({ icon, label, value, mono, scrollable, help, trailing, class: c }: {
  icon: Val;
  label: string;
  value: Val;
  mono?: boolean;
  scrollable?: boolean;
  help?: Val;
  trailing?: ComponentChildren;
  class?: string;
}) {
  counted('row:' + label);
  const v = read(value);
  if (v === undefined) return null;
  const h = read(help) ?? v;
  return (
    <div class={cx('irow', scrollable && 'scroll', c)}>
      <div class="irow-line">
        <Icon name={read(icon) ?? ''} class="irow-icon" />
        <span class="irow-label">{label}</span>
        {scrollable ? <span class="irow-spacer" /> : <span class={cx('irow-value', mono && 'mono')} title={h}><bdi>{v}</bdi></span>}
        {trailing && <span class="irow-trailing">{trailing}</span>}
      </div>
      {scrollable && <SelectableValue value={v} mono={mono} help={h} />}
    </div>
  );
}

/** A one-line, selectable value that scrolls sideways (without bars) and starts at its end. */
function SelectableValue({ value, mono, help }: { value: string; mono?: boolean; help: string }) {
  return (
    <div class={cx('irow-field', mono && 'mono')} title={help} ref={(el) => {
      if (el && el.dataset.v !== value) {
        el.dataset.v = value;
        el.scrollLeft = el.scrollWidth;
      }
    }}>{value}</div>
  );
}

export function CopyButton({ text, help }: { text: () => string; help: string }) {
  return <CopyControl iconHelp={help} write={() => writeText(text())} />;
}

/** A labeled switch (Pinned, Archived). */
export function ToggleRow({ icon, label, on, onChange }: { icon: string; label: string; on: boolean; onChange: (v: boolean) => void }) {
  return (
    <div class="itoggle">
      <span class="itoggle-label"><Icon name={icon} />{label}</span>
      <Switch checked={on} onChange={onChange} label={undefined} help={label} />
    </div>
  );
}

/** A child session or subagent: a status dot (or an icon), the title, a detail; selected when it is the one shown. */
export function TaskRow({ icon, state, live, title, detail, selected, onClick }: {
  icon?: string;
  state: SessionState;
  live: boolean;
  title: string;
  detail?: string;
  selected: boolean;
  onClick: () => void;
}) {
  return (
    <button type="button" class={cx('itask continuous', selected && 'sel')} onClick={onClick} title={title}>
      {icon ? <IconTile icon={icon} tint={selected ? 'var(--selection-text)' : 'external'} size={18} /> : <span class="itask-dot"><StatusDot state={state} live={live} /></span>}
      <span class="itask-title">{title}</span>
      {detail && <span class="itask-detail">{detail}</span>}
    </button>
  );
}

/** A background task: icon, what it is, how long it has run, "View output", and Stop (35% until hovered; a spinner once pressed). */
export function BackgroundTaskRow({ icon, ambient, title, help, detail, onOutput, onStop, stopping }: {
  icon: string;
  ambient: boolean;
  title: string;
  help: string;
  detail: string;
  onOutput?: () => void;
  onStop?: () => void;
  stopping: boolean;
}) {
  return (
    <div class={cx('ibg', ambient && 'ambient')}>
      <IconTile icon={icon} tint={ambient ? 'text-faint' : 'focus'} size={18} />
      <div class="ibg-text">
        <div class="ibg-title" title={help}>{title}</div>
        <div class="ibg-detail">{detail}</div>
      </div>
      {onOutput && <IconButton icon="text.alignleft" size={22} help={tr('View output')} aria-label={tr('View output')} onClick={onOutput} />}
      {onStop && (
        <IconButton icon="stop.fill" busy={stopping} size={22} class={cx('ibg-stop', stopping && 'stopping')} disabled={stopping} help={tr('Stop this task')} onClick={onStop} />
      )}
    </div>
  );
}

/** Inline action in a section. */
export function ActionRow({ icon, label, danger, disabled, onClick }: { icon: string; label: string; danger?: boolean; disabled?: boolean; onClick: () => void }) {
  return (
    <button type="button" class={cx('iaction continuous', danger && 'danger')} disabled={disabled} onClick={onClick}>
      <Icon name={icon} />
      <span>{label}</span>
    </button>
  );
}

/** A thin bar for a percentage, the warning color from 80%. */
export function UsageBar({ percent, warnAt = 80 }: { percent: number; warnAt?: number }) {
  return (
    <span class={cx('ubar', percent >= warnAt && 'warn')} role="meter" aria-valuenow={Math.round(percent)} aria-valuemin={0} aria-valuemax={100}>
      <span class="ubar-fill" style={{ width: `max(5px, ${barFraction(percent) * 100}%)` }} />
    </span>
  );
}

/** Context window use: the percent beside the label, a full-width bar and "84k / 200k" under it. */
export function ContextRow({ context }: { context: ReadonlySignal<{ percent: number; tokens: number; max: number } | undefined> }) {
  counted('row:Context');
  const c = context.value;
  if (!c) return null;
  return (
    <div class="irow icontext" title={tr('Context window used, as of the latest turn')}>
      <div class="irow-line">
        <Icon name="gauge.with.needle" class="irow-icon" />
        <span class="irow-label">{tr('Context')}</span>
        <span class="irow-spacer" />
        <span class={cx('icontext-pct', contextWarns(c.percent) && 'warn')}>{percentText(c.percent)}</span>
      </div>
      <UsageBar percent={c.percent} />
      <div class="icontext-tokens">{`${tokens(c.tokens)} / ${tokens(c.max)}`}</div>
    </div>
  );
}

export { usageWarns };
