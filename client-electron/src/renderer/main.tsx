// Renderer entry, for the main window and (`?view=settings`) the Settings
// window: loads the appearance (theme attributes, UI language), connects to
// the network process, and renders. The whole UI is keyed on the language,
// so a switch rebuilds every view in the new language (the Swift client's
// theme carries `lang` for the same reason); the open session reconnects.

import { render } from 'preact';
import { App } from './app/app.tsx';
import { cacheSize, clearCache, list, net, scheduleList, servers, startServers } from './state/servers.ts';
import { provideLocalCache } from './settings/local-cache.ts';
import { jump, newSession, select, selection } from './state/navigation.ts';
import { initAppearance, lang, registerPerformanceHudAction, registerTextSizeActions } from './state/appearance.ts';
import { initServerVisibility } from './state/server-visibility.ts';
import { registerAction, runAction } from './state/actions.ts';
import { bridge, exposeForTests, hasBridge } from './ui/bridge.ts';
import * as sessionView from './session/session-view.tsx';
import * as sidebar from './sidebar/sidebar.tsx';
import * as sidebarCtl from './sidebar/controller.ts';
import { menuFor } from './sidebar/menus.ts';
import { initSidebarState } from './sidebar/controller.ts';
import { SettingsWindow } from './settings/settings.tsx';
import './settings/slots.ts';
import { prompt } from './ui/sheet.tsx';
import { initShortcuts } from './state/shortcuts.ts';
import { dispatched, installShortcuts } from './app/shortcuts.ts';
import { installFlush } from './app/lifecycle.ts';
import { followShell } from './app/shell.ts';
import { startProjects } from './new-session/store.ts';
import { installSidebarProjects } from './new-session/sidebar-provider.tsx';
import { currentNewSession } from './new-session/new-session.tsx';
import { installInspector } from './inspector/install.ts';
import { inspectorDebug } from './inspector/debug.ts';
import { installCodeCopy } from './transcript/tools/copy-code.ts';
import { installGitHubReferences } from './github/slot.tsx';

function Root({ settings }: { settings: boolean }) {
  // Reading lang here re-renders (and the key rebuilds) everything on a language switch.
  return settings ? <SettingsWindow key={lang.value} /> : <App key={lang.value} />;
}

async function main() {
  const settings = new URLSearchParams(location.search).get('view') === 'settings';
  document.documentElement.dataset.platform = hasBridge() ? bridge().platform : '';
  await Promise.all([initAppearance(), initServerVisibility(), initShortcuts(), settings ? undefined : initSidebarState()]);
  registerTextSizeActions();
  registerPerformanceHudAction();
  // Keys for the configurable shortcuts; the main window runs them, Settings forwards them there.
  installShortcuts({ main: !settings });
  installFlush();
  // Settings → Servers: the cache row (the network process keeps the cache).
  provideLocalCache({ size: cacheSize, clear: clearCache });
  startServers({ sessions: !settings });
  // Projects (and, in the main window, their sync through the servers' layouts) before the port brings the layouts.
  void startProjects({ sync: !settings });
  if (!settings) installSidebarProjects();
  // The usage footer, plan usage from the servers, and the inspector's stores.
  if (!settings) installInspector();
  // The inspector's GitHub references card.
  if (!settings) installGitHubReferences();
  net.listen(window);
  // Copy on Markdown code blocks, wherever they show.
  installCodeCopy();
  render(<Root settings={settings} />, document.getElementById('root')!);
  // The main window starts on the last selection and follows notification clicks.
  if (!settings) void followShell();
  // For end-to-end tests and debugging from the devtools console (no secrets here).
  if (__BINARY_TEST_BUILD__) exposeForTests({
    __binary: { list, servers, selection, select, runAction, registerAction, dispatched, kit: { prompt }, session: () => sessionView.current, transcript: () => sessionView.transcript, pane: () => sessionView.pane, listView: () => sidebar.listView, sidebar: { ...sidebarCtl, menuFor, organizer: list.org, jump }, newSession: () => currentNewSession, startNewSession: newSession, inspector: inspectorDebug, scheduleList },
  });
}

void main();
