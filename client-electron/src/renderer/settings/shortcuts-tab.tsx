// Settings → Shortcuts (Views/ShortcutsSettings.swift): the ⌘+arrow switch,
// every configurable shortcut by group with its keys (click one to record a
// new key, × removes it, + adds a second where allowed, ↺ restores the
// default), and "Changed: N" with Restore Defaults.
//
// The recorder takes the next key press before the menus and the key
// dispatch do (renderer/app/shortcuts.ts stands aside; the main process
// drops the menus' configurable accelerators meanwhile). Esc cancels, and so
// does leaving the window. Keys are read on the Latin layout (chordFromKey).

import { signal } from '@preact/signals';
import { useEffect } from 'preact/hooks';
import { tr } from '../../shared/i18n.ts';
import {
  ACTION_TITLES, chordFromKey, chordLabel, isCommandArrow, isModifierKey, isReserved, maxKeys, SHORTCUT_GROUPS,
  type ActionId, type Chord,
} from '../../shared/shortcuts.ts';
import { platform, saveShortcuts, shortcuts } from '../state/shortcuts.ts';
import { setRecording } from '../app/shortcuts.ts';
import { Button, Checkbox, Icon, cx } from '../ui/kit.ts';
import { registerSettingsTab } from './settings.tsx';

/** Shown under an action's row; `pending` set when the key belongs to another action (Replace takes it). */
interface Message {
  action: ActionId;
  text: string;
  pending?: { chord: Chord; index: number };
}

const slot = signal<{ action: ActionId; index: number } | null>(null);
const message = signal<Message | null>(null);
let stopRecorder: (() => void) | null = null;

const title = (id: ActionId) => tr(ACTION_TITLES[id]);
const label = (c: Chord) => chordLabel(c, platform());
const mac = () => platform() === 'darwin';

function stop(): void {
  stopRecorder?.();
  stopRecorder = null;
  slot.value = null;
  message.value = null;
}

/** Waits for the next key press: `done` gets the chord, or null for a key that can't be a shortcut. */
function startRecorder(action: ActionId, index: number, done: (c: Chord | null) => void): void {
  stop();
  slot.value = { action, index };
  setRecording(true);
  const p = platform();
  const onKey = (e: KeyboardEvent) => {
    if (isModifierKey(e) || e.isComposing || e.keyCode === 229) return;
    e.preventDefault();
    e.stopPropagation();
    end();
    if (e.key !== 'Escape') done(chordFromKey(e, p));
  };
  const end = () => {
    window.removeEventListener('keydown', onKey, true);
    window.removeEventListener('blur', end);
    if (stopRecorder === end) stopRecorder = null;
    slot.value = null;
    setRecording(false);
  };
  window.addEventListener('keydown', onKey, true);
  window.addEventListener('blur', end);
  stopRecorder = end;
}

function record(action: ActionId, index: number): void {
  message.value = null;
  startRecorder(action, index, (c) => {
    if (!c || isReserved(c)) {
      message.value = {
        action,
        text: c ? tr('{0} is reserved.', label(c)) : mac() ? tr('Use ⌘ or ⌃ with a letter, number, symbol or arrow.') : tr('Use Ctrl with a letter, number, symbol or arrow.'),
      };
      return;
    }
    const s = shortcuts.peek();
    const owner = s.owner(c);
    if (owner && owner !== action) {
      message.value = { action, text: tr('{0} is used by “{1}”.', label(c), title(owner)), pending: { chord: c, index } };
      return;
    }
    const next = s.clone();
    next.assign(c, action, index);
    saveShortcuts(next);
    if (isCommandArrow(c)) message.value = { action, text: tr('{0} no longer moves the cursor in text fields.', label(c)) };
  });
}

function change(fn: (s: ReturnType<typeof shortcuts.peek>) => void): void {
  const next = shortcuts.peek().clone();
  fn(next);
  saveShortcuts(next);
}

function KeyButton({ text, recording, onClick, help }: { text: string; recording: boolean; onClick: () => void; help?: string }) {
  return (
    <button type="button" class={cx('sc-key continuous', recording && 'recording')} onClick={onClick} aria-label={help}>
      {recording ? tr('Press keys…') : text}
    </button>
  );
}

function Small({ icon, help, onClick }: { icon: string; help: string; onClick: () => void }) {
  return (
    <button type="button" class="sc-small" title={help} aria-label={help} onClick={onClick}>
      <Icon name={icon} size={10} />
    </button>
  );
}

function Row({ action }: { action: ActionId }) {
  const s = shortcuts.value;
  const keys = s.keys(action);
  const sl = slot.value;
  const recording = sl?.action === action ? sl.index : null;
  const m = message.value?.action === action ? message.value : null;
  return (
    <div class="sc-row" data-action={action}>
      <div class="sc-line">
        <span class="sc-title">{title(action)}</span>
        {keys.length === 0 && recording === null && <span class="sc-off">{tr('Off')}</span>}
        {keys.map((k, i) => (
          <>
            <KeyButton text={label(k)} recording={recording === i} onClick={() => record(action, i)} help={tr('Change {0} for {1}', label(k), title(action))} />
            <Small icon="xmark" help={tr('Remove {0}', label(k))} onClick={() => { stop(); change((x) => x.remove(k, action)); }} />
          </>
        ))}
        {recording === keys.length ? (
          <KeyButton text="" recording onClick={stop} />
        ) : (
          keys.length < maxKeys(action) && <Small icon="plus" help={tr('Add a shortcut')} onClick={() => record(action, keys.length)} />
        )}
        {s.isChanged(action) && (
          <Small
            icon="arrow.counterclockwise"
            help={tr('Restore the default')}
            onClick={() => {
              stop();
              const next = shortcuts.peek().clone();
              const taken = next.reset(action);
              if (taken) message.value = { action, text: tr('{0} is now used by “{1}”. Change that first.', label(taken.chord), title(taken.owner)) };
              else saveShortcuts(next);
            }}
          />
        )}
      </div>
      {m && (
        <div class="sc-message">
          <span>{m.text}</span>
          {m.pending && (
            <>
              <Button compact onClick={() => { const p = m.pending!; message.value = null; change((x) => x.assign(p.chord, action, p.index)); }}>{tr('Replace')}</Button>
              <Button compact onClick={() => (message.value = null)}>{tr('Cancel')}</Button>
            </>
          )}
        </div>
      )}
    </div>
  );
}

export function ShortcutsSettings() {
  useEffect(() => stop, []);
  const s = shortcuts.value;
  const n = s.changedCount;
  return (
    <div class="sc">
      <div class="sc-scroll">
        <div class="sc-body">
          <div class="sc-card sc-arrows continuous">
            <Checkbox
              checked={s.commandArrows}
              onChange={(on) => { stop(); change((x) => (x.commandArrows = on)); }}
              label={
                <span class="sc-arrows-text">
                  <span>{mac() ? tr('Use ⌘+arrows as shortcuts') : tr('Use Ctrl+arrows as shortcuts')}</span>
                  <span class="sc-caption">
                    {mac()
                      ? tr("By default ⌘← / ⌘→ step the effort and ⌘↑ / ⌘↓ the model. When off, they move the cursor in text fields, as elsewhere on macOS. Other shortcuts don't change.")
                      : tr("By default Ctrl+← / Ctrl+→ step the effort and Ctrl+↑ / Ctrl+↓ the model. When off, they move the cursor in text fields. Other shortcuts don't change.")}
                  </span>
                </span>
              }
            />
          </div>
          {SHORTCUT_GROUPS.map((g) => (
            <section class="sc-group">
              <div class="k-section-title">{tr(g.title)}</div>
              <div class="sc-card continuous">
                {g.actions.map((a) => <Row action={a} />)}
              </div>
            </section>
          ))}
        </div>
      </div>
      <div class="sc-footer">
        <span class="sc-caption">{n === 0 ? tr('All shortcuts are at their defaults') : tr('Changed: {0}', n)}</span>
        <Button disabled={n === 0} onClick={() => { stop(); change((x) => x.resetAll()); }}>{tr('Restore Defaults')}</Button>
      </div>
    </div>
  );
}

registerSettingsTab({ id: 'shortcuts', title: () => tr('Shortcuts'), icon: 'keyboard', order: 40, render: () => <ShortcutsSettings /> });
