// Settings → Appearance (AppearanceSettings): language, style cards with
// light and dark mini windows, mode, text size with its caption and a font
// preview, the mouse wheel glide switch, and the notes on Primary's attribution and fonts.

import type { ComponentChildren, CSSProperties } from 'preact';
import { useMemo } from 'preact/hooks';
import { tr } from '../../shared/i18n.ts';
import { FONT_SIZES, MODES, STYLES, type AppLanguage, type AppearanceMode, type FontSizeLevel, type ThemeStyle } from '../../shared/appearance.ts';
import { appearance, setAppearance, theme } from '../state/appearance.ts';
import { shortcutLabel } from '../state/actions.ts';
import { PALETTES, type Palette } from '../theme/palette.ts';
import { Segmented, Switch, cx } from '../ui/controls.tsx';
import { Icon } from '../ui/icon.tsx';
import { md } from '../transcript/prep.ts';

const modeLabel = (m: AppearanceMode) => (m === 'system' ? tr('System') : m === 'light' ? tr('Light') : tr('Dark'));
const sizeLabel = (f: FontSizeLevel) => (f === 'small' ? tr('Small') : f === 'medium' ? tr('Medium') : f === 'large' ? tr('Large') : tr('Extra Large'));
/** Each language by its own name. */
const langLabel = (l: AppLanguage) => (l === 'en' ? 'English' : '\u4E2D\u6587');

function Section({ title, children }: { title: string; children: ComponentChildren }) {
  return (
    <section class="ap-section">
      <div class="k-section-title">{title}</div>
      {children}
    </section>
  );
}

export function AppearanceSettings() {
  const a = appearance.value;
  const t = theme.value;
  const keys = shortcutLabel('biggerText', 'smallerText', 'defaultTextSize');
  const pt = Math.round(t.base);
  return (
    <div class="ap-scroll">
      <div class="ap">
        <Section title={tr('Language')}>
          <Segmented label={tr('Language')} value={a.language} onChange={(language) => setAppearance({ language })}
            options={(['en', 'zh'] as AppLanguage[]).map((l) => ({ value: l, label: langLabel(l) }))} />
        </Section>
        <Section title={tr('Style')}>
          <div class="ap-styles">
            {STYLES.map((s) => <StyleCard style={s} selected={a.style === s} onPick={() => setAppearance({ style: s })} />)}
          </div>
        </Section>
        <Section title={tr('Mode')}>
          <Segmented label={tr('Mode')} value={a.mode} onChange={(mode) => setAppearance({ mode })} options={MODES.map((m) => ({ value: m, label: modeLabel(m) }))} />
        </Section>
        <Section title={tr('Text Size')}>
          <div class="ap-size">
            <Segmented label={tr('Text Size')} value={a.fontSize} onChange={(fontSize) => setAppearance({ fontSize })} options={FONT_SIZES.map((f) => ({ value: f, label: sizeLabel(f) }))} />
            <div class="ap-caption">
              {keys ? tr('Also in the View menu: {0}. Body text is {1} pt.', keys, pt) : tr('Also in the View menu. Body text is {0} pt.', pt)}
            </div>
            <FontPreview />
          </div>
        </Section>
        <div class="ap-glide">
          <Switch label={tr('Glide mouse wheel scrolling')} checked={a.wheelGlide} onChange={(wheelGlide) => setAppearance({ wheelGlide })} />
          <div class="ap-caption">{tr('Mouse wheel steps travel further and ease to a stop. Trackpads are not affected.')}</div>
        </div>
        <div class="ap-glide">
          <Switch label={tr('Show agent notification previews')} checked={a.agentPreviews} onChange={(agentPreviews) => setAppearance({ agentPreviews })} />
          <div class="ap-caption">{tr('Include the title and message written by the agent. They may appear on the lock screen.')}</div>
        </div>
        <div class="ap-notes">
          <div>{tr("The Primary style's colors and type settings follow Primary for Obsidian (Cecilia May). Only color values and style parameters are used, none of its CSS.")}</div>
          <div>{fontNote()}</div>
        </div>
      </div>
    </div>
  );
}

/** Whether a font family is installed: text drawn in it measures differently from the generic fallbacks. */
export function fontInstalled(family: string): boolean {
  const ctx = document.createElement('canvas').getContext('2d');
  if (!ctx) return false;
  const sample = 'mmmmmmmmmmlli10OQ@#';
  return ['monospace', 'serif', 'sans-serif'].some((generic) => {
    ctx.font = `32px ${generic}`;
    const base = ctx.measureText(sample).width;
    ctx.font = `32px "${family}", ${generic}`;
    return ctx.measureText(sample).width !== base;
  });
}

function fontNote(): string {
  const inter = fontInstalled('Inter') ? tr('Inter is installed') : tr("Inter isn't installed, so text uses the system font");
  const mono = fontInstalled('Cascadia Code') || fontInstalled('Cascadia Mono') ? tr('Cascadia Code is installed') : tr("Cascadia Code isn't installed, so code uses SF Mono");
  return tr('The Primary style prefers Inter and Cascadia Code: {0}; {1}.', inter, mono);
}

/** A style shown as two tiny windows, light and dark (StyleCard). */
function StyleCard({ style, selected, onPick }: { style: ThemeStyle; selected: boolean; onPick: () => void }) {
  return (
    <button type="button" class={cx('ap-card continuous', selected && 'on')} aria-pressed={selected} onClick={onPick}>
      <div class="ap-minis">
        <MiniWindow p={PALETTES[style].light} />
        <MiniWindow p={PALETTES[style].dark} />
      </div>
      <div class="ap-card-head">
        <span class="ap-card-name">{style === 'binary' ? tr('Binary (default)') : 'Primary'}</span>
        {selected && <Icon name="checkmark.circle.fill" class="ap-check" />}
      </div>
      <div class="ap-card-desc">
        {style === 'binary' ? tr('Cool slate and indigo, rounded cards and bubbles') : tr('Warm parchment and tactile keys (from the Obsidian theme)')}
      </div>
    </button>
  );
}

/** A window drawn in a palette's static colors: sidebar with rows, a bubble, text, a card and the message box. */
function MiniWindow({ p }: { p: Palette }) {
  const faint = `color-mix(in srgb, ${p.textFaint} 35%, transparent)`;
  const line = `color-mix(in srgb, ${p.text} 70%, transparent)`;
  const box = (fill: string, stroke: string, r: number, extra: CSSProperties = {}): CSSProperties => ({ background: fill, boxShadow: `inset 0 0 0 1px ${stroke}`, borderRadius: r + 'px', ...extra });
  return (
    <div class="mini" style={{ boxShadow: `inset 0 0 0 1px ${p.border}` }}>
      <div class="mini-side" style={{ background: p.sidebar }}>
        {[0, 1, 2, 3].map((i) => <div class="mini-row" style={{ background: i === 1 ? p.selection : faint }} />)}
      </div>
      <div class="mini-main" style={{ background: p.background }}>
        <div class="mini-bubble" style={box(p.userBubble, p.userBubbleBorder, 4)} />
        <div class="mini-lines">
          <div style={{ background: line }} />
          <div style={{ background: line, width: '60px' }} />
        </div>
        <div class="mini-card" style={box(p.surface, p.border, 3)} />
        <div class="mini-fill" />
        <div class="mini-input">
          <div style={box(p.input, p.border, 3, { flex: '1', height: '10px' })} />
          <div class="mini-send" style={{ background: p.accent }} />
        </div>
      </div>
      {/* The frame drawn over the content. */}
      <div class="mini-frame" style={{ boxShadow: `inset 0 0 0 1px ${p.border}` }} />
    </div>
  );
}

/** A user message and an answer in the current style and size (FontPreview). */
function FontPreview() {
  const answer = useMemo(
    () => md.render(tr('The problem is that `fetchAll()` fetches pages **one after another**. Run them concurrently:\n\n```swift\nlet pages = try await withThrowingTaskGroup(of: Page.self) { … }\n```')),
    [theme.value.lang],
  );
  return (
    <div class="ap-preview k-card continuous k-shadow" style={{ '--k-card-fill': 'var(--background)' } as CSSProperties}>
      <div class="ap-user continuous">{tr('Why does this function time out?')}</div>
      <div class="ap-md" dangerouslySetInnerHTML={{ __html: answer }} />
    </div>
  );
}
