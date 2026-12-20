// What the sidebar needs from saved projects (Stores/ProjectStore.swift):
// starred folders and names for "Ungrouped Sessions by Project", and the
// project header's Star / Edit / Save / Delete. The projects package
// provides it with provideSidebarProjects(); until then sections are named
// by folder, nothing is starred, and the project-only menu items are left out.

export interface SavedProject {
  id: string;
  name: string;
  starred: boolean;
}

export interface SidebarProjectsProvider {
  /** Per server: starred folders (in the order they were starred) and saved names, keyed by project folder (session-list.ts projectFolder). */
  sidebarProjects(server: string): { starred: string[]; names: Record<string, string> };
  /** The saved project a section stands for. */
  project(server: string, folder: string): SavedProject | undefined;
  /** Stars or unstars a section; starring a folder that isn't a project saves it as one. */
  setStarred(server: string, folder: string, on: boolean): void;
  /** Opens the project editor: Edit Project… for a saved one, Save as Project… for a folder. */
  edit(server: string, folder: string): void;
  /** Deletes the saved project (the sidebar has asked for confirmation). */
  remove(server: string, folder: string): void;
  /** A starred project with no sessions: where the next new session starts. */
  rememberPlace(server: string, folder: string): void;
  /** Called when any of the above changes. */
  onChange(fn: () => void): () => void;
}

let provider: SidebarProjectsProvider | null = null;
const listeners = new Set<() => void>();
let off: (() => void) | null = null;

export function provideSidebarProjects(p: SidebarProjectsProvider | null): void {
  off?.();
  provider = p;
  off = p ? p.onChange(() => listeners.forEach((fn) => fn())) : null;
  listeners.forEach((fn) => fn());
}

export function sidebarProjects(): SidebarProjectsProvider | null {
  return provider;
}

export function onSidebarProjects(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
