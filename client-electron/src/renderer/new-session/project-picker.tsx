// The project list (ProjectViews.swift ProjectPicker): one server's starred
// projects, its other projects and its recent folders, with search over
// name and folder. ↑↓ move while the search field has focus, ↩ picks, ⌘S
// stars (a folder becomes a project), ⌘E edits, ⌘⌫ removes a recent folder,
// ⌥⌘1…9 pick this server's starred projects, ⌥⌘0 makes a new one; each
// row's context menu does the same. Rows show their actions on hover.

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { tr } from '../../shared/i18n.ts';
import { net, servers } from '../state/servers.ts';
import { contextMenu, cx, Icon, IconButton, TextField, type MenuItemSpec } from '../ui/kit.ts';
import { tildePath } from '../ui/format.ts';
import { projects } from './store.ts';
import { defaultName, shortcutNumber, type Project, type StartTarget } from './model.ts';
import { cursorAfterRemove, listing, moveCursor, normalizeQuery, type PickerItem } from './picker-model.ts';

export interface ProjectPickerProps {
  server: string;
  current: StartTarget | null;
  onPick: (t: StartTarget) => void;
  onNew: (server: string) => void;
  onEdit: (p: Project) => void;
  /** A plain folder's options button: save it as a project. */
  onEditFolder?: (server: string, path: string) => void;
  onBrowse?: (server: string) => void;
}

/** Recent folders per server, read when a list opens (kept for this run). */
const recentCache = new Map<string, string[]>();

export function ProjectPicker(p: ProjectPickerProps) {
  const [query, setQuery] = useState('');
  const [recent, setRecent] = useState<string[]>(() => recentCache.get(p.server) ?? []);
  const [cursor, setCursor] = useState<string | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const version = projects.version.value;
  const conn = servers.value.find((s) => s.view.id === p.server);
  const home = conn?.info?.home;
  const online = conn?.status.kind === 'online';

  useEffect(() => {
    if (!online) return;
    let live = true;
    void net.call.recentDirs(p.server).then(
      (dirs) => {
        recentCache.set(p.server, dirs);
        if (live) setRecent(dirs);
      },
      () => {},
    );
    return () => {
      live = false;
    };
  }, [p.server, online]);

  const all = useMemo(() => projects.projectsOn(p.server), [p.server, version]);
  const list = useMemo(() => listing(all, recent, (d) => projects.shownRecent(d, p.server), query), [all, recent, query, version]);
  const q = normalizeQuery(query);
  // While searching, ↩ picks the first match (set with the query, not in an effect that could run after a key press).
  const search = (text: string) => {
    setQuery(text);
    const nq = normalizeQuery(text);
    if (nq === q) return;
    setCursor(nq ? (listing(all, recent, (d) => projects.shownRecent(d, p.server), text).items[0]?.id ?? null) : null);
  };
  const highlighted = cursor ? list.items.find((i) => i.id === cursor) : undefined;

  useLayoutEffect(() => {
    if (!cursor) return;
    listRef.current?.querySelector(`[data-id="${CSS.escape(cursor)}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [cursor]);

  const pick = (it: PickerItem) => {
    if (it.kind === 'project') p.onPick({ server: it.project.server, folder: it.project.folder, project: it.project.id });
    else p.onPick({ server: p.server, folder: it.folder });
  };
  const star = (it: PickerItem) => {
    if (it.kind === 'project') {
      const cur = projects.project(it.project.id);
      if (cur) projects.setStarred(cur.id, !cur.starred);
    } else projects.starFolder(p.server, it.folder);
  };
  const canEdit = (it: PickerItem | undefined) => !!it && (it.kind === 'project' || !!p.onEditFolder);
  const edit = (it: PickerItem) => {
    if (it.kind === 'project') p.onEdit(it.project);
    else p.onEditFolder?.(p.server, it.folder);
  };
  const remove = (it: PickerItem) => {
    if (it.kind !== 'folder') return;
    setCursor(cursorAfterRemove(list.items, cursor, it.id));
    projects.hideRecent(p.server, it.folder);
  };
  const menu = (it: PickerItem): MenuItemSpec[] => it.kind === 'project'
    ? [{ id: 'edit', label: tr('Edit Project…') }, { id: 'star', label: it.project.starred ? tr('Unstar') : tr('Star') }]
    : [...(p.onEditFolder ? [{ id: 'edit', label: tr('Save as Project…') }] : []), { id: 'star', label: tr('Star') }, { type: 'separator' as const }, { id: 'remove', label: tr('Remove from Recent') }];
  const onMenu = (e: MouseEvent, it: PickerItem) => void contextMenu(e, menu(it)).then((id) => {
    if (id === 'edit') edit(it);
    else if (id === 'star') star(it);
    else if (id === 'remove') remove(it);
  });

  const mac = document.documentElement.dataset.platform === 'darwin';
  const onKey = (e: KeyboardEvent) => {
    if (e.isComposing || e.keyCode === 229) return;
    const cmd = mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
    if (!cmd && !e.altKey && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      e.preventDefault();
      setCursor(moveCursor(list.items, cursor, e.key === 'ArrowDown' ? 1 : -1));
      return;
    }
    if (cmd && e.altKey && !e.shiftKey) {
      const d = /^Digit(\d)$/.exec(e.code)?.[1];
      if (d === undefined) return;
      e.preventDefault();
      e.stopPropagation();
      if (d === '0') return p.onNew(p.server);
      const fav = projects.favorites[Number(d) - 1];
      if (fav && fav.server === p.server) pick({ kind: 'project', project: fav, id: fav.id });
      return;
    }
    if (!cmd || e.altKey || e.shiftKey) return;
    // On the row ↑↓ moved to; without one, ⌘⌫ still edits the search text.
    if (e.code === 'KeyS' && highlighted) {
      e.preventDefault();
      star(highlighted);
    } else if (e.code === 'KeyE' && canEdit(highlighted)) {
      e.preventDefault();
      edit(highlighted!);
    } else if (e.key === 'Backspace' && highlighted?.kind === 'folder') {
      e.preventDefault();
      remove(highlighted);
    }
  };

  const fav = (id: string) => {
    const n = shortcutNumber(projects.projects, id);
    return n ? (mac ? `⌥⌘${n}` : `Ctrl+Alt+${n}`) : undefined;
  };
  const projectRow = (pr: Project) => {
    const it: PickerItem = { kind: 'project', project: pr, id: pr.id };
    return (
      <PickerRow key={it.id} id={it.id} icon={pr.worktree ? 'square.stack.3d.up' : 'folder'} title={pr.name}
        subtitle={[tildePath(pr.folder, home), pr.branch, pr.worktree ? 'worktree' : undefined].filter(Boolean).join(' · ')}
        shortcut={fav(pr.id)} checked={p.current?.project === pr.id} highlighted={cursor === it.id} starred={pr.starred}
        onStar={() => star(it)} onEdit={() => p.onEdit(pr)} onPick={() => pick(it)} onMenu={(e) => onMenu(e, it)} />
    );
  };

  return (
    <div class="pk" onKeyDown={onKey}>
      <div class="pk-search">
        <Icon name="magnifyingglass" class="pk-glass" />
        <TextField plain value={query} onValue={search} placeholder={tr('Search projects and folders…')} data-autofocus
          onEnter={(e) => {
            if (!highlighted) return;
            e.preventDefault();
            pick(highlighted);
          }} />
      </div>
      <div class="pk-rule" />
      <div class="pk-list" ref={listRef} role="listbox">
        {list.favs.length > 0 && (
          <>
            <div class="pk-header">{tr('Starred')}</div>
            {list.favs.map(projectRow)}
            <div class="pk-divider" />
          </>
        )}
        {list.rest.length > 0 && (
          <>
            <div class="pk-header">{tr('Projects')}</div>
            {list.rest.map(projectRow)}
            <div class="pk-divider" />
          </>
        )}
        {list.dirs.length > 0 && (
          <>
            <div class="pk-header">{tr('Recent')}</div>
            {list.dirs.map((d) => {
              const it: PickerItem = { kind: 'folder', folder: d, id: 'folder|' + d };
              return (
                <PickerRow key={it.id} id={it.id} icon="clock" title={defaultName(d)} subtitle={tildePath(d, home)}
                  checked={!p.current?.project && p.current?.folder === d && p.current?.server === p.server} highlighted={cursor === it.id} starred={false}
                  onStar={() => star(it)} onEdit={p.onEditFolder ? () => p.onEditFolder!(p.server, d) : undefined} onRemove={() => remove(it)}
                  onPick={() => pick(it)} onMenu={(e) => onMenu(e, it)} />
              );
            })}
            <div class="pk-divider" />
          </>
        )}
        {list.hidden > 0 && (
          <>
            <PickerRow icon="eye" title={tr('Show {0} hidden folders', list.hidden)} onPick={() => projects.showHiddenRecent(p.server)} />
            <div class="pk-divider" />
          </>
        )}
        {!list.favs.length && !list.rest.length && !list.dirs.length && !list.hidden && (
          <div class="pk-empty">{q ? tr('No matching projects or folders.') : tr('No projects yet. Add one below, or pick a folder.')}</div>
        )}
      </div>
      <div class="pk-rule" />
      <div class="pk-footer">
        {p.onBrowse && <PickerRow icon="folder.badge.plus" title={tr('Open Folder…')} onPick={() => p.onBrowse!(p.server)} />}
        <PickerRow icon="plus" title={tr('New Project…')} shortcut={mac ? '⌥⌘0' : 'Ctrl+Alt+0'} onPick={() => p.onNew(p.server)} />
      </div>
    </div>
  );
}

/** A row: icon, title and folder; a checkmark on the current place; on hover remove, options and star buttons; the ⌥⌘ number. */
function PickerRow(r: {
  id?: string; icon: string; title: string; subtitle?: string; shortcut?: string; checked?: boolean; highlighted?: boolean;
  starred?: boolean; onStar?: () => void; onEdit?: () => void; onRemove?: () => void; onPick: () => void; onMenu?: (e: MouseEvent) => void;
}) {
  const stop = (f: () => void) => (e: MouseEvent) => {
    e.stopPropagation();
    f();
  };
  return (
    // Focusable like the Swift row (a Button): Tab reaches it, ↩ or Space picks it (Open Folder… has no other key).
    <div class={cx('pk-row continuous', r.highlighted && 'on')} data-id={r.id} role="option" aria-selected={!!r.highlighted} tabIndex={0} onClick={r.onPick} onContextMenu={r.onMenu}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget || e.isComposing || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          r.onPick();
        }
      }}>
      <Icon name={r.icon} class="pk-icon" />
      <div class="pk-text">
        <div class="pk-title">{r.title}</div>
        {r.subtitle && <div class="pk-sub">{'\u200e' + r.subtitle + '\u200e'}</div>}
      </div>
      {r.checked && <Icon name="checkmark" class="pk-check" />}
      {r.onRemove && <IconButton icon="xmark" size={22} class="pk-hover" help={tr('Remove from Recent (⌘⌫)')} onClick={stop(r.onRemove)} />}
      {r.onEdit && <IconButton icon="slider.horizontal.3" size={22} class="pk-hover" help={tr('Project settings and new-session defaults')} onClick={stop(r.onEdit)} />}
      {r.onStar && r.starred !== undefined && (
        <IconButton icon={r.starred ? 'star.fill' : 'star'} size={22} class={cx('pk-star', !r.starred && 'pk-hover')} tint={r.starred ? 'var(--warning)' : undefined}
          help={r.starred ? tr('Unstar') : tr('Star')} onClick={stop(r.onStar)} />
      )}
      {r.shortcut && <span class="pk-key">{r.shortcut}</span>}
    </div>
  );
}
