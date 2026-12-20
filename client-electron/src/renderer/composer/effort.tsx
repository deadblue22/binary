// Effort under the message box (Views/EffortControl.swift): the colors of
// the levels, the title, the snapping slider, the popover panel, and the
// HUDs the step shortcuts show (effort and the model ladder).

import type { CSSProperties } from 'preact';
import { useRef, useState } from 'preact/hooks';
import { tr } from '../../shared/i18n.ts';
import { theme } from '../state/appearance.ts';
import { shortcutLabel } from '../state/actions.ts';
import { cx, IconButton, Picker, Popover, showMenu } from '../ui/kit.ts';
import { ControlLabel, modelMenuItems, pickModel, type ControlsModel } from './controls.tsx';
import { effortLabel, effortSetting, modelSetting, settingText } from './format.ts';
import { ladderIndex, ladderRows, type HudState, type LadderRow, type StepHud } from './steps.ts';
import type { ModelInfo, ScopedInfo } from './format.ts';

// ---- colors --------------------------------------------------------------------

const mix = (a: string, b: string, t: number) => `color-mix(in srgb, ${a} ${Math.round((1 - t) * 1000) / 10}%, ${b})`;
const STOPS = ['var(--running)', mix('var(--running)', 'var(--external)', 0.5), 'var(--external)', mix('var(--external)', 'var(--danger)', 0.5), 'var(--warning)'];

/** The scale from 0 (low, cool) to 1 (max, warm), built from the palette's status colors so it follows the theme. */
export function effortColorAt(f: number): string {
  const x = Math.max(0, Math.min(1, f)) * (STOPS.length - 1);
  const i = Math.min(Math.floor(x), STOPS.length - 2);
  const t = x - i;
  return t === 0 ? STOPS[i] : mix(STOPS[i], STOPS[i + 1], t);
}

export function effortColor(level: string, levels: string[]): string {
  const i = levels.indexOf(level);
  if (i < 0) return 'var(--text-muted)';
  return effortColorAt(levels.length > 1 ? i / (levels.length - 1) : 1);
}

const scaled = (k: number) => Math.min(theme.value.scale, k);

// ---- title and slider ------------------------------------------------------------

/** The level in its own color; for Default, "Default" dimmed and what it came to, when known. */
export function EffortTitle({ level, levels, applied, size }: { level: string; levels: string[]; applied?: string; size: number }) {
  const shown = level || applied;
  const st = { fontSize: size * scaled(1.3) + 'px' } as CSSProperties;
  if (!shown) return <div class="effort-title" style={st}><span class="dim">{tr('Default')}</span></div>;
  return (
    <div class="effort-title" style={st}>
      {!level && <span class="dim">{tr('Default') + ' · '}</span>}
      <span style={{ color: effortColor(shown, levels) }}>{effortLabel(shown)}</span>
    </div>
  );
}

const SPARKLES: [number, number, number][] = [
  [0.05, 0.3, 2], [0.11, 0.7, 1.5], [0.17, 0.42, 2.5], [0.24, 0.25, 1.5], [0.29, 0.66, 2], [0.36, 0.38, 1.5], [0.42, 0.74, 2.5], [0.48, 0.3, 2],
  [0.55, 0.58, 1.5], [0.61, 0.28, 2.5], [0.67, 0.7, 2], [0.73, 0.4, 1.5], [0.8, 0.62, 2], [0.86, 0.3, 2.5], [0.93, 0.68, 1.5],
];

/**
 * A pill slider that snaps to the levels. At Default ("") the thumb is
 * dimmed: at what Default came to (`applied`) when known, else in the
 * middle with no fill. Interactive when `onRelease` is given: dragging
 * previews (`onDrag`), releasing sends; ← / → step it.
 */
export function EffortSlider({ levels, level, applied, height = 30, onDrag, onRelease, onStep, width }: {
  levels: string[]; level: string; applied?: string; height?: number; width?: number;
  onDrag?: (l: string) => void; onRelease?: (l: string) => void; onStep?: (d: number) => void;
}) {
  const [dragging, setDragging] = useState<number | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  const n = levels.length;
  const h = height * scaled(1.25);
  const set = dragging ?? (levels.indexOf(level) >= 0 ? levels.indexOf(level) : null);
  const index = set ?? (applied && levels.indexOf(applied) >= 0 ? levels.indexOf(applied) : null);
  const dim = set === null;
  const frac = (i: number) => (n > 1 ? i / (n - 1) : 0.5);
  /** x of stop i, as CSS: inset by half the height at both ends. */
  const x = (i: number | null) => (i === null ? '50%' : `calc(${h / 2}px + (100% - ${h}px) * ${frac(i)})`);
  const f = index === null ? 0 : n > 1 ? index / (n - 1) : 1;
  const interactive = !!onRelease;
  const nearest = (clientX: number) => {
    const r = ref.current!.getBoundingClientRect();
    let best = 0;
    for (let i = 1; i < n; i++) {
      const px = (k: number) => r.left + h / 2 + (r.width - h) * frac(k);
      if (Math.abs(px(i) - clientX) < Math.abs(px(best) - clientX)) best = i;
    }
    return best;
  };
  const move = (e: PointerEvent) => {
    if (!interactive || !n) return;
    const i = nearest(e.clientX);
    if (i !== dragging) {
      setDragging(i);
      onDrag?.(levels[i]);
    }
  };
  return (
    <div ref={ref} class={cx('effort-slider', dim && 'dim', interactive && 'live')} style={{ height: h + 'px', ...(width ? { width: width + 'px' } : {}) } as CSSProperties}
      role={interactive ? 'slider' : undefined} tabIndex={interactive ? 0 : undefined} aria-label="Effort" aria-valuetext={effortLabel(level)}
      onKeyDown={(e) => {
        if (!onStep) return;
        if (e.key === 'ArrowLeft') (e.preventDefault(), onStep(-1));
        else if (e.key === 'ArrowRight') (e.preventDefault(), onStep(1));
      }}
      onPointerDown={(e) => {
        if (!interactive) return;
        (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
        move(e);
      }}
      onPointerMove={(e) => dragging !== null && move(e)}
      onPointerUp={(e) => {
        if (!interactive) return;
        (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId);
        if (dragging !== null) onRelease?.(levels[dragging]);
        setDragging(null);
      }}
      onPointerCancel={() => setDragging(null)}>
      <div class="effort-track">
        {levels.map((_, i) => <span class="effort-stop" style={{ left: x(i) }} />)}
        {index !== null && (
          <div class="effort-fill" style={{ width: `calc(${x(index)} + ${h / 2}px)`, background: `linear-gradient(to right, ${effortColorAt(0)}, ${effortColorAt(f)})` }}>
            {SPARKLES.map(([sx, sy, d]) => <span class="sparkle" style={{ left: sx * 100 + '%', top: sy * 100 + '%', width: d + 'px', height: d + 'px' }} />)}
          </div>
        )}
      </div>
      <span class="effort-thumb" style={{ left: x(index), width: h - 6 + 'px', height: h - 6 + 'px' }} />
    </div>
  );
}

// ---- the button and its panel ------------------------------------------------------

/** The effort button in the controls bar (only when there are levels). */
export function EffortButton({ m, showText }: { m: ControlsModel; showText: boolean }) {
  const btn = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const effort = effortSetting(m.steps.effort(), m.steps.applied());
  const keys = shortcutLabel('lowerEffort', 'raiseEffort');
  return (
    <>
      <ControlLabel ref={btn} icon="gauge.with.dots.needle.50percent" text={effort.value} note={effort.note} showText={showText}
        help={keys ? tr('Effort and model ({0} to step)', keys) : tr('Effort and model')} onClick={() => setOpen(!open)} class="effort-btn" />
      <Popover anchor={btn.current} open={open} onClose={() => setOpen(false)} width={300 * scaled(1.25)} class="effort-pop">
        <EffortPanel m={m} onCustomModel={() => setOpen(false)} />
      </Popover>
    </>
  );
}

/** Why the level does what it does, by agent and state. */
export function effortFootnote(o: { level: string; agent: string; live: boolean; applied?: string }): string {
  if (o.level === 'persistent') return tr('Keep working on long-running tasks.');
  if (o.agent !== 'claude') return tr('Applies to the next turn.');
  if (o.live && o.level === 'max') return tr('Restarts the process before the next turn.');
  if (!o.level) return o.applied === undefined ? tr("Uses Claude Code's own setting.") : tr("Claude Code's own setting, as applied on the last turn.");
  const keys = shortcutLabel('lowerEffort', 'raiseEffort');
  return keys ? tr('{0} lower or raise it from anywhere.', keys) : '';
}

/** The popover: the level, the model, Back to Default and the slider. */
export function EffortPanel({ m, onCustomModel }: { m: ControlsModel; onCustomModel: () => void }) {
  const levels = m.levels;
  const level = m.steps.effort();
  const applied = m.steps.applied();
  const model = modelSetting(m.steps.model(), m.lastModel, m.info);
  return (
    <div class="effort-panel">
      <div class="effort-top">
        <div class="effort-head">
          <EffortTitle level={level} levels={levels} applied={applied} size={26} />
          <button type="button" class="effort-model" title={tr('Model')} aria-haspopup="menu" onClick={async (e) => {
            const id = await showMenu(modelMenuItems(m), e.currentTarget);
            if (id === null) return;
            if (id === '\u0000custom') onCustomModel();
            await pickModel(m, id);
          }}>
            {settingText(model)}
            <span class="chev" />
          </button>
        </div>
        <IconButton icon="arrow.counterclockwise" size={24} iconSize={12} class="effort-reset" help={tr('Back to Default')} disabled={!level} onClick={() => m.steps.setEffort('', 0)} />
      </div>
      <EffortSlider levels={levels} level={level} applied={applied}
        onDrag={(l) => m.steps.previewEffort(l)} onRelease={(l) => m.steps.setEffort(l, 0)} onStep={(d) => m.steps.stepEffort(d)} />
      <div class="effort-ends"><span>{effortLabel(levels[0])}</span><span>{effortLabel(levels[levels.length - 1])}</span></div>
      {levels.includes('persistent') && (
        <Picker value={level} label={tr('Effort')} compact options={[{ value: '', label: tr('Default') }, ...levels.map((l) => ({ value: l, label: effortLabel(l) }))]}
          onChange={(v) => m.steps.setEffort(v, 0)} />
      )}
      <div class="effort-foot">{effortFootnote({ level, agent: m.agent, live: m.live, applied })}</div>
    </div>
  );
}

// ---- HUDs ------------------------------------------------------------------------------

/** What the step shortcuts show for a moment over the box's top right corner; ignores clicks. */
export function StepHudView({ hud, levels, info, lastModel }: { hud: StepHud; levels: string[]; info: ScopedInfo; lastModel?: string }) {
  const st: HudState = hud.state.value;
  if (st.model === undefined && st.effort === undefined) return null;
  return (
    <div class={cx('step-hud', st.visible ? 'in' : 'out')} aria-hidden={!st.visible}>
      {st.model !== undefined ? <ModelHud current={st.model} info={info} lastModel={lastModel} /> : <EffortHud level={st.effort!} levels={levels} />}
    </div>
  );
}

const tierColor = (r: LadderRow) => (r.power === undefined ? 'var(--accent)' : effortColorAt((r.power - 1) / 3));

/** The ladder, most capable on top, the chosen model lit in its tier's color with power bars. */
export function ModelHud({ current, info, lastModel }: { current: string; info: ScopedInfo; lastModel?: string }) {
  const models: ModelInfo[] = info.models;
  const rows = ladderRows(models, current, settingText(modelSetting(undefined, lastModel, info)));
  const at = ladderIndex(current, rows, models);
  const k = scaled(1.25);
  return (
    <div class="model-hud continuous" style={{ width: 220 * k + 16 + 'px' }}>
      {rows.map((r, i) => {
        const on = i === at;
        const color = tierColor(r);
        return (
          <>
            {r.power === undefined && i > 0 && <div class="hud-divider" />}
            <div class={cx('hud-row', on && 'on')} style={{ '--tier': color } as CSSProperties}>
              <span class="hud-dot" />
              <span class="hud-name" style={{ fontSize: (on ? 17 : 13) * k + 'px' }}>{r.name}</span>
              {r.power !== undefined && (
                <span class="hud-bars">
                  {[0, 1, 2, 3].map((b) => <span class={cx('bar', b < r.power! && 'lit')} />)}
                </span>
              )}
            </div>
          </>
        );
      })}
    </div>
  );
}

export function EffortHud({ level, levels }: { level: string; levels: string[] }) {
  return (
    <div class="effort-hud continuous">
      <EffortTitle level={level} levels={levels} size={17} />
      <EffortSlider levels={levels} level={level} height={14} width={150 * scaled(1.25)} />
    </div>
  );
}
