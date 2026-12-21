// Unsent text and attachments (Stores/ComposerDrafts.swift,
// Views/ComposerBuffer.swift). Switching sessions or quitting keeps what was
// typed: text goes to drafts.json ({key: text}, 0600) in the settings
// folder; attachments live for this run of the app only.
//
// The text stays in the text field while it is shown (ComposerBuffer); views
// watch only what they draw from it (empty or not, sendable, the slash
// command being typed), so an ordinary keystroke in a long draft re-renders
// nothing. The buffer hands its text to the drafts 500 ms after the last
// change, and the file is written 800 ms after that; both happen at once
// when the box goes away and at quit.

import { signal, type Signal } from '@preact/signals';
import { slashQuery } from './slash.ts';
import type { PendingAttachment } from './attachments.ts';
import { bridge, hasBridge } from '../ui/bridge.ts';

/** The buffer hands its text over this long after the last change. */
export const BUFFER_DELAY = 500;
/** The file is written this long after the last change it got. */
export const SAVE_DELAY = 800;
export const DRAFTS_FILE = 'drafts.json';
/** The new-session screen's key. */
export const NEW_SESSION = 'new-session';

export const draftKey = (server: string, session: string) => `${server}/${session}`;

type Timer = ReturnType<typeof setTimeout>;
export interface Timers {
  set: (f: () => void, ms: number) => Timer;
  clear: (t: Timer | undefined) => void;
}
const realTimers: Timers = { set: (f, ms) => setTimeout(f, ms), clear: (t) => clearTimeout(t) };

export interface DraftFiles {
  read(): Promise<unknown>;
  write(v: Record<string, string>): Promise<void>;
}

const bridgeFiles: DraftFiles = {
  read: () => (hasBridge() ? bridge().readFile(DRAFTS_FILE) : Promise.resolve(undefined)),
  write: (v) => (hasBridge() ? bridge().writeFile(DRAFTS_FILE, v) : Promise.resolve()),
};

export class ComposerDrafts {
  private texts: Record<string, string> = {};
  private attachments = new Map<string, PendingAttachment[]>();
  private loading: Promise<void> | null = null;
  private saveTimer: Timer | undefined;
  private dirty = false;
  /** Message boxes whose latest text may not be handed over yet. */
  private buffers = new Set<ComposerBuffer>();
  private readonly files: DraftFiles;
  private readonly timers: Timers;

  constructor(files: DraftFiles = bridgeFiles, timers: Timers = realTimers) {
    this.files = files;
    this.timers = timers;
  }

  /** Reads drafts.json once. */
  load(): Promise<void> {
    this.loading ??= this.files.read().then(
      (v) => {
        if (!v || typeof v !== 'object' || Array.isArray(v)) return;
        // Typed before the file was read wins.
        const saved: Record<string, string> = {};
        for (const [k, t] of Object.entries(v as Record<string, unknown>)) if (typeof t === 'string' && t) saved[k] = t;
        this.texts = { ...saved, ...this.texts };
      },
      () => {},
    );
    return this.loading;
  }

  text(key: string): string {
    return this.texts[key] ?? '';
  }

  setText(key: string, text: string): void {
    if ((this.texts[key] ?? '') === text) return;
    if (text) this.texts[key] = text;
    else delete this.texts[key];
    this.dirty = true;
    this.timers.clear(this.saveTimer);
    this.saveTimer = this.timers.set(() => void this.save(), SAVE_DELAY);
  }

  images(key: string): PendingAttachment[] {
    return this.attachments.get(key) ?? [];
  }

  setImages(key: string, list: PendingAttachment[]): void {
    if (list.length) this.attachments.set(key, list);
    else this.attachments.delete(key);
  }

  track(b: ComposerBuffer): void {
    this.buffers.add(b);
  }

  untrack(b: ComposerBuffer): void {
    this.buffers.delete(b);
  }

  /** Writes now: first asks every box for text typed since it last handed some over. */
  async save(): Promise<void> {
    for (const b of this.buffers) b.flush();
    this.timers.clear(this.saveTimer);
    this.saveTimer = undefined;
    if (!this.dirty) return;
    this.dirty = false;
    await this.load();
    await this.files.write({ ...this.texts });
  }

  /** The file's contents as they would be written now (tests). */
  snapshot(): Record<string, string> {
    return { ...this.texts };
  }
}

/** The app's drafts. */
export const drafts = new ComposerDrafts();

/** Saves every draft now (the app quits, the window closes). */
export function flushDrafts(): Promise<void> {
  return drafts.save();
}

/** What a text field must offer the buffer (an HTMLTextAreaElement does). */
export interface TextHost {
  value: string;
}

/** The text of one message box. */
export class ComposerBuffer {
  /** Nothing is typed, not even a space. */
  readonly isEmpty: Signal<boolean> = signal(true);
  /** Something besides whitespace is typed. */
  readonly hasVisibleText: Signal<boolean> = signal(false);
  /** The command name while the box holds just "/name". */
  readonly slashQuery: Signal<string | null> = signal(null);

  private host: TextHost | null = null;
  private decorate?: (text: string) => void;
  /** The text while no field holds it. */
  private plain = '';
  private save: ((t: string) => void) | null = null;
  private saveTimer: Timer | undefined;
  private unsaved = false;
  private readonly timers: Timers;
  private store: ComposerDrafts | null = null;

  constructor(timers: Timers = realTimers) {
    this.timers = timers;
  }

  /** The whole text: a copy, so read it only to send or save. */
  get text(): string {
    return this.host ? this.host.value : this.plain;
  }

  /** The field now holds the text. */
  attach(host: TextHost, decorate?: (text: string) => void): void {
    this.host = host;
    this.decorate = decorate;
    if (host.value !== this.plain) host.value = this.plain;
    this.plain = '';
    this.refresh();
  }

  /** The field is going away: keep its text here. */
  detach(host: TextHost): void {
    if (this.host !== host) return;
    this.plain = host.value;
    this.host = null;
    this.decorate = undefined;
  }

  /** Puts `text` in the box (sending, Edit, a slash command). Also ends an input method's composition and the undo history. */
  replace(text: string): void {
    if (this.host) this.host.value = text;
    else this.plain = text;
    this.changed();
  }

  /** Hands the text to `save` a moment after each change, and at once on flush() and at quit. */
  track(store: ComposerDrafts, save: (t: string) => void): void {
    this.save = save;
    this.store = store;
    store.track(this);
  }

  /** Stops handing text over (after a last flush). */
  untrack(): void {
    this.flush();
    this.store?.untrack(this);
    this.store = null;
    this.save = null;
  }

  flush(): void {
    this.timers.clear(this.saveTimer);
    this.saveTimer = undefined;
    if (!this.unsaved || !this.save) return;
    this.unsaved = false;
    this.save(this.text);
  }

  /** The text changed (typing, or replace). */
  changed(): void {
    this.refresh();
    if (!this.save) return;
    this.unsaved = true;
    this.timers.clear(this.saveTimer);
    this.saveTimer = this.timers.set(() => this.flush(), BUFFER_DELAY);
  }

  /** Refresh the field's decorations on both typing and programmatic replacements. */
  private refresh(): void {
    const s = this.text;
    this.decorate?.(s);
    const empty = s.length === 0;
    const visible = /\S/.test(s);
    const query = !empty && s.charCodeAt(0) === 0x2f ? slashQuery(s) : null;
    if (this.isEmpty.peek() !== empty) this.isEmpty.value = empty;
    if (this.hasVisibleText.peek() !== visible) this.hasVisibleText.value = visible;
    if (this.slashQuery.peek() !== query) this.slashQuery.value = query;
  }
}
