// Browses folders on the server (Views/DirectoryBrowser.swift), which may be
// another machine: there is no system file panel. A sheet 620×480: Up,
// Home, a path field (↩ loads) and "Hidden items"; the folders (git
// repositories with an orange box), a click selects and a double-click
// opens; New Folder… (POST /fs/mkdir, then the new folder is selected once
// the listing has it — the Swift client could lose that selection to the
// reload), Cancel and Choose. The list draws only the rows in view, so a
// folder of 3000 entries opens and scrolls at once.

import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { tr } from '../../shared/i18n.ts';
import type { DirListing } from '../../shared/wire.ts';
import { net } from '../state/servers.ts';
import { Button, Checkbox, cx, Icon, IconButton, prompt, Sheet, Spinner, TextField } from '../ui/kit.ts';
import { canGoUp, childPath, chosenPath, validFolderName } from './dirs.ts';

/** Rows drawn above and below the visible ones. */
const OVERSCAN = 8;

export function DirectoryBrowser({ server, initial, onPick, onClose }: { server: string; initial: string; onPick: (path: string) => void; onClose: () => void }) {
  const [listing, setListing] = useState<DirListing | null>(null);
  const [pathField, setPathField] = useState('');
  const [selection, setSelection] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [hidden, setHidden] = useState(false);
  const serial = useRef(0);

  /** Loads a folder; resolves to whether it is shown now (a later load wins). */
  const load = async (path: string, showHidden = hidden): Promise<boolean> => {
    const n = ++serial.current;
    try {
      const l = await net.call.listDirs(server, path, showHidden);
      if (n !== serial.current) return false;
      setListing(l);
      setPathField(l.path);
      setSelection(null);
      setError(null);
      return true;
    } catch (err) {
      if (n === serial.current) setError((err as Error).message);
      return false;
    }
  };
  useEffect(() => void load(initial), []);

  const choose = () => {
    // ↩ in the path field loads that path (the sheet's default would choose).
    if ((document.activeElement as HTMLElement | null)?.classList.contains('db-path')) return void load(pathField);
    const p = chosenPath(listing, selection);
    if (p === null) return;
    onPick(p);
    onClose();
  };
  const mkdir = async () => {
    const base = listing?.path;
    if (base === undefined) return;
    const name = await prompt({ title: tr('New Folder'), message: tr('Creates it in {0}', base), placeholder: tr('Name'), confirm: tr('Create'), valid: validFolderName });
    if (name === null || !validFolderName(name)) return;
    try {
      const made = await net.call.mkdir(server, childPath(base, name));
      // Select it once the reloaded listing is shown, not before (the reload would clear it).
      if (await load(base)) setSelection(made);
    } catch (err) {
      setError((err as Error).message);
    }
  };

  return (
    <Sheet open onCancel={onClose} onDefault={choose} width={620} class="db">
      <div class="db-toolbar">
        <IconButton icon="chevron.up" help={tr('Up one level')} disabled={!canGoUp(listing)} onClick={() => listing?.parent && void load(listing.parent)} />
        <IconButton icon="house" help={tr('Home')} onClick={() => void load('~')} />
        <TextField class="db-path" value={pathField} onValue={setPathField} placeholder={tr('Path')} />
        <Checkbox checked={hidden} label={tr('Hidden items')} onChange={(v) => {
          setHidden(v);
          if (listing) void load(listing.path, v);
        }} />
      </div>
      <div class="db-rule" />
      <div class="db-body">
        {error ? <div class="db-error">{error}</div>
          : listing ? <DirRows listing={listing} selection={selection} onSelect={setSelection} onOpen={(p) => void load(p)} onUp={() => listing.parent && void load(listing.parent)} />
          : <div class="db-center"><Spinner /></div>}
      </div>
      <div class="db-rule" />
      <div class="db-foot">
        <Button disabled={!listing} onClick={() => void mkdir()}>{tr('New Folder…')}</Button>
        {listing?.isGit && <span class="db-git"><Icon name="shippingbox" />{tr('git repository')}</span>}
        <span class="db-gap" />
        <span class="db-tip">{tr('Double-click to open a folder')}</span>
        <Button onClick={onClose}>{tr('Cancel')}</Button>
        <Button kind="primary" disabled={!listing} onClick={choose}>{selection === null ? tr('Choose This Folder') : tr('Choose')}</Button>
      </div>
    </Sheet>
  );
}

/**
 * The folder's subfolders; only the rows in view are in the DOM. ↑↓ move the
 * selection, ↩ chooses (the sheet's default), ⌘↓ opens the selected folder and
 * ⌘↑ the one above (Finder's keys; a double-click is the only other way in).
 */
function DirRows({ listing, selection, onSelect, onOpen, onUp }: { listing: DirListing; selection: string | null; onSelect: (p: string) => void; onOpen: (p: string) => void; onUp: () => void }) {
  const box = useRef<HTMLDivElement>(null);
  const [rowH, setRowH] = useState(28);
  const [view, setView] = useState({ top: 0, height: 360 });
  const entries = listing.entries;

  useLayoutEffect(() => {
    const el = box.current!;
    el.scrollTop = 0;
    const measure = () => {
      setView({ top: el.scrollTop, height: el.clientHeight });
      const row = el.querySelector<HTMLElement>('.db-row');
      if (row && row.offsetHeight && row.offsetHeight !== rowH) setRowH(row.offsetHeight);
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [listing]);

  // Keep the selection in view.
  useLayoutEffect(() => {
    const i = selection === null ? -1 : entries.findIndex((e) => e.path === selection);
    const el = box.current;
    if (i < 0 || !el) return;
    if (i * rowH < el.scrollTop) el.scrollTop = i * rowH;
    else if ((i + 1) * rowH > el.scrollTop + el.clientHeight) el.scrollTop = (i + 1) * rowH - el.clientHeight;
  }, [selection]);

  if (!entries.length) return <div class="db-center db-empty">{tr('No subfolders')}</div>;
  const from = Math.max(0, Math.floor(view.top / rowH) - OVERSCAN);
  const to = Math.min(entries.length, Math.ceil((view.top + view.height) / rowH) + OVERSCAN);
  const rows = [];
  for (let i = from; i < to; i++) {
    const e = entries[i];
    rows.push(
      <div key={e.path} class={cx('db-row', selection === e.path && 'on')} style={{ top: i * rowH + 'px' }} role="option" aria-selected={selection === e.path}
        onClick={() => onSelect(e.path)} onDblClick={() => onOpen(e.path)}>
        <Icon name={e.isGit ? 'shippingbox' : 'folder'} class={e.isGit ? 'db-icon git' : 'db-icon'} />
        <span class="db-name">{e.name}</span>
      </div>,
    );
  }
  return (
    <div class="db-list" ref={box} tabIndex={0} role="listbox" aria-label={listing.path}
      onScroll={(e) => setView({ top: (e.currentTarget as HTMLElement).scrollTop, height: (e.currentTarget as HTMLElement).clientHeight })}
      onKeyDown={(e) => {
        if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
        e.preventDefault();
        const mac = document.documentElement.dataset.platform === 'darwin';
        if (mac ? e.metaKey : e.ctrlKey) {
          if (e.key === 'ArrowUp') onUp();
          else if (selection !== null) onOpen(selection);
          return;
        }
        const i = selection === null ? -1 : entries.findIndex((x) => x.path === selection);
        const next = e.key === 'ArrowDown' ? Math.min(entries.length - 1, i + 1) : i < 0 ? entries.length - 1 : Math.max(0, i - 1);
        onSelect(entries[next].path);
      }}>
      <div class="db-spacer" style={{ height: entries.length * rowH + 'px' }}>{rows}</div>
    </div>
  );
}
