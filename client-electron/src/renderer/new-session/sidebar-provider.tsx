// The project store as the sidebar sees it (state/sidebar-projects.ts):
// names and starred folders for "Ungrouped Sessions by Project", and the
// project header's Star, Edit Project… / Save as Project… and Delete. The
// editor opens over the window from here, whether or not the new-session
// screen is shown.

import { signal } from '@preact/signals';
import { provideSidebarProjects } from '../state/sidebar-projects.ts';
import { projectFolder } from '../state/session-list.ts';
import { projects } from './store.ts';
import type { Project } from './model.ts';
import { ProjectEditor } from './project-editor.tsx';
import { currentNewSession } from './new-session.tsx';

/** A project being edited from outside the new-session screen. */
export const editRequest = signal<{ project: Project; isNew: boolean } | null>(null);

const sectionProject = (server: string, folder: string) => projects.projects.find((p) => p.server === server && projectFolder(p.folder) === folder);

export function installSidebarProjects(): void {
  provideSidebarProjects({
    sidebarProjects: (server) => {
      const { names, starred } = projects.sidebarProjects(server, projectFolder);
      return { starred, names: Object.fromEntries(names) };
    },
    project: (server, folder) => {
      const p = sectionProject(server, folder);
      return p && { id: p.id, name: p.name, starred: p.starred };
    },
    setStarred: (server, folder, on) => {
      const p = sectionProject(server, folder);
      if (p) projects.setStarred(p.id, on);
      else if (on) projects.save({ ...projects.draft(server, folder), starred: true });
    },
    edit: (server, folder) => {
      const p = sectionProject(server, folder);
      editRequest.value = p ? { project: p, isNew: false } : { project: projects.draft(server, folder), isNew: true };
    },
    remove: (server, folder) => {
      const p = sectionProject(server, folder);
      if (p) projects.delete(p.id);
    },
    rememberPlace: (server, folder) => {
      const p = sectionProject(server, folder);
      projects.rememberPlace({ server, folder: p?.folder ?? folder, project: p?.id });
    },
    onChange: (fn) => projects.version.subscribe(() => fn()),
  });
}

/** The editor for a project the sidebar asked to edit. */
export function SidebarProjectEditor() {
  const req = editRequest.value;
  if (!req) return null;
  return (
    <ProjectEditor key={req.project.id} draft={req.project} isNew={req.isNew}
      onSave={(p) => {
        projects.save(p);
        const ns = currentNewSession;
        if (ns && ns.target.peek()?.project === p.id) ns.choose(p);
      }}
      onDelete={req.isNew ? undefined : () => {
        const id = req.project.id;
        const ns = currentNewSession;
        if (ns) ns.deleteProject(id);
        else projects.delete(id);
      }}
      onClose={() => (editRequest.value = null)} />
  );
}
