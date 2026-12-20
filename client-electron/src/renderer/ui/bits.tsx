// Small pieces of the visual language (Views/Components.swift, Format.swift
// StatusDot, SessionDetailView NoticeBar): chip, count badge, icon tile,
// chevron, card, notice bar, spinner, status chip, status dots, unseen dot.
// Plain-class views (sidebar list, transcript) use the HTML string forms in
// ui/status.ts with the same classes.

import type { ComponentChildren, CSSProperties, HTMLAttributes } from 'preact';
import type { SessionState } from '../../shared/wire.ts';
import { tr } from '../../shared/i18n.ts';
import { Icon } from './icon.tsx';
import { cx, IconButton } from './controls.tsx';
import { serverDotClass, stateLabel, statusChipHelp, statusChipText, statusDotClass, statusDotHelp } from './status.ts';
import type { ConnStatus } from '../../shared/protocol.ts';

/** A palette token or any CSS color, for `tint` props: 'warning' → var(--warning). */
export function tint(t: string | undefined): string | undefined {
  if (!t) return undefined;
  return /^[a-z][a-zA-Z]*$/.test(t) ? `var(--${t.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase())})` : t;
}

/** A small capsule label, muted or tinted (Chip). */
export function Chip({ text, icon, tint: t, help, class: c }: { text: string; icon?: string; tint?: string; help?: string; class?: string }) {
  return (
    <span class={cx('k-chip', c)} style={t ? ({ '--k-tint': tint(t) } as CSSProperties) : undefined} title={help}>
      {icon && <Icon name={icon} />}
      <span class="k-chip-text">{text}</span>
    </span>
  );
}

/** A count in a capsule (minimum 18×16): hover-gray, or white on a tint (pending approvals: tint="warning"). */
export function CountBadge({ count, tint: t, help, class: c }: { count: number; tint?: string; help?: string; class?: string }) {
  return (
    <span class={cx('k-badge', !!t && 'k-tinted', c)} style={t ? ({ '--k-tint': tint(t) } as CSSProperties) : undefined} title={help}>
      {count}
    </span>
  );
}

/** An icon on a tinted rounded square (IconTile): radius 0.28 × size, glyph 0.55 × size. */
export function IconTile({ icon, tint: t = 'focus', size = 22, class: c }: { icon: string; tint?: string; size?: number; class?: string }) {
  return (
    <span class={cx('k-tile continuous', c)} style={{ '--k-tint': tint(t), '--k-size': size + 'px' } as CSSProperties}>
      <Icon name={icon} size={Math.round(size * 0.55)} />
    </span>
  );
}

/** A disclosure chevron that rotates to point down when expanded (0.15 s). */
export function Chevron({ expanded, color, class: c }: { expanded: boolean; color?: string; class?: string }) {
  return (
    <span class={cx('k-chevron', expanded && 'k-open', c)} style={color ? { color: tint(color) } : undefined} aria-hidden="true">
      <Icon name="chevron.right" />
    </span>
  );
}

/** A card: surface fill, 1 px border, the style's card radius, and (optionally) its shadow. */
export function Card({ children, fill, stroke, radius, shadow = true, class: c, style, ...rest }: Omit<HTMLAttributes<HTMLDivElement>, 'ref'> & {
  fill?: string;
  stroke?: string;
  /** px; default the style's card radius. */
  radius?: number;
  shadow?: boolean;
}) {
  const st = {
    ...(fill ? { '--k-card-fill': tint(fill) } : {}),
    ...(stroke ? { '--k-card-stroke': tint(stroke) } : {}),
    ...(radius !== undefined ? { '--k-card-radius': radius * 1.5 + 'px' } : {}),
    ...(typeof style === 'object' ? style : {}),
  } as CSSProperties;
  return (
    <div {...rest} class={cx('k-card continuous', shadow && 'k-shadow', c as string)} style={st}>
      {children}
    </div>
  );
}

/** The warning bar for a session notice: icon, selectable text, × to dismiss (NoticeBar). */
export function NoticeBar({ text, onDismiss, level = 'warning' }: { text: ComponentChildren; onDismiss?: () => void; level?: 'warning' | 'error' | 'info' }) {
  const t = level === 'error' ? 'danger' : level === 'info' ? 'focus' : 'warning';
  return (
    <div class="k-notice" role="status" style={{ '--k-tint': tint(t) } as CSSProperties}>
      <Icon name={level === 'info' ? 'info.circle' : 'exclamationmark.triangle.fill'} class="k-notice-icon" />
      <div class="k-notice-text">{text}</div>
      {onDismiss && <IconButton icon="xmark" size={20} help={tr('Dismiss')} onClick={onDismiss} />}
    </div>
  );
}

/** The small indeterminate progress indicator (`ProgressView().controlSize(.small)`): 16 px, or 12 with `mini`. */
export function Spinner({ mini, label, class: c }: { mini?: boolean; label?: string; class?: string }) {
  return <span class={cx('k-spinner', mini && 'k-mini', c)} role="progressbar" aria-label={label ?? tr('Loading…')} />;
}

/** The `[status]` a title leads with, as a chip: tinted while open, quiet once done; `lit` on a selected row (StatusChip). */
export function StatusChip({ status, done, lit }: { status: string; done: boolean; lit?: boolean }) {
  return (
    <span class={cx('k-status-chip continuous', done && 'k-done', lit && 'k-lit')} title={statusChipHelp(status, done)}>
      {statusChipText(status)}
    </span>
  );
}

/** A session's state dot (StatusDot): pulses while working, solid when it needs you, a hollow ring when idle. */
export function StatusDot({ state, live, background }: { state: SessionState; live: boolean; background?: boolean }) {
  return <span class={statusDotClass(state, live, !!background)} title={statusDotHelp(state, live, !!background)} />;
}

/** A dot, then the state's label ("Running", "Waiting for approval"…), or `text` (activity) instead of the label. */
export function StatePill({ state, live, background, text }: { state: SessionState; live: boolean; background?: boolean; text?: string }) {
  return (
    <span class="k-state-pill">
      <StatusDot state={state} live={live} background={background} />
      <span class="k-state-text">{text || stateLabel(state)}</span>
    </span>
  );
}

/** A server's connection dot: green online, yellow connecting, red offline (with the message as its tooltip). */
export function ServerDot({ status }: { status: ConnStatus }) {
  return <span class={serverDotClass(status)} title={status.kind === 'offline' ? status.message : undefined} />;
}

/** A done session changed since the user last looked (UnseenDot, 6 px, accent; `lit` on a selected row). */
export function UnseenDot({ lit }: { lit?: boolean }) {
  return <span class={cx('ind unseen', lit && 'lit')} title={tr('Changed since you last looked')} aria-label={tr('Changed since you last looked')} />;
}

/** A section title in settings-style panes (headline, heading color). */
export function SectionTitle({ children }: { children: ComponentChildren }) {
  return <div class="k-section-title">{children}</div>;
}
