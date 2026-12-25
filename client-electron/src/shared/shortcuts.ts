// The configurable keyboard shortcuts (Stores/Shortcuts.swift): chords, the
// actions they run, their defaults, the reserved chords, and the store rules
// (only changes are saved, a chord taken from its owner, reset refused while
// another action holds a default, the ⌘+arrow switch). Pure: the main process
// (menus, shortcuts.json) and every renderer (key dispatch, labels, the
// Settings tab) use the same code.
//
// A chord is saved as text, modifiers in the order ctrl opt shift cmd and
// then the key: "opt cmd up", "cmd [", "cmd +". On Windows and Linux "cmd"
// is the Ctrl key and "ctrl" the Windows / Super key, so shortcuts.json
// means the same keys on every platform and the defaults read naturally
// (⌘N there is Ctrl+N).

/** The configurable shortcuts' actions, as shortcuts.json names them (ShortcutAction.allCases order). */
export const ACTION_IDS = [
  'newSession', 'find', 'searchSessions', 'previousSession', 'nextSession', 'togglePin', 'interrupt',
  'lowerEffort', 'raiseEffort', 'previousModel', 'nextModel',
  'toggleSidebar', 'sessionInfo', 'biggerText', 'smallerText', 'defaultTextSize', 'performanceHUD',
  'previousMatch', 'nextMatch', 'refreshSubagent',
] as const;

export type ActionId = (typeof ACTION_IDS)[number];

export const CTRL = 1;
export const OPT = 2;
export const SHIFT = 4;
export const CMD = 8;

/** A key with its modifiers. `key` is one lowercase character, or "left", "right", "up", "down". */
export interface Chord {
  key: string;
  mods: number;
}

const NAMES: [string, number][] = [['ctrl', CTRL], ['opt', OPT], ['shift', SHIFT], ['cmd', CMD]];
const MAC_SYMBOLS: [number, string][] = [[CTRL, '⌃'], [OPT, '⌥'], [SHIFT, '⇧'], [CMD, '⌘']];
export const ARROWS: Record<string, string> = { left: '←', right: '→', up: '↑', down: '↓' };

export const chord = (key: string, mods = CMD): Chord => ({ key, mods });

export function chordText(c: Chord): string {
  return [...NAMES.filter(([, f]) => c.mods & f).map(([n]) => n), c.key].join(' ');
}

/** "opt cmd up" -> chord; null for text that isn't one. */
export function parseChord(text: unknown): Chord | null {
  if (typeof text !== 'string') return null;
  const parts = text.split(' ').filter((p) => p !== '');
  // "cmd  " (a space key) never parses, as in Swift (split drops empty parts).
  const key = parts.pop();
  if (!key || !([...key].length === 1 || ARROWS[key])) return null;
  let mods = 0;
  for (const p of parts) {
    const m = NAMES.find(([n]) => n === p);
    if (!m) return null;
    mods |= m[1];
  }
  return { key, mods };
}

export const sameChord = (a: Chord, b: Chord) => a.key === b.key && a.mods === b.mods;

/** ⌘ and an arrow alone: what macOS uses to move the cursor in text. */
export const isCommandArrow = (c: Chord) => !!ARROWS[c.key] && c.mods === CMD;

const isMac = (platform: string) => platform === 'darwin';

/** As menus and tooltips show it: "⌥⌘↑" on macOS, "Ctrl+Alt+↑" elsewhere. */
export function chordLabel(c: Chord, platform: string): string {
  const key = ARROWS[c.key] ?? c.key.toUpperCase();
  if (isMac(platform)) return MAC_SYMBOLS.filter(([f]) => c.mods & f).map(([, s]) => s).join('') + key;
  const parts: string[] = [];
  if (c.mods & CTRL) parts.push(platform === 'win32' ? 'Win' : 'Super');
  if (c.mods & CMD) parts.push('Ctrl');
  if (c.mods & OPT) parts.push('Alt');
  if (c.mods & SHIFT) parts.push('Shift');
  parts.push(key);
  return parts.join('+');
}

const ACCEL_KEYS: Record<string, string> = { left: 'Left', right: 'Right', up: 'Up', down: 'Down', '+': 'Plus' };

/** An Electron accelerator: "Command+Alt+Up" on macOS, "Control+Alt+Up" elsewhere. */
export function chordAccelerator(c: Chord, platform: string): string {
  const mac = isMac(platform);
  const parts: string[] = [];
  if (c.mods & CTRL) parts.push(mac ? 'Control' : 'Super');
  if (c.mods & CMD) parts.push(mac ? 'Command' : 'Control');
  if (c.mods & OPT) parts.push('Alt');
  if (c.mods & SHIFT) parts.push('Shift');
  parts.push(ACCEL_KEYS[c.key] ?? c.key.toUpperCase());
  return parts.join('+');
}

/** Taken by the standard menus or by fixed shortcuts (the project picker's ⌘S, ⌘E and ⌥⌘0…9). */
export const RESERVED: ReadonlySet<string> = new Set([
  ...[...'qwhm,cvxza`se'].map((k) => chordText(chord(k))),
  ...[...'0123456789hw'].map((k) => chordText(chord(k, CMD | OPT))),
  chordText(chord('z', CMD | SHIFT)),
  chordText(chord('f', CMD | CTRL)),
]);

export const isReserved = (c: Chord) => RESERVED.has(chordText(c));

export const DEFAULTS: Record<ActionId, Chord[]> = {
  newSession: [chord('n')],
  find: [chord('f')],
  searchSessions: [chord('k')],
  previousSession: [chord('up', CMD | OPT)],
  nextSession: [chord('down', CMD | OPT)],
  togglePin: [chord('p')],
  interrupt: [chord('.')],
  lowerEffort: [chord('['), chord('left')],
  raiseEffort: [chord(']'), chord('right')],
  previousModel: [chord('up')],
  nextModel: [chord('down')],
  toggleSidebar: [chord('b')],
  sessionInfo: [chord('i', CMD | OPT)],
  biggerText: [chord('+')],
  smallerText: [chord('-')],
  defaultTextSize: [chord('0')],
  performanceHUD: [chord('p', CMD | OPT)],
  previousMatch: [chord('g', CMD | SHIFT)],
  nextMatch: [chord('g')],
  refreshSubagent: [chord('r')],
};

/** A second key needs a second menu item, so only effort and model, which have room for one in the Session menu, can have two. */
export function maxKeys(id: ActionId): number {
  return id === 'lowerEffort' || id === 'raiseEffort' || id === 'previousModel' || id === 'nextModel' ? 2 : 1;
}

/** Each action's name, in English: pass it through tr(). */
export const ACTION_TITLES: Record<ActionId, string> = {
  newSession: 'New Session',
  find: 'Find in Conversation…',
  searchSessions: 'Search Sessions',
  previousSession: 'Previous Session',
  nextSession: 'Next Session',
  togglePin: 'Pin or Unpin Session',
  interrupt: 'Interrupt',
  lowerEffort: 'Lower Effort',
  raiseEffort: 'Raise Effort',
  previousModel: 'Previous Model',
  nextModel: 'Next Model',
  toggleSidebar: 'Toggle Sidebar',
  sessionInfo: 'Session Info',
  biggerText: 'Bigger Text',
  smallerText: 'Smaller Text',
  defaultTextSize: 'Default Text Size',
  performanceHUD: 'Show Performance',
  previousMatch: 'Previous Match',
  nextMatch: 'Next Match',
  refreshSubagent: 'Refresh Subagent',
};

/** The Settings tab's groups, in English (tr() the titles). */
export const SHORTCUT_GROUPS: { title: string; actions: ActionId[] }[] = [
  { title: 'Session', actions: ['newSession', 'find', 'searchSessions', 'previousSession', 'nextSession', 'togglePin', 'interrupt'] },
  { title: 'Effort and Model', actions: ['lowerEffort', 'raiseEffort', 'previousModel', 'nextModel'] },
  { title: 'View', actions: ['toggleSidebar', 'sessionInfo', 'biggerText', 'smallerText', 'defaultTextSize', 'performanceHUD'] },
  { title: 'Conversation', actions: ['previousMatch', 'nextMatch', 'refreshSubagent'] },
];

export const isActionId = (s: string): s is ActionId => (ACTION_IDS as readonly string[]).includes(s);

/** What shortcuts.json holds: only the changed actions; `[]` means Off. */
export type ShortcutOverrides = Partial<Record<ActionId, string[]>>;

const sameKeys = (a: Chord[], b: Chord[]) => a.length === b.length && a.every((c, i) => sameChord(c, b[i]));

/**
 * The shortcuts in use: the defaults plus the saved changes (ShortcutStore).
 * Mutating methods change this instance; `toJSON()` is what to save.
 */
export class ShortcutSet {
  private overrides = new Map<ActionId, Chord[]>();

  /** From shortcuts.json's content: unknown actions and chords are dropped, extra keys cut. */
  constructor(saved?: unknown) {
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return;
    for (const [name, keys] of Object.entries(saved as Record<string, unknown>)) {
      if (!isActionId(name) || !Array.isArray(keys)) continue;
      const parsed = keys.map(parseChord).filter((c): c is Chord => !!c);
      this.overrides.set(name, parsed.slice(0, maxKeys(name)));
    }
    // A saved binding from before ⌘P became the pin default takes precedence.
    if (!this.overrides.has('togglePin') && [...this.overrides.values()].some(keys =>
      keys.some(k => sameChord(k, DEFAULTS.togglePin[0])))) this.overrides.set('togglePin', []);
  }

  clone(): ShortcutSet {
    return new ShortcutSet(this.toJSON());
  }

  keys(id: ActionId): Chord[] {
    return this.overrides.get(id) ?? DEFAULTS[id];
  }

  isChanged(id: ActionId): boolean {
    return this.overrides.has(id);
  }

  /** How many actions differ from their defaults ("Changed: N"). */
  get changedCount(): number {
    return this.overrides.size;
  }

  owner(c: Chord): ActionId | undefined {
    return ACTION_IDS.find((id) => this.keys(id).some((k) => sameChord(k, c)));
  }

  /** Puts `c` in the action's slot `index` (or a new one), taking it from any action that has it. */
  assign(c: Chord, id: ActionId, index: number): void {
    for (const other of ACTION_IDS) {
      if (other !== id && this.keys(other).some((k) => sameChord(k, c))) this.set(other, this.keys(other).filter((k) => !sameChord(k, c)));
    }
    const k = [...this.keys(id)];
    const old = k.findIndex((x) => sameChord(x, c));
    if (old >= 0 && old !== index) k.splice(old, 1);
    if (index >= 0 && index < k.length) k[index] = c;
    else if (!k.some((x) => sameChord(x, c))) k.push(c);
    this.set(id, k.slice(0, maxKeys(id)));
  }

  remove(c: Chord, id: ActionId): void {
    this.set(id, this.keys(id).filter((k) => !sameChord(k, c)));
  }

  /** Back to the action's defaults, unless another action now has one of them: that one is returned and nothing changes. */
  reset(id: ActionId): { chord: Chord; owner: ActionId } | null {
    for (const c of DEFAULTS[id]) {
      const o = this.owner(c);
      if (o && o !== id) return { chord: c, owner: o };
    }
    this.overrides.delete(id);
    return null;
  }

  resetAll(): void {
    this.overrides.clear();
  }

  /** Whether any ⌘+arrow is a shortcut. */
  get commandArrows(): boolean {
    return ACTION_IDS.some((id) => this.keys(id).some(isCommandArrow));
  }

  /** Off leaves all four to text fields; on puts the default ones back where there's room. */
  set commandArrows(on: boolean) {
    for (const id of ACTION_IDS) {
      if (on) {
        const missing = DEFAULTS[id].filter((c) => isCommandArrow(c) && !this.owner(c));
        this.set(id, [...this.keys(id), ...missing].slice(0, maxKeys(id)));
      } else {
        this.set(id, this.keys(id).filter((c) => !isCommandArrow(c)));
      }
    }
  }

  /** shortcuts.json: only the changes, sorted by action name. */
  toJSON(): ShortcutOverrides {
    const out: ShortcutOverrides = {};
    for (const id of [...this.overrides.keys()].sort()) out[id] = this.overrides.get(id)!.map(chordText);
    return out;
  }

  /** chord text -> action, for key dispatch (one lookup per key press). */
  index(): Map<string, ActionId> {
    const m = new Map<string, ActionId>();
    for (const id of ACTION_IDS) for (const c of this.keys(id)) if (!m.has(chordText(c))) m.set(chordText(c), id);
    return m;
  }

  private set(id: ActionId, keys: Chord[]): void {
    if (sameKeys(keys, DEFAULTS[id])) this.overrides.delete(id);
    else this.overrides.set(id, keys);
  }
}

// ---- Reading a key press -------------------------------------------------------

/** The parts of a KeyboardEvent the chord reader needs. */
export interface KeyLike {
  key: string;
  code: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}

/** US positions, for keys whose character isn't Latin (another script, ⌥ or ⇧ applied). */
const CODE_KEYS: Record<string, string> = {
  Minus: '-', Equal: '=', BracketLeft: '[', BracketRight: ']', Backslash: '\\', Semicolon: ';', Quote: "'",
  Comma: ',', Period: '.', Slash: '/', Backquote: '`', IntlBackslash: '`', NumpadAdd: '+', NumpadSubtract: '-',
  NumpadDecimal: '.', NumpadDivide: '/', NumpadMultiply: '*', NumpadEqual: '=',
};
for (let i = 0; i < 26; i++) CODE_KEYS['Key' + String.fromCharCode(65 + i)] = String.fromCharCode(97 + i);
for (let i = 0; i < 10; i++) {
  CODE_KEYS['Digit' + i] = String(i);
  CODE_KEYS['Numpad' + i] = String(i);
}

const ARROW_KEYS: Record<string, string> = { ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'up', ArrowDown: 'down' };
const MODIFIER_KEYS = new Set(['Meta', 'Control', 'Alt', 'Shift', 'CapsLock', 'Fn', 'FnLock', 'OS', 'Hyper', 'Super', 'AltGraph']);

/** A key that only changes modifiers: the recorder keeps waiting. */
export const isModifierKey = (e: KeyLike) => MODIFIER_KEYS.has(e.key);

const printable = (k: string) => {
  if ([...k].length !== 1) return false;
  const c = k.codePointAt(0)!;
  return c > 0x20 && c !== 0x7f && !(c >= 0xe000 && c <= 0xf8ff);
};

/**
 * A shortcut requires ⌘ or ⌃ except for plain P. Keys are read on the
 * Latin layout: the typed character when it is plain ASCII, else the key's
 * US position (another script, or ⌥ / ⇧ changing the character). ⌘= is
 * stored as "+", which is how ⌘+ is pressed.
 */
export function chordFromKey(e: KeyLike, platform: string): Chord | null {
  const mac = isMac(platform);
  const cmd = mac ? e.metaKey : e.ctrlKey;
  const ctrl = mac ? e.ctrlKey : e.metaKey;
  if (!cmd && !ctrl) return !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'p' ? chord('p', 0) : null;
  let mods = (ctrl ? CTRL : 0) | (e.altKey ? OPT : 0) | (e.shiftKey ? SHIFT : 0) | (cmd ? CMD : 0);
  const arrow = ARROW_KEYS[e.key] ?? ARROW_KEYS[e.code];
  if (arrow) return { key: arrow, mods };
  let key: string | undefined;
  const k = e.key;
  const ascii = k.length === 1 && k > ' ' && k <= '~';
  if (ascii && !e.altKey && (!e.shiftKey || /^[a-z]$/i.test(k))) key = k.toLowerCase();
  else if (CODE_KEYS[e.code]) key = CODE_KEYS[e.code];
  else if (printable(k)) key = k.toLowerCase();
  if (!key) return null;
  if ((key === '=' || key === '+') && (mods & ~SHIFT) === CMD) {
    key = '+';
    mods = CMD;
  }
  return { key, mods };
}

// ---- One run per key press ---------------------------------------------------

/**
 * The page reads configurable keys itself, and on macOS the menu may see the
 * same press as its accelerator: each press must run its action once. A
 * page-side run ('page', or 'forward' from another window) and a
 * menu-accelerator run ('key') of the same action within `windowMs` are one
 * press, whichever comes first; a menu click ('menu') always runs.
 */
export class RunDeduper {
  private last = new Map<string, { side: 'page' | 'menu'; t: number }>();
  private readonly windowMs: number;

  constructor(windowMs = 400) {
    this.windowMs = windowMs;
  }

  shouldRun(id: string, source: 'page' | 'forward' | 'key' | 'menu', now: number): boolean {
    if (source === 'menu') return true;
    const side = source === 'key' ? 'menu' : 'page';
    const prev = this.last.get(id);
    if (prev && prev.side !== side && now - prev.t <= this.windowMs) {
      // The other half of a press already ran.
      this.last.delete(id);
      return false;
    }
    this.last.set(id, { side, t: now });
    return true;
  }
}
