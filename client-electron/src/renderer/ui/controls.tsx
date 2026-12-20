// Buttons, fields and selection controls (Views/Components.swift and the
// system controls the Swift views use). Styles are in styles/kit.css; every
// control reads the theme from CSS variables, so a style or size change
// needs no re-render. Tooltips are the native ones (`help`, multi-line with
// "\n"), like SwiftUI's `.help`.

import type { ButtonHTMLAttributes, ComponentChildren, CSSProperties, InputHTMLAttributes, LooseInputHTMLAttributes, Ref } from 'preact';
import { useRef, useState } from 'preact/hooks';
import { Icon } from './icon.tsx';
import { showMenu, type MenuItemSpec } from './menu.ts';

/** Joins class names, skipping falsy ones. */
export function cx(...c: (string | false | null | undefined)[]): string {
  return c.filter(Boolean).join(' ');
}

// ---- Buttons ---------------------------------------------------------------

export type ButtonKind = 'primary' | 'secondary' | 'ghost';

export type ButtonProps = Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'icon' | 'ref'> & {
  /** primary (accent fill), secondary (surface with a border; default), ghost (no chrome until hovered). */
  kind?: ButtonKind;
  /** The smaller size (caption text, 3.5 × 9 padding). */
  compact?: boolean;
  /** SF Symbol name of a leading icon. */
  icon?: string;
  /** A destructive action (danger-colored text, or a danger fill for primary). */
  destructive?: boolean;
  /** Tooltip. */
  help?: string;
  ref?: Ref<HTMLButtonElement>;
};

/**
 * The themed button (ThemedButtonStyle). In the Primary style primary and
 * secondary buttons are tactile: a 2 px darker base under the face that
 * disappears as the button moves down 1 px when pressed.
 */
export function Button({ kind = 'secondary', compact, icon, destructive, help, class: c, children, type = 'button', ...rest }: ButtonProps) {
  return (
    <button type={type} class={cx('k-btn continuous', 'k-' + kind, compact && 'k-compact', destructive && 'k-destructive', c as string)} title={help} {...rest}>
      {icon && <Icon name={icon} />}
      {children}
    </button>
  );
}

export type IconButtonProps = Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'icon' | 'size' | 'ref'> & {
  /** SF Symbol name. */
  icon: string;
  /** Hit area in px (default 26). */
  size?: number;
  /** Glyph size in px (default about half the hit area). */
  iconSize?: number;
  /** A fixed color (CSS) instead of muted-then-text on hover. */
  tint?: string;
  /** Tooltip, and the accessible name. */
  help: string;
  /** Shows as pressed (a toggle that is on). */
  active?: boolean;
  /** A small spinner in place of the glyph (`ProgressView().controlSize(.mini)` as the label), e.g. while a stop or a refresh runs. */
  busy?: boolean;
  ref?: Ref<HTMLButtonElement>;
};

/** A borderless icon button that highlights on hover (IconButtonStyle, 26 pt). */
export function IconButton({ icon, size = 26, iconSize, tint, help, active, busy, class: c, style, type = 'button', ...rest }: IconButtonProps) {
  const st = { '--k-size': size + 'px', ...(tint ? { color: tint } : {}), ...(typeof style === 'object' ? style : {}) } as CSSProperties;
  return (
    <button type={type} class={cx('k-icon-btn continuous', active && 'k-active', !!tint && 'k-tinted', c as string)} style={st} title={help} aria-label={help} aria-pressed={active} {...rest}>
      {busy ? <span class="k-spinner k-mini" role="progressbar" aria-label={help} /> : <Icon name={icon} size={iconSize ?? Math.round(Math.max(12, size * 0.54))} />}
    </button>
  );
}

/** The message box's round send / stop button (Theme.sendButton, 28 px). */
export function RoundButton({ icon, help, kind = 'accent', class: c, type = 'button', ...rest }: Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'icon'> & { icon: string; help: string; kind?: 'accent' | 'stop' }) {
  return (
    <button type={type} class={cx('k-round', 'k-round-' + kind, c as string)} title={help} aria-label={help} {...rest}>
      <Icon name={icon} />
    </button>
  );
}

// ---- Fields ----------------------------------------------------------------

export type FieldProps = Omit<LooseInputHTMLAttributes<HTMLInputElement>, 'value' | 'ref'> & {
  value: string;
  /** Called with the new text on every edit (including input-method composition). */
  onValue?: (v: string) => void;
  /** No chrome (PlainField); the parent draws it. */
  plain?: boolean;
  /** A password field (SecureField). */
  secure?: boolean;
  /** ↩ outside input-method composition. */
  onEnter?: (e: KeyboardEvent) => void;
  /** Esc. */
  onEscape?: (e: KeyboardEvent) => void;
  ref?: Ref<HTMLInputElement>;
};

/**
 * A single-line text field. Themed (FieldChrome: input fill, border, a
 * 1.5 px focus stroke) unless `plain`. The placeholder is drawn in the faint
 * text color and hidden while an input method composes, so it never shows
 * over marked text (PlainField with ComposingWatcher).
 */
export function TextField({ value, onValue, plain, secure, onEnter, onEscape, class: c, type, onKeyDown, ...rest }: FieldProps) {
  const [composing, setComposing] = useState(false);
  const attrs = {
    ...rest,
    class: cx(plain ? 'k-plain-field' : 'k-field continuous', c as string),
    type: secure ? 'password' : (type ?? 'text'),
    value,
    spellcheck: false,
    autocomplete: 'off',
    'data-composing': composing ? '' : undefined,
    onCompositionStart: () => setComposing(true),
    onCompositionEnd: () => setComposing(false),
    onInput: (e: Event) => onValue?.((e.currentTarget as HTMLInputElement).value),
    onKeyDown: (e: KeyboardEvent) => {
      if (e.key === 'Enter' && onEnter && !e.isComposing && e.keyCode !== 229) onEnter(e);
      else if (e.key === 'Escape' && onEscape && !e.isComposing) onEscape(e);
      (onKeyDown as ((e: KeyboardEvent) => void) | undefined)?.(e);
    },
  } as unknown as InputHTMLAttributes<HTMLInputElement>;
  return <input {...attrs} />;
}

/** SecureField: a TextField for tokens and passwords. */
export function SecureField(p: Omit<FieldProps, 'secure'>) {
  return <TextField {...(p as FieldProps)} secure />;
}

/** A search field: magnifying glass, clear button (×) once there is text, Esc clears. */
export function SearchField({ value, onValue, placeholder, class: c, onEscape, ...rest }: FieldProps) {
  return (
    <div class={cx('k-search continuous', c as string)}>
      <Icon name="magnifyingglass" class="k-search-glass" />
      <TextField {...rest} plain value={value} onValue={onValue} placeholder={placeholder}
        onEscape={(e) => {
          if (value) {
            e.preventDefault();
            onValue?.('');
          }
          onEscape?.(e);
        }} />
      {value && <IconButton icon="xmark.circle.fill" size={18} iconSize={13} help={placeholder ? String(placeholder) : 'Clear'} class="k-search-clear" onClick={() => onValue?.('')} />}
    </div>
  );
}

/** A field followed by buttons on one line; when that doesn't fit the buttons wrap below (FieldAndButtons). */
export function FieldAndButtons({ field, children, fieldMinWidth = 180 }: { field: ComponentChildren; children: ComponentChildren; fieldMinWidth?: number }) {
  return (
    <div class="k-field-buttons" style={{ '--k-field-min': fieldMinWidth + 'px' } as CSSProperties}>
      <div class="k-fb-field">{field}</div>
      <div class="k-fb-buttons">{children}</div>
    </div>
  );
}

/** A labeled row of a grouped form (macOS `.formStyle(.grouped)`): label on the left, control on the right. */
export function FormRow({ label, children, class: c }: { label?: ComponentChildren; children: ComponentChildren; class?: string }) {
  return (
    <div class={cx('k-form-row', c)}>
      {label !== undefined && <div class="k-form-label">{label}</div>}
      <div class="k-form-control">{children}</div>
    </div>
  );
}

/** A rounded group of FormRows, with an optional footer note below it. */
export function FormSection({ children, footer, class: c }: { children: ComponentChildren; footer?: ComponentChildren; class?: string }) {
  return (
    <div class={cx('k-form-section', c)}>
      <div class="k-form-group continuous">{children}</div>
      {footer && <div class="k-form-footer">{footer}</div>}
    </div>
  );
}

// ---- Selection -------------------------------------------------------------

export interface Choice<T extends string> {
  value: T;
  label: string;
  help?: string;
  disabled?: boolean;
}

/** A segmented control (`.pickerStyle(.segmented)`): one choice of a few; ← / → move the choice. */
export function Segmented<T extends string>({ value, options, onChange, label, class: c }: { value: T; options: Choice<T>[]; onChange: (v: T) => void; label?: string; class?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const move = (d: number) => {
    const live = options.filter((o) => !o.disabled);
    const i = live.findIndex((o) => o.value === value);
    const next = live[Math.max(0, Math.min(live.length - 1, i + d))];
    if (next && next.value !== value) {
      onChange(next.value);
      requestAnimationFrame(() => ref.current?.querySelector<HTMLElement>('[aria-checked="true"]')?.focus());
    }
  };
  return (
    <div ref={ref} class={cx('k-segmented', c)} role="radiogroup" aria-label={label}
      onKeyDown={(e) => {
        if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') (e.preventDefault(), move(-1));
        else if (e.key === 'ArrowRight' || e.key === 'ArrowDown') (e.preventDefault(), move(1));
      }}>
      {options.map((o) => (
        <button type="button" role="radio" aria-checked={o.value === value} tabIndex={o.value === value ? 0 : -1} disabled={o.disabled} title={o.help}
          class={cx('k-segment', o.value === value && 'k-on')} onClick={() => o.value !== value && onChange(o.value)}>
          {o.label}
        </button>
      ))}
    </div>
  );
}

/** A pop-up button (`.pickerStyle(.menu)`): the current choice; a click opens a native menu with a checkmark on it. */
export function Picker<T extends string>({ value, options, onChange, label, compact, class: c, disabled }: { value: T; options: Choice<T>[]; onChange: (v: T) => void; label?: string; compact?: boolean; class?: string; disabled?: boolean }) {
  const cur = options.find((o) => o.value === value);
  return (
    <button type="button" class={cx('k-btn k-secondary k-picker continuous', compact && 'k-compact', c)} aria-label={label} aria-haspopup="menu" disabled={disabled}
      onClick={async (e) => {
        const id = await showMenu(options.map((o) => ({ id: o.value, label: o.label, checked: o.value === value, enabled: !o.disabled, toolTip: o.help })), e.currentTarget);
        if (id !== null && id !== value) onChange(id as T);
      }}>
      <span class="k-picker-label">{cur?.label ?? ''}</span>
      <Icon name="chevron.up.chevron.down" class="k-picker-chevrons" />
    </button>
  );
}

/** A button that opens a native menu below itself (SwiftUI `Menu`); `onPick` gets the chosen item's id. */
export function MenuButton({ items, onPick, children, icon, kind = 'ghost', compact = true, help, class: c, disabled, iconOnly }: {
  /** The items, or a function building them when the menu opens. */
  items: MenuItemSpec[] | (() => MenuItemSpec[]);
  onPick: (id: string) => void;
  children?: ComponentChildren;
  icon?: string;
  kind?: ButtonKind;
  compact?: boolean;
  help?: string;
  class?: string;
  disabled?: boolean;
  /** Draw as an IconButton (needs `icon` and `help`). */
  iconOnly?: boolean;
}) {
  const open = async (el: HTMLElement) => {
    const id = await showMenu(typeof items === 'function' ? items() : items, el);
    if (id !== null) onPick(id);
  };
  if (iconOnly && icon) {
    return <IconButton icon={icon} help={help ?? ''} class={c} disabled={disabled} aria-haspopup="menu" onClick={(e: MouseEvent) => void open(e.currentTarget as HTMLElement)} />;
  }
  return (
    <Button kind={kind} compact={compact} icon={icon} help={help} class={cx('k-menu-btn', c)} disabled={disabled} aria-haspopup="menu" onClick={(e: MouseEvent) => void open(e.currentTarget as HTMLElement)}>
      {children}
      <Icon name="chevron.down" class="k-menu-chevron" />
    </Button>
  );
}

/** A checkbox (`.toggleStyle(.checkbox)`), with its label to the right when given. */
export function Checkbox({ checked, onChange, label, disabled, help, class: c }: { checked: boolean; onChange: (v: boolean) => void; label?: ComponentChildren; disabled?: boolean; help?: string; class?: string }) {
  return (
    <label class={cx('k-check', disabled && 'k-disabled', c)} title={help}>
      <input type="checkbox" checked={checked} disabled={disabled} aria-label={label === undefined ? help : undefined} onChange={(e) => onChange(e.currentTarget.checked)} />
      {label !== undefined && <span>{label}</span>}
    </label>
  );
}

/** A switch (`.toggleStyle(.switch)`). */
export function Switch({ checked, onChange, label, disabled, help, class: c }: { checked: boolean; onChange: (v: boolean) => void; label?: ComponentChildren; disabled?: boolean; help?: string; class?: string }) {
  return (
    <label class={cx('k-switch', disabled && 'k-disabled', c)} title={help}>
      {label !== undefined && <span>{label}</span>}
      <input type="checkbox" role="switch" checked={checked} disabled={disabled} aria-label={label === undefined ? help : undefined} onChange={(e) => onChange(e.currentTarget.checked)} />
    </label>
  );
}

/**
 * A slider on a range, in steps; ← / → step it. The base for the effort
 * slider: `ticks` draws a mark per step, `onCommit` fires when a drag ends.
 */
export function Slider({ value, min, max, step = 1, onChange, onCommit, ticks, label, disabled, class: c }: {
  value: number; min: number; max: number; step?: number;
  onChange: (v: number) => void; onCommit?: (v: number) => void;
  ticks?: boolean; label?: string; disabled?: boolean; class?: string;
}) {
  const pct = max > min ? ((value - min) / (max - min)) * 100 : 0;
  const n = ticks ? Math.round((max - min) / step) + 1 : 0;
  return (
    <div class={cx('k-slider', c)} style={{ '--k-pct': pct + '%' } as CSSProperties}>
      {n > 1 && (
        <div class="k-ticks" aria-hidden="true">
          {Array.from({ length: n }, (_, i) => <span style={{ left: (i / (n - 1)) * 100 + '%' }} />)}
        </div>
      )}
      <input type="range" min={min} max={max} step={step} value={value} disabled={disabled} aria-label={label}
        onInput={(e) => onChange(Number(e.currentTarget.value))}
        onChange={(e) => onCommit?.(Number(e.currentTarget.value))} />
    </div>
  );
}
