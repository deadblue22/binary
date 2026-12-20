// Create or edit a project (ProjectViews.swift ProjectEditor), a sheet 580
// wide: name, server (with more than one), folder with Browse… and a git
// lookup 250 ms after typing stops, branch and worktree (off outside a
// repository, with a note), the new-session defaults, and environment
// variables (invalid names block Save). Delete asks first; ⌘↩ saves; Esc
// closes.

import type { ComponentChildren } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { tr } from '../../shared/i18n.ts';
import type { GitInfo } from '../../shared/wire.ts';
import { net, servers } from '../state/servers.ts';
import { Button, Checkbox, Chevron, confirm, Icon, IconButton, Picker, Sheet, showMenu, Spinner, TextField } from '../ui/kit.ts';
import { ControlLabel } from '../composer/controls.tsx';
import { badEnvKeys, defaultName, newId, providerOf, startConfigOf, type Project } from './model.ts';
import { gitNote, pickerBranches } from './start.ts';
import { DirectoryBrowser } from './directory-browser.tsx';
import { AgentDefaults } from './agents.tsx';
import { displayName } from './names.ts';

/** The git lookup waits this long after the folder was last typed. */
export const GIT_DEBOUNCE = 250;

export function ProjectEditor({ draft: initial, isNew, onSave, onDelete, onClose }: {
  draft: Project; isNew: boolean; onSave: (p: Project) => void; onDelete?: () => void; onClose: () => void;
}) {
  const [draft, setDraft] = useState<Project>(initial);
  const [git, setGit] = useState<GitInfo | null>(null);
  const [checking, setChecking] = useState(false);
  const [browsing, setBrowsing] = useState(false);
  const [showEnv, setShowEnv] = useState(false);
  const all = servers.value;
  const conn = all.find((s) => s.view.id === draft.server);
  const bad = badEnvKeys(draft.env);
  const canSave = !!draft.name.trim() && !!draft.folder.trim() && !bad.length;
  const isRepo = git?.isRepo === true;
  const set = (patch: Partial<Project>) => setDraft((d) => ({ ...d, ...patch }));

  // The folder's repository, once typing stops.
  useEffect(() => {
    const folder = draft.folder.trim();
    if (!folder || !conn) {
      setGit(null);
      return;
    }
    let live = true;
    const t = setTimeout(async () => {
      setChecking(true);
      let info: GitInfo | null = null;
      try {
        info = await net.call.gitInfo(draft.server, folder);
      } catch {}
      if (!live) return;
      setChecking(false);
      setGit(info);
      if (info && !info.isRepo) setDraft((d) => ({ ...d, worktree: false, branch: undefined }));
    }, GIT_DEBOUNCE);
    return () => {
      live = false;
      clearTimeout(t);
      setChecking(false);
    };
  }, [draft.server, draft.folder]);

  const save = () => {
    if (!canSave) return;
    onSave({ ...draft, name: draft.name.trim(), folder: draft.folder.trim(), env: draft.env.filter((v) => v.key !== '') });
    onClose();
  };
  const del = async () => {
    const ok = await confirm({ message: tr('Delete this project?'), detail: tr('Only the saved project is removed; the folder and its sessions stay.'), confirm: tr('Delete'), destructive: true });
    if (!ok) return;
    onDelete?.();
    onClose();
  };
  const note = gitNote({ git, folder: draft.folder, branch: draft.branch, worktree: draft.worktree, agent: providerOf(startConfigOf(draft)) });

  return (
    <Sheet open onCancel={onClose} onDefault={save} commandEnterOnly width={580} class="pe">
      <div class="pe-head">
        <div class="pe-title">{isNew ? tr('New Project') : tr('Edit Project')}</div>
        <IconButton icon="xmark" size={26} help={tr('Cancel')} onClick={onClose} />
      </div>
      <Labeled title={tr('Name')}>
        <TextField value={draft.name} onValue={(name) => set({ name })} placeholder={tr('e.g. my-app')} data-autofocus />
      </Labeled>
      {all.length > 1 && (
        <Labeled title={tr('Server')}>
          <Picker value={draft.server} label={tr('Server')} options={all.map((s) => ({ value: s.view.id, label: displayName(s) }))} onChange={(server) => set({ server })} class="pe-server" />
        </Labeled>
      )}
      <div class="pe-group">
        <div class="pe-row-head">
          <span class="pe-label">{tr('Folder')}</span>
          <Button compact icon="folder.badge.plus" disabled={conn?.status.kind !== 'online'} onClick={() => setBrowsing(true)}>{tr('Browse…')}</Button>
        </div>
        <div class="pe-folder continuous">
          <Icon name="folder" class="pe-folder-icon" />
          <TextField plain class="pe-path" value={draft.folder} onValue={(folder) => set({ folder })} placeholder="/path/to/project" />
          {checking && <Spinner mini />}
          <span class={isRepo ? '' : 'pe-off'}>
            <ControlLabel icon="arrow.triangle.branch" text={draft.branch ?? git?.current ?? tr('Branch')} class="pe-branch"
              onClick={async (e) => {
                if (!isRepo) return;
                const cur = draft.branch ?? '';
                const items = [
                  { id: '\u0000', label: tr('Current') + (git?.current ? ` (${git.current})` : ''), checked: cur === '' },
                  ...pickerBranches(git, draft.branch).map((b) => ({ id: b, label: b, checked: cur === b })),
                ];
                const id = await showMenu(items, e.currentTarget as HTMLElement);
                if (id !== null) set({ branch: id === '\u0000' ? undefined : id });
              }} />
          </span>
          <Checkbox checked={draft.worktree} disabled={!isRepo} label="Worktree" help={tr('Start each session in its own worktree')} onChange={(worktree) => set({ worktree })} />
        </div>
        {note && <div class={note.warning ? 'pe-note warn' : 'pe-note'}>{note.text}</div>}
      </div>
      <div class="pe-group">
        <span class="pe-label">{tr('New sessions')}</span>
        <div class="pe-card continuous">{conn && <AgentDefaults info={conn.info} project={draft} onChange={setDraft} />}</div>
        <div class="pe-note">{tr('Each new session here starts with these, and starting one with other settings updates them.')}</div>
      </div>
      <div class="pe-card pe-env continuous">
        <button type="button" class="pe-env-head" aria-expanded={showEnv} onClick={() => setShowEnv(!showEnv)}>
          <span class="pe-env-text">
            <span class="pe-label">{tr('Environment variables')}</span>
            <span class="pe-env-count">{draft.env.length ? tr('{0} variables', draft.env.length) : tr('None for this project')}</span>
          </span>
          <Chevron expanded={showEnv} />
        </button>
        {showEnv && (
          <div class="pe-env-body">
            {draft.env.map((v) => (
              <div class="pe-env-row" key={v.id}>
                <TextField class={!v.key || /^[A-Za-z_][A-Za-z0-9_]*$/.test(v.key) ? 'pe-env-key' : 'pe-env-key bad'} value={v.key} placeholder="NAME"
                  onValue={(key) => set({ env: draft.env.map((x) => (x.id === v.id ? { ...x, key } : x)) })} />
                <span class="pe-eq">=</span>
                <TextField class="pe-env-value" value={v.value} placeholder={tr('value')} onValue={(value) => set({ env: draft.env.map((x) => (x.id === v.id ? { ...x, value } : x)) })} />
                <IconButton icon="minus.circle" size={24} help={tr('Remove')} onClick={() => set({ env: draft.env.filter((x) => x.id !== v.id) })} />
              </div>
            ))}
            {bad.length > 0 && <div class="pe-note danger">{tr("Names use letters, digits and _, and can't start with a digit: {0}", bad.join(tr(', ')))}</div>}
            <Button compact icon="plus" class="pe-add" onClick={() => set({ env: [...draft.env, { id: newId(), key: '', value: '' }] })}>{tr('Add Variable')}</Button>
          </div>
        )}
      </div>
      <div class="pe-rule" />
      <div class="pe-foot">
        {!isNew && onDelete && <button type="button" class="pe-delete" onClick={() => void del()}>{tr('Delete Project')}</button>}
        <span class="pe-gap" />
        <Button onClick={onClose}>{tr('Cancel')}</Button>
        <Button kind="primary" disabled={!canSave} help="⌘↩" onClick={save}>{tr('Save')}</Button>
      </div>
      {browsing && conn && (
        <DirectoryBrowser server={draft.server} initial={draft.folder || '~'} onClose={() => setBrowsing(false)}
          onPick={(path) => setDraft((d) => ({ ...d, folder: path, name: d.name || defaultName(path) }))} />
      )}
    </Sheet>
  );
}

function Labeled({ title, children }: { title: string; children: ComponentChildren }) {
  return (
    <div class="pe-group">
      <span class="pe-label">{title}</span>
      {children}
    </div>
  );
}
