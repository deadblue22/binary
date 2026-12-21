// Settings → Servers (ServersSettings): the server list (status dot, name,
// "Show in Sidebar", drag to reorder, + and −, and a menu with "Import
// Servers from the macOS App Backup…" while there is such a backup), the
// editor for the selected or a new server, the local cache row, and the
// empty state with "Import This Mac's binaryd Config" and the import from
// the backup. Server changes go to the main process, which
// saves servers.json and reconnects (B3); the list follows the network
// process's `servers` message.

import { signal } from '@preact/signals';
import { useEffect, useState } from 'preact/hooks';
import { language, locale, tr } from '../../shared/i18n.ts';
import { servers, type ServerState } from '../state/servers.ts';
import { canHideServer, hiddenServers, setServerHidden } from '../state/server-visibility.ts';
import { bridge, hasBridge } from '../ui/bridge.ts';
import { Button, Checkbox, FormRow, FormSection, IconButton, MenuButton, SecureField, TextField, cx } from '../ui/controls.tsx';
import { ServerDot, Spinner } from '../ui/bits.tsx';
import { alert, confirm } from '../ui/dialogs.ts';
import type { ImportCandidate } from '../../shared/bridge.ts';
import { formatBytes, localCache } from './local-cache.ts';

/** The editor shows a new server ("+", or Add Server from elsewhere). */
export const adding = signal(false);
const selected = signal<string | null>(null);

/** Whether the native app's settings were kept as a backup (migrate.ts), so its servers can be imported; null until known. */
const nativeBackup = signal<boolean | null>(null);
function useNativeBackup(): boolean {
  useEffect(() => {
    if (hasBridge()) void bridge().hasNativeBackup().then((b) => (nativeBackup.value = b));
  }, []);
  return nativeBackup.value === true;
}

const displayName = (s: ServerState) => s.view.name || s.info?.name || s.view.url;

/** Where a dragged row lands: the insertion index in the list before the move, to the index after it. */
export function dropIndex(from: number, insertAt: number): number {
  return from < insertAt ? insertAt - 1 : insertAt;
}

export function ServersSettings() {
  return (
    <div class="sv">
      <div class="sv-top">
        <ServerList />
        <div class="sv-detail">
          <Detail />
        </div>
      </div>
      <CacheRow />
    </div>
  );
}

function ServerList() {
  const backup = useNativeBackup();
  const list = servers.value;
  const hidden = hiddenServers.value;
  const all = list.map((s) => s.view.id);
  const [drag, setDrag] = useState<{ id: string; at: number } | null>(null);
  const [grab, setGrab] = useState<string | null>(null);

  const at = (e: DragEvent, i: number) => {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    return e.clientY < r.top + r.height / 2 ? i : i + 1;
  };
  return (
    <div class="sv-list">
      <div class="sv-rows" role="listbox" aria-label={tr('Servers')}
        onKeyDown={(e) => {
          const i = list.findIndex((s) => s.view.id === selected.value);
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault();
            const next = list[Math.max(0, Math.min(list.length - 1, i + (e.key === 'ArrowDown' ? 1 : -1)))];
            if (next) select(next.view.id);
          }
        }}>
        {list.map((s, i) => {
          const isHidden = hidden.has(s.view.id);
          return (
            <div
              key={s.view.id}
              role="option"
              aria-selected={selected.value === s.view.id}
              tabIndex={selected.value === s.view.id || (!selected.value && i === 0) ? 0 : -1}
              class={cx('sv-row continuous', selected.value === s.view.id && 'on', isHidden && 'dim', drag?.at === i && 'drop-above', drag?.at === i + 1 && i === list.length - 1 && 'drop-below')}
              // Draggable only when the press isn't on the checkbox, so a click there always toggles it.
              draggable={grab === s.view.id}
              onPointerDown={(e) => setGrab((e.target as HTMLElement).closest('.k-check') ? null : s.view.id)}
              onClick={() => select(s.view.id)}
              onDragStart={(e) => {
                e.dataTransfer!.effectAllowed = 'move';
                e.dataTransfer!.setData('text/plain', s.view.id);
                setDrag({ id: s.view.id, at: i });
              }}
              onDragOver={(e) => {
                if (!drag) return;
                e.preventDefault();
                const a = at(e, i);
                if (a !== drag.at) setDrag({ ...drag, at: a });
              }}
              onDrop={(e) => {
                e.preventDefault();
                if (!drag) return;
                const from = list.findIndex((x) => x.view.id === drag.id);
                const to = dropIndex(from, at(e, i));
                setDrag(null);
                if (from >= 0 && to !== from && hasBridge()) void bridge().moveServer(drag.id, to);
              }}
              onDragEnd={() => setDrag(null)}
            >
              <ServerDot status={s.status} />
              <span class="sv-name">{displayName(s)}</span>
              <Checkbox
                checked={!isHidden}
                help={tr('Show in Sidebar')}
                disabled={!isHidden && !canHideServer(s.view.id, all, hidden)}
                onChange={(show) => setServerHidden(s.view.id, !show, all)}
              />
            </div>
          );
        })}
      </div>
      <div class="sv-bar">
        <IconButton icon="plus" size={24} help={tr('Add Server')} onClick={() => {
          adding.value = true;
          selected.value = null;
        }} />
        <IconButton icon="minus" size={24} help={tr('Remove')} disabled={!selected.value} onClick={() => {
          const id = selected.value;
          if (!id) return;
          // No confirmation, as in the Swift client.
          selected.value = null;
          if (hasBridge()) void bridge().removeServer(id);
        }} />
        <span class="sv-bar-gap" />
        {backup && <MenuButton icon="ellipsis" iconOnly help={tr('More')} items={[{ id: 'import', label: tr('Import Servers from the macOS App Backup…') }]} onPick={(id) => {
          if (id === 'import') void importFromBackup();
        }} />}
      </div>
    </div>
  );
}

function select(id: string) {
  selected.value = id;
  adding.value = false;
}

function Detail() {
  const sel = servers.value.find((s) => s.view.id === selected.value);
  if (adding.value) return <ServerEditor key="new" onSaved={(id) => {
    adding.value = false;
    selected.value = id;
  }} />;
  if (sel) return <ServerEditor key={sel.view.id} server={sel} />;
  return <EmptyDetail />;
}

function EmptyDetail() {
  const backup = useNativeBackup();
  const [local, setLocal] = useState<boolean | null>(null);
  useEffect(() => {
    if (hasBridge()) void bridge().localServer().then((l) => setLocal(!!l));
  }, []);
  return (
    <div class="sv-empty">
      <div class="sv-empty-text">{tr('Select or add a server')}</div>
      {local && (
        <Button onClick={async () => {
          const r = await bridge().importLocalServer();
          if (r.ok && r.id) select(r.id);
        }}>{tr("Import This Mac's binaryd Config")}</Button>
      )}
      {backup && <Button onClick={() => void importFromBackup()}>{tr('Import Servers from the macOS App Backup…')}</Button>}
    </div>
  );
}

/** One line per server found: name and address, and whether it is already here (never a token: the page gets none). */
export function importLines(found: ImportCandidate[]): string {
  return found.map((s) => `${s.name || s.url} — ${s.url}${s.present ? ` (${tr('already added')})` : ''}`).join('\n');
}

/**
 * Import Servers from the macOS App Backup…: the main process reads the
 * backup's servers.json now (and only now), this shows what it found, and on
 * confirmation the new ones are added with their ids (src/main/import.ts).
 */
async function importFromBackup(): Promise<void> {
  const r = await bridge().previewNativeServers();
  if (!r.ok) return alert({ message: tr("Couldn't import servers from the backup"), detail: r.error, type: 'warning' });
  const add = r.servers.filter((s) => !s.present);
  if (!r.servers.length) return alert({ message: tr('The backup has no servers to import'), detail: r.file });
  if (!add.length) return alert({ message: tr('Every server in the backup is already here'), detail: importLines(r.servers) });
  const ok = await confirm({
    message: add.length === 1 ? tr('Import 1 server from the backup?') : tr('Import {0} servers from the backup?', add.length),
    detail: importLines(r.servers) + '\n\n' + tr('Their tokens are copied into this app\'s settings, readable only by you.'),
    confirm: tr('Import'),
  });
  if (!ok) return;
  const done = await bridge().importNativeServers(add.map((s) => s.id));
  if (!done.ok) return alert({ message: tr("Couldn't import servers from the backup"), detail: done.error, type: 'warning' });
  if (done.added[0]) select(done.added[0]);
}

/** Save needs an address with a host, and a token (typed, or already saved for this server). */
export function canSave(url: string, token: string, hasSavedToken: boolean): boolean {
  let host = '';
  try {
    host = new URL(url.trim()).hostname;
  } catch {}
  return !!host && (!!token.trim() || hasSavedToken);
}

function ServerEditor({ server, onSaved }: { server?: ServerState; onSaved?: (id: string) => void }) {
  const [name, setName] = useState(server?.view.name ?? '');
  const [url, setUrl] = useState(server?.view.url ?? 'http://');
  // A saved token never comes back to the page: the field starts empty and empty keeps it.
  const [token, setToken] = useState('');
  const [test, setTest] = useState<{ busy?: boolean; ok?: boolean; text?: string }>({});
  const saved = !!server;

  const runTest = async () => {
    if (!hasBridge()) return;
    setTest({ busy: true });
    const r = await bridge().testServer({ url: url.trim(), token: token.trim() || undefined, id: server?.view.id });
    if (r.ok) {
      setTest({ ok: true, text: r.detail ?? r.name ?? '' });
      if (!name && r.name) setName(r.name);
    } else setTest({ ok: false, text: r.error });
  };

  const save = async () => {
    if (!hasBridge() || !canSave(url, token, saved)) return;
    const s = { name: name.trim(), url: url.trim(), token: token.trim() };
    if (server) {
      await bridge().updateServer(server.view.id, s);
      setToken('');
    } else {
      const r = await bridge().addServer(s);
      if (r.ok && r.id) onSaved?.(r.id);
    }
  };

  return (
    <form class="sv-editor" onSubmit={(e) => (e.preventDefault(), void save())}>
      <FormSection
        footer={tr('Reach remote servers through an SSH tunnel (ssh -L 7350:127.0.0.1:7350 host), HTTPS or a private network. The token grants shell access to that machine.')}
      >
        <FormRow label={tr('Name')}>
          <TextField value={name} onValue={setName} placeholder={tr('e.g. devbox')} aria-label={tr('Name')} />
        </FormRow>
        <FormRow label={tr('Address')}>
          <TextField value={url} onValue={setUrl} placeholder="http://127.0.0.1:7350" aria-label={tr('Address')} />
        </FormRow>
        <FormRow label="Token">
          <SecureField value={token} onValue={setToken} placeholder={saved ? '••••••••••••' : tr('bin_… from `binaryd token`')} aria-label="Token" />
        </FormRow>
        <FormRow>
          <div class="sv-actions">
            <Button disabled={test.busy} onClick={() => void runTest()}>{tr('Test Connection')}</Button>
            {test.busy && <Spinner />}
            {test.text !== undefined && !test.busy && <span class={cx('sv-result', test.ok ? 'ok' : 'err')}>{test.text}</span>}
          </div>
          <Button kind="primary" type="submit" disabled={!canSave(url, token, saved)}>{saved ? tr('Save') : tr('Add')}</Button>
        </FormRow>
      </FormSection>
    </form>
  );
}

/** Size of the local cache, and a way to empty it (CacheRow). */
function CacheRow() {
  const api = localCache.value;
  const [bytes, setBytes] = useState<number | null>(null);
  useEffect(() => {
    let live = true;
    setBytes(null);
    if (api) void api.size().then((n) => live && setBytes(n), () => {});
    return () => {
      live = false;
    };
  }, [api]);
  return (
    <div class="sv-cache">
      <div class="sv-cache-text">
        <div>{tr('Local cache') + (bytes !== null ? ' · ' + formatBytes(bytes, locale(language())) : '')}</div>
        <div class="sv-cache-desc">{tr('Recently opened conversations, session lists and images, kept on this Mac (only your user can read them) so sessions on slow links open at once.')}</div>
      </div>
      <Button disabled={!api || bytes === 0} onClick={async () => {
        if (!api) return;
        const ok = await confirm({ message: tr('Clear the local cache?'), detail: tr('Sessions load from their servers again the next time you open them.'), confirm: tr('Clear Cache'), destructive: true });
        if (!ok) return;
        await api.clear();
        setBytes(await api.size());
      }}>{tr('Clear Cache')}</Button>
    </div>
  );
}
