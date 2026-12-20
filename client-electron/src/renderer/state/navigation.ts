// What the window shows: the selected session (on a server), or nothing.
// Sidebar, notifications, Task cards and shortcuts all select through here
// (the Swift client's Navigation store).

import { signal } from '@preact/signals';

export interface SessionRef {
  server: string;
  session: string;
  /** A subagent inside the session (not used yet). */
  agent?: string;
}

export const selection = signal<SessionRef | null>(null);

export function select(ref: SessionRef | null): void {
  // A selected session replaces a new session being set up.
  if (ref && draft.peek()) draft.value = null;
  const cur = selection.value;
  if (cur && ref && cur.server === ref.server && cur.session === ref.session && cur.agent === ref.agent) return;
  selection.value = ref;
}

export const sameRef = (a: SessionRef | null, b: SessionRef | null) =>
  !!a && !!b && a.server === b.server && a.session === b.session && a.agent === b.agent;

/** A new session being set up in the detail column (Navigation.draft); it becomes a session when its first message is sent. */
export interface NewSessionDraft {
  serial: number;
  /** A child session of this one. */
  parent?: SessionRef;
  /** A group's +: start in this group, from `template`'s folder. */
  group?: string;
  template?: SessionRef;
  /** A project's +: start in this folder on `template`'s server. */
  folder?: string;
}

export const draft = signal<NewSessionDraft | null>(null);

/** Opens a blank session (Navigation.newSession): the new-session screen shows the draft; nothing is selected. */
export function newSession(opts: Omit<NewSessionDraft, 'serial'> = {}): void {
  draft.value = { serial: (draft.peek()?.serial ?? 0) + 1, ...opts };
  selection.value = null;
}

/** A transcript row to scroll to (a search snippet); the transcript takes it once it shows that session. */
export interface TranscriptJump {
  ref: SessionRef;
  /** The entry: rows of one entry have it as their id or id prefix. */
  uuid: string;
  serial: number;
}

export const jump = signal<TranscriptJump | null>(null);

/** Opens a session at one of its messages. */
export function open(ref: SessionRef, uuid: string): void {
  jump.value = { ref, uuid, serial: (jump.peek()?.serial ?? 0) + 1 };
  select(ref);
}

/** A selection made on a sidebar row (a click, an arrow key): already in view, so the sidebar doesn't reveal it. */
export let pickedInSidebar: SessionRef | null = null;

export function pick(ref: SessionRef): void {
  if (!sameRef(ref, selection.peek())) pickedInSidebar = ref;
  select(ref);
}

/** Read (and cleared) by the sidebar when the selection changes. */
export function takePicked(): SessionRef | null {
  const p = pickedInSidebar;
  pickedInSidebar = null;
  return p;
}

/** Bumped to focus the sidebar's search field (⌘K). */
export const searchRequest = signal(0);
