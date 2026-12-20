// The popups that grow up from the message box's top edge: slash commands
// (Views/SlashCommands.swift SlashMenu) and a session's MCP servers
// (Views/McpServers.swift McpMenu).

import { signal } from '@preact/signals';
import { tr } from '../../shared/i18n.ts';
import type { McpResponse, McpServer, SlashCommand } from '../../shared/wire.ts';
import { cx, Icon, IconButton, Button, Spinner } from '../ui/kit.ts';
import { canReconnect, SLASH_ROWS, windowStart } from './slash.ts';

export function SlashMenu({ commands, selected, loading, pick }: { commands: SlashCommand[]; selected: number; loading: boolean; pick: (c: SlashCommand) => void }) {
  const start = windowStart(selected);
  const rows = commands.slice(start, start + SLASH_ROWS);
  return (
    <div class="slash-menu continuous" role="listbox">
      {!commands.length && loading && (
        <div class="slash-note"><Spinner mini />{tr('Loading commands…')}</div>
      )}
      {rows.map((c, k) => {
        const i = start + k;
        return (
          <div key={c.name} class={cx('slash-row continuous', i === selected && 'on')} role="option" aria-selected={i === selected}
            onPointerDown={(e) => e.preventDefault()} onClick={() => pick(c)}>
            <Icon name={c.builtin ? 'terminal' : 'wand.and.stars'} class="slash-icon" />
            <div class="slash-text">
              <div class="slash-line">
                <span class="slash-name">/{c.name}</span>
                {!!c.argumentHint && <span class="slash-dim">{c.argumentHint}</span>}
                {!!c.aliases?.length && <span class="slash-dim">{c.aliases.map((a) => '/' + a).join(' ')}</span>}
              </div>
              {!!c.description && <div class="slash-desc">{c.description}</div>}
            </div>
          </div>
        );
      })}
      {commands.length > SLASH_ROWS && (
        <div class="slash-footer">{tr('{0} of {1} · ↑↓ to choose, ↩ to fill in, ↩ again to send', selected + 1, commands.length)}</div>
      )}
    </div>
  );
}

/** What /mcp shows: the running process's MCP servers, and reconnecting one. */
export class McpModel {
  readonly servers = signal<McpServer[]>([]);
  readonly live = signal(true);
  readonly loaded = signal(false);
  readonly failure = signal<string | null>(null);
  readonly reconnecting = signal<ReadonlySet<string>>(new Set());
  readonly errors = signal<Record<string, string>>({});
  readonly selected = signal(0);
  private readonly fetch: () => Promise<McpResponse>;
  private readonly reconnectCall: (name: string) => Promise<void>;

  constructor(fetch: () => Promise<McpResponse>, reconnect: (name: string) => Promise<void>) {
    this.fetch = fetch;
    this.reconnectCall = reconnect;
  }

  async load(): Promise<void> {
    try {
      const r = await this.fetch();
      this.servers.value = r.servers;
      this.live.value = r.live;
      this.failure.value = null;
    } catch (err) {
      this.failure.value = (err as Error).message;
    }
    this.loaded.value = true;
    this.selected.value = Math.min(this.selected.peek(), Math.max(this.servers.peek().length - 1, 0));
  }

  async reconnect(name: string): Promise<void> {
    if (this.reconnecting.peek().has(name)) return;
    this.reconnecting.value = new Set([...this.reconnecting.peek(), name]);
    const { [name]: _, ...rest } = this.errors.peek();
    this.errors.value = rest;
    try {
      await this.reconnectCall(name);
    } catch (err) {
      this.errors.value = { ...this.errors.peek(), [name]: (err as Error).message };
    }
    await this.load();
    const next = new Set(this.reconnecting.peek());
    next.delete(name);
    this.reconnecting.value = next;
  }
}

function mcpDetail(m: McpServer, reconnecting: boolean, error: string | undefined): string {
  if (reconnecting) return tr('Reconnecting…');
  if (error) return tr('Reconnect failed: {0}', error);
  const scope = m.scope ? ' · ' + m.scope : '';
  switch (m.status) {
    case 'connected': return tr('Connected · {0} tools', m.tools) + scope;
    case 'failed': return m.error ? tr('Failed: {0}', m.error) : tr('Failed');
    case 'needs-auth': return tr('Needs sign-in: run claude in a terminal and sign in with /mcp');
    case 'pending': return tr('Connecting…');
    case 'disabled': return tr('Disabled') + scope;
    default: return m.status;
  }
}

const DOT: Record<string, string> = { connected: 'var(--success)', failed: 'var(--danger)', 'needs-auth': 'var(--warning)' };

export function McpMenu({ model, close }: { model: McpModel; close: () => void }) {
  const servers = model.servers.value;
  const loaded = model.loaded.value;
  const failure = model.failure.value;
  const live = model.live.value;
  const selected = Math.min(model.selected.value, Math.max(servers.length - 1, 0));
  const start = windowStart(selected);
  return (
    <div class="slash-menu mcp-menu continuous" role="listbox" aria-label={tr('MCP servers')}>
      <div class="mcp-head">
        <span>{loaded && live && !failure ? tr('MCP servers · {0}', servers.length) : tr('MCP servers')}</span>
        <IconButton icon="xmark" size={16} iconSize={9} help={tr('Close (⎋)')} aria-label={tr('Close')} onPointerDown={(e: PointerEvent) => e.preventDefault()} onClick={close} />
      </div>
      {!loaded ? (
        <div class="slash-note"><Spinner mini />{tr('Reading MCP servers…')}</div>
      ) : failure ? (
        <div class="slash-note danger">{failure}</div>
      ) : !live ? (
        <div class="slash-note">{tr('No running process: MCP servers connect when this session next runs.')}</div>
      ) : !servers.length ? (
        <div class="slash-note">{tr('No MCP servers in this session.')}</div>
      ) : (
        <>
          {servers.slice(start, start + SLASH_ROWS).map((m, k) => {
            const i = start + k;
            const busy = model.reconnecting.value.has(m.name);
            const err = model.errors.value[m.name];
            const bad = !!err || m.status === 'failed';
            return (
              <div key={m.name} class={cx('slash-row mcp-row continuous', i === selected && 'on')} role="option" aria-selected={i === selected}
                onPointerDown={(e) => e.preventDefault()} onClick={() => (model.selected.value = i)}>
                <span class="mcp-dot" style={{ background: DOT[m.status] ?? 'var(--text-faint)' }} />
                <span class="slash-name">{m.name}</span>
                <span class={cx('mcp-detail', bad && 'danger')} title={err ?? m.error ?? ''}>{mcpDetail(m, busy, err)}</span>
                <span class="mcp-spacer" />
                {busy ? <Spinner mini /> : canReconnect(m) && (
                  <Button compact onClick={(e: MouseEvent) => (e.stopPropagation(), void model.reconnect(m.name))}>{tr('Reconnect')}</Button>
                )}
              </div>
            );
          })}
          <div class="slash-footer">{tr('↑↓ to choose, ↩ to reconnect, ⎋ to close')}</div>
        </>
      )}
    </div>
  );
}
