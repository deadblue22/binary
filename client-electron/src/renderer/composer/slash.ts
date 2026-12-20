// Slash commands above the message box (Views/SlashCommands.swift): the
// list from GET /commands, matching what is typed after "/", and the keys
// the popup takes ahead of the text field. The MCP list (/mcp) answers the
// same keys while it is open. Pure apart from the list's loader.

import { signal } from '@preact/signals';
import type { McpServer, SlashCommand } from '../../shared/wire.ts';

/** Rows the popup shows at once; it grows upward. */
export const SLASH_ROWS = 8;
/** The list is read again once it is this old (ms). */
export const SLASH_MAX_AGE = 30_000;

/** The name being typed: what follows a leading "/" while the whole text is one word; else null. */
export function slashQuery(text: string): string | null {
  if (!text.startsWith('/')) return null;
  const q = text.slice(1);
  return /\s/.test(q) ? null : q;
}

/** The exact name first, then names that start with it, aliases that do, and names that contain it; each in the server's order. */
export function matchCommands(commands: SlashCommand[], query: string): SlashCommand[] {
  const q = query.toLowerCase();
  if (!q) return commands;
  const tiers: SlashCommand[][] = [[], [], [], []];
  for (const c of commands) {
    const name = c.name.toLowerCase();
    if (name === q) tiers[0].push(c);
    else if (name.startsWith(q)) tiers[1].push(c);
    else if ((c.aliases ?? []).some((a) => a.toLowerCase().startsWith(q))) tiers[2].push(c);
    else if (name.includes(q)) tiers[3].push(c);
  }
  return tiers.flat();
}

/** The first row of the window of rows shown around the selection. */
export function windowStart(selected: number, rows = SLASH_ROWS): number {
  return selected < rows ? 0 : selected - rows + 1;
}

/**
 * What picking a command does: /mcp in a session opens the MCP list; a
 * command that takes arguments gets its name and a space; one that doesn't
 * gets just its name, so the next ↩ sends it.
 */
export function acceptCommand(c: SlashCommand, inSession: boolean): { mcp: true } | { text: string } {
  if (c.name === 'mcp' && inSession) return { mcp: true };
  return { text: c.argumentHint ? `/${c.name} ` : `/${c.name}` };
}

/** Tab: always the name and a space. */
export const completeCommand = (c: SlashCommand) => `/${c.name} `;

export interface KeyInput {
  key: string;
  shift?: boolean;
  alt?: boolean;
  meta?: boolean;
  ctrl?: boolean;
  /** An input method is composing (`isComposing` / keyCode 229): every key is the input method's. */
  composing?: boolean;
}

export type SlashAction =
  | { type: 'none' }
  | { type: 'dismiss' }
  | { type: 'select'; index: number }
  | { type: 'replace'; text: string }
  | { type: 'openMcp' }
  | { type: 'closeMcp' }
  | { type: 'mcpSelect'; index: number }
  | { type: 'mcpReconnect'; index: number };

export interface SlashKeyContext {
  /** The command popup is shown (focused, the text is "/name", not dismissed for this name). */
  open: boolean;
  shown: SlashCommand[];
  selected: number;
  query: string | null;
  inSession: boolean;
  /** The MCP list is open instead. */
  mcp?: { servers: McpServer[]; selected: number; boxEmpty: boolean };
}

/**
 * The popup's keys, ahead of the text field ('none' leaves the key to it).
 * Esc dismisses for this name; ↑ / ↓ wrap; Tab fills in "/name "; ↩ sends
 * when the text already is "/selected", else fills in.
 */
export function slashKey(e: KeyInput, ctx: SlashKeyContext): SlashAction {
  if (e.composing) return { type: 'none' };
  const mods = !!(e.shift || e.alt || e.meta || e.ctrl);
  if (ctx.mcp) {
    if (e.key === 'Escape') return { type: 'closeMcp' };
    const list = ctx.mcp.servers;
    if (mods || !list.length) return { type: 'none' };
    const i = Math.min(ctx.mcp.selected, list.length - 1);
    if (e.key === 'ArrowDown') return { type: 'mcpSelect', index: (i + 1) % list.length };
    if (e.key === 'ArrowUp') return { type: 'mcpSelect', index: (i - 1 + list.length) % list.length };
    if (e.key === 'Enter') {
      // With a message typed the list has closed; this is only the empty box.
      if (!ctx.mcp.boxEmpty) return { type: 'none' };
      return canReconnect(list[i]) ? { type: 'mcpReconnect', index: i } : { type: 'mcpSelect', index: i };
    }
    return { type: 'none' };
  }
  if (!ctx.open) return { type: 'none' };
  if (e.key === 'Escape') return { type: 'dismiss' };
  const n = ctx.shown.length;
  if (mods || !n) return { type: 'none' };
  const sel = Math.min(ctx.selected, n - 1);
  switch (e.key) {
    case 'ArrowDown': return { type: 'select', index: (sel + 1) % n };
    case 'ArrowUp': return { type: 'select', index: (sel - 1 + n) % n };
    case 'Tab': return { type: 'replace', text: completeCommand(ctx.shown[sel]) };
    case 'Enter': {
      // Already filled in: the box sends it.
      if (ctx.query === ctx.shown[sel].name) return { type: 'none' };
      const a = acceptCommand(ctx.shown[sel], ctx.inSession);
      return 'mcp' in a ? { type: 'openMcp' } : { type: 'replace', text: a.text };
    }
    default: return { type: 'none' };
  }
}

// ---- the list ----------------------------------------------------------------

export type CommandLoader = (where: { session?: string; cwd?: string }) => Promise<SlashCommand[] | null>;

/** The commands for a session (or a folder), read again when half a minute old or for another session or folder. */
export class SlashSuggestions {
  readonly commands = signal<SlashCommand[]>([]);
  readonly loading = signal(false);
  private key: string | null = null;
  private loadedAt = -Infinity;
  private readonly now: () => number;

  constructor(now = () => Date.now()) {
    this.now = now;
  }

  async load(server: string, where: { session?: string; cwd?: string }, loader: CommandLoader): Promise<void> {
    const k = `${server} ${where.session ?? ''} ${where.cwd ?? ''}`;
    if (k === this.key && this.now() - this.loadedAt <= SLASH_MAX_AGE) return;
    if (k !== this.key) this.commands.value = [];
    this.key = k;
    this.loading.value = true;
    const list = await loader(where).catch(() => null);
    if (k !== this.key) return;
    this.loading.value = false;
    if (list) {
      this.commands.value = list;
      this.loadedAt = this.now();
    }
  }
}

// ---- MCP ---------------------------------------------------------------------

export const canReconnect = (m: McpServer) => m.status !== 'disabled';

/** A server is still connecting: the list is read again every 2 s. */
export const mcpSettling = (servers: McpServer[]) => servers.some((m) => m.status === 'pending');
export const MCP_POLL = 2000;
