// Effort and model steps (⌘[ / ⌘] and ⌘↑ / ⌘↓), the model ladder they walk,
// and the HUD that shows where a step landed (Views/ModelLadder.swift,
// SessionController.stepEffort / stepModel / setEffort, EffortControl.swift
// StepHUD). `SettingSteps` holds the pending level or model and sends one
// update after a pause; it takes its state from a `StepSource`, so an open
// session and the new-session screen use the same class.

import { signal, type Signal } from '@preact/signals';
import type { ModelInfo } from './format.ts';

// ---- the model ladder --------------------------------------------------------

export interface LadderRow {
  /** "" for Default. */
  value: string;
  name: string;
  /** 4 for Fable down to 1 for Haiku; undefined for Default or an unknown family. */
  power?: number;
}

export const FAMILIES = ['fable', 'opus', 'sonnet', 'haiku'];

function power(s: string): number | undefined {
  const l = s.toLowerCase();
  const i = FAMILIES.findIndex((f) => l.includes(f));
  return i < 0 ? undefined : FAMILIES.length - i;
}

/** 5.5 from claude-opus-5-5; numbers of 100 or more (a date suffix) end it. */
export function version(s: string): number[] {
  const out: number[] = [];
  for (const part of s.split(/[^0-9]+/)) {
    if (!part) continue;
    const n = Number(part);
    if (n >= 100) break;
    out.push(n);
  }
  return out;
}

/** a comes before b, as Swift's lexicographicallyPrecedes. */
function precedes(a: number[], b: number[]): boolean {
  for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return a[i] < b[i];
  return a.length < b.length;
}

const same = (a: number[], b: number[]) => a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * The models the step shortcuts walk: the newest of each family, most
 * capable first, then the current model when it is custom or older (in its
 * family's place), then Default.
 */
export function ladderRows(models: ModelInfo[], current: string, defaultName: string): LadderRow[] {
  const best = new Map<number, ModelInfo>();
  for (const m of models) {
    if (m.value === 'default') continue;
    const p = power(m.resolvedModel ?? m.value);
    if (p === undefined) continue;
    const b = best.get(p);
    if (!b) {
      best.set(p, m);
      continue;
    }
    const vm = version(m.resolvedModel ?? m.value);
    const vb = version(b.resolvedModel ?? b.value);
    // Newer wins; at the same version a bare alias beats a claude- id.
    if (precedes(vb, vm) || (same(vm, vb) && b.value.startsWith('claude-') && !m.value.startsWith('claude-'))) best.set(p, m);
  }
  const rows: LadderRow[] = [...best.keys()].sort((a, b) => b - a).map((p) => ({ value: best.get(p)!.value, name: best.get(p)!.displayName, power: p }));
  const cur = current === 'default' ? '' : current;
  const resolvedCurrent = models.find((m) => m.value === cur)?.resolvedModel;
  const isLatest = rows.some((r) => r.value === cur || (resolvedCurrent !== undefined && models.find((m) => m.value === r.value)?.resolvedModel === resolvedCurrent));
  if (cur && !isLatest) {
    // An older or custom model sits in its family's place.
    const p = power(resolvedCurrent ?? cur);
    const name = models.find((m) => m.value === cur)?.displayName ?? cur;
    const at = p !== undefined ? rows.findIndex((r) => (r.power ?? 0) < p) : -1;
    rows.splice(at < 0 ? rows.length : at, 0, { value: cur, name, power: p });
  }
  rows.push({ value: '', name: defaultName });
  return rows;
}

/** The row the current setting lands on: the exact value, else the row of the same resolved model, else Default. */
export function ladderIndex(current: string, rows: LadderRow[], models: ModelInfo[]): number {
  const cur = current === 'default' ? '' : current;
  const i = rows.findIndex((r) => r.value === cur);
  if (i >= 0) return i;
  const resolved = models.find((m) => m.value === cur)?.resolvedModel;
  if (resolved !== undefined) {
    const j = rows.findIndex((r) => models.find((m) => m.value === r.value)?.resolvedModel === resolved);
    if (j >= 0) return j;
  }
  return rows.length - 1;
}

/**
 * One effort level down or up, clamped at the ends. From Default it steps
 * from what Default came to; when that isn't known (or the model lacks the
 * level), up goes to high and down to medium (else the middle).
 */
export function nextEffort(levels: string[], effort: string, applied: string | undefined, d: number): string | undefined {
  if (!levels.length) return undefined;
  let i = levels.indexOf(effort);
  if (i < 0 && applied) i = levels.indexOf(applied);
  if (i >= 0) return levels[Math.max(0, Math.min(levels.length - 1, i + d))];
  const mid = Math.floor(levels.length / 2);
  return levels.find((l) => l === (d > 0 ? 'high' : 'medium')) ?? levels[d > 0 ? mid : Math.max(0, mid - 1)];
}

// ---- pending steps -----------------------------------------------------------

/** How long a stepped effort waits before it is sent (stepping through levels ends in one PATCH). */
export const EFFORT_DELAY = 300;
/** A stepped model is sent once the HUD has closed. */
export const MODEL_DELAY = 1350;

export interface StepSource {
  /** The saved effort ("" is Default). */
  effort(): string;
  /** What Default came to on the last turn. */
  appliedEffort(): string | undefined;
  /** The saved model ("" or "default" is Default). */
  model(): string;
  /** The levels the current model offers. */
  levels(): string[];
  models(): ModelInfo[];
  /** Default's name in the ladder ("Default · Opus"). */
  defaultModelName(): string;
  /** Saves a change (an open session: PATCH; the new-session screen: its own state). */
  apply(u: { effort?: string; model?: string }): Promise<void> | void;
}

type Timer = ReturnType<typeof setTimeout>;
/** Real timers, called as plain functions (a browser's setTimeout must not get another `this`). */
const realTimers = { set: ((f: () => void, ms: number) => setTimeout(f, ms)) as typeof setTimeout, clear: ((t: Timer | undefined) => clearTimeout(t)) as typeof clearTimeout };

export class SettingSteps {
  /** A level picked but not sent yet (slider drag, ⌘[ / ⌘]); "" is Default. */
  readonly effortDraft: Signal<string | undefined> = signal(undefined);
  /** A model stepped to but not sent yet; "" is Default. */
  readonly modelDraft: Signal<string | undefined> = signal(undefined);
  private effortTimer: Timer | undefined;
  private effortSerial = 0;
  private modelTimer: Timer | undefined;
  private modelSerial = 0;
  private readonly src: StepSource;
  private readonly timers: { set: typeof setTimeout; clear: typeof clearTimeout };

  constructor(src: StepSource, timers = realTimers) {
    this.src = src;
    this.timers = timers;
  }

  /** The level to show: the draft while one is pending. Reads signals. */
  effort(): string {
    return this.effortDraft.value ?? this.src.effort();
  }

  /** What Default came to, while the level shown is Default. */
  applied(): string | undefined {
    return this.effort() ? undefined : this.src.appliedEffort();
  }

  /** The model to show: the draft while one is pending. */
  model(): string {
    return this.modelDraft.value ?? this.src.model();
  }

  /** Shows `level` without sending it (while the slider is dragged). */
  previewEffort(level: string): void {
    this.timers.clear(this.effortTimer);
    this.effortTimer = undefined;
    this.effortSerial++;
    this.effortDraft.value = level;
  }

  /** Sends `level` after `delay` ms (0: now), unless it is already the saved one. */
  setEffort(level: string, delay = EFFORT_DELAY): void {
    this.previewEffort(level);
    const serial = this.effortSerial;
    const go = async () => {
      this.effortTimer = undefined;
      if (level !== (this.src.effort() ?? '')) await this.src.apply({ effort: level });
      // A later change owns the draft now.
      if (serial === this.effortSerial && this.effortDraft.peek() === level) this.effortDraft.value = undefined;
    };
    if (delay > 0) this.effortTimer = this.timers.set(() => void go(), delay);
    else void go();
  }

  /** One level down or up; returns the level now shown, or undefined when there are no levels. */
  stepEffort(d: number): string | undefined {
    const cur = this.effortDraft.peek() ?? this.src.effort();
    const next = nextEffort(this.src.levels(), cur, cur ? undefined : this.src.appliedEffort(), d);
    if (next === undefined) return undefined;
    if (next !== cur) this.setEffort(next);
    return next;
  }

  /** The ladder for the model shown now. */
  ladder(current = this.modelDraft.peek() ?? this.src.model()): { rows: LadderRow[]; index: number } {
    const models = this.src.models();
    const rows = ladderRows(models, current, this.src.defaultModelName());
    return { rows, index: ladderIndex(current, rows, models) };
  }

  /** One model up (more capable, d = -1) or down the ladder, clamped; one update once the presses stop. */
  stepModel(d: number, delay = MODEL_DELAY): string | undefined {
    const { rows, index } = this.ladder();
    if (!rows.length) return undefined;
    const next = rows[Math.max(0, Math.min(rows.length - 1, index + d))].value;
    this.modelDraft.value = next;
    this.timers.clear(this.modelTimer);
    const serial = ++this.modelSerial;
    this.modelTimer = this.timers.set(async () => {
      this.modelTimer = undefined;
      const now = this.src.model();
      if (next !== (now === 'default' ? '' : now)) await this.src.apply({ model: next });
      if (serial === this.modelSerial && this.modelDraft.peek() === next) this.modelDraft.value = undefined;
    }, delay);
    return next;
  }
}

// ---- the HUD -----------------------------------------------------------------

/** The HUD stays this long after the last press. */
export const HUD_HOLD = 1300;

export interface HudState {
  effort?: string;
  model?: string;
  /** Shown (fading in, 0.12 s) or fading out (0.25 s) with the last content. */
  visible: boolean;
}

/** What the step shortcuts last moved to, shown for a moment above the message box. */
export class StepHud {
  readonly state: Signal<HudState> = signal({ visible: false });
  private serial = 0;
  private readonly timers: { set: typeof setTimeout; clear: typeof clearTimeout };
  private timer: Timer | undefined;

  constructor(timers = realTimers) {
    this.timers = timers;
  }

  /** The model HUD wins when both would show. */
  show(o: { effort?: string; model?: string }): void {
    const shown = ++this.serial;
    this.state.value = { effort: o.model === undefined ? o.effort : undefined, model: o.model, visible: true };
    this.timers.clear(this.timer);
    this.timer = this.timers.set(() => {
      if (shown !== this.serial) return;
      this.state.value = { ...this.state.peek(), visible: false };
    }, HUD_HOLD);
  }
}
