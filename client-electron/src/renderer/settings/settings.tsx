// The Settings window's page (Views/SettingsView.swift): a toolbar of tabs
// (Appearance, Sidebar, Servers, Agents, Shortcuts) over the selected tab, fixed at
// 700×600 by the main process. Rebuilt when the language changes. Other
// packages fill the Agents and Shortcuts tabs with registerSettingsTab(),
// from a module imported in settings/slots.ts.

import { signal } from '@preact/signals';
import type { ComponentChildren } from 'preact';
import { useEffect } from 'preact/hooks';
import { tr } from '../../shared/i18n.ts';
import type { SettingsTab } from '../../shared/bridge.ts';
import { lang } from '../state/appearance.ts';
import { bridge, hasBridge } from '../ui/bridge.ts';
import { Icon } from '../ui/icon.tsx';
import { cx } from '../ui/controls.tsx';
import { AppearanceSettings } from './appearance-tab.tsx';
import { SidebarSettings } from './sidebar-tab.tsx';
import { ServersSettings, adding } from './servers-tab.tsx';

export interface SettingsTabDef {
  id: string;
  /** Called at render, so it follows the language. */
  title: () => string;
  /** SF Symbol name. */
  icon: string;
  /** Position: appearance 10, sidebar 15, servers 20, agents 30, shortcuts 40. */
  order: number;
  render: () => ComponentChildren;
}

const tabs = signal<SettingsTabDef[]>([]);

/** Adds (or replaces, by id) a Settings tab. */
export function registerSettingsTab(def: SettingsTabDef): void {
  tabs.value = [...tabs.peek().filter((t) => t.id !== def.id), def].sort((a, b) => a.order - b.order);
}

function Pending({ what }: { what: string }) {
  return <div class="settings-pending">{what}</div>;
}

// Built in, and the two mount points other packages replace.
registerSettingsTab({ id: 'appearance', title: () => tr('Appearance'), icon: 'paintpalette', order: 10, render: () => <AppearanceSettings /> });
registerSettingsTab({ id: 'sidebar', title: () => tr('Sidebar'), icon: 'sidebar.left', order: 15, render: () => <SidebarSettings /> });
registerSettingsTab({ id: 'servers', title: () => tr('Servers'), icon: 'server.rack', order: 20, render: () => <ServersSettings /> });
registerSettingsTab({ id: 'agents', title: () => tr('Agents'), icon: 'cpu', order: 30, render: () => <Pending what={tr('Agents')} /> });
registerSettingsTab({ id: 'shortcuts', title: () => tr('Shortcuts'), icon: 'keyboard', order: 40, render: () => <Pending what={tr('Shortcuts')} /> });

export const settingsTab = signal<string>('appearance');

/** Shows a tab (the main process asks for it when ⌘, or "Add Server" opens Settings on one). */
export function showSettingsTab(tab: string, addServer = false): void {
  settingsTab.value = tab;
  if (addServer) adding.value = true;
}

export function SettingsWindow() {
  useEffect(() => {
    const q = new URLSearchParams(location.search);
    if (q.get('tab')) showSettingsTab(q.get('tab')!, q.get('add') === '1');
    if (!hasBridge()) return;
    return bridge().onSettingsTab((tab: SettingsTab, add: boolean) => showSettingsTab(tab, add));
  }, []);
  const all = tabs.value;
  const cur = all.find((t) => t.id === settingsTab.value) ?? all[0];
  useEffect(() => {
    document.title = cur.title();
  }, [cur, lang.value]);
  return (
    // Keyed on the language: every tab is rebuilt when it changes (`.id(appearance.language)`).
    <div class="settings" key={lang.value}>
      <nav class="settings-tabs" role="tablist">
        {all.map((t) => (
          <button type="button" role="tab" aria-selected={t.id === cur.id} class={cx('settings-tab continuous', t.id === cur.id && 'on')} onClick={() => (settingsTab.value = t.id)}>
            <Icon name={t.icon} />
            <span>{t.title()}</span>
          </button>
        ))}
      </nav>
      <div class="settings-body" role="tabpanel">{cur.render()}</div>
    </div>
  );
}
