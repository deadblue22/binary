// Renderer entry, for the main window and (`?view=settings`) the Settings
// window: loads the appearance (theme attributes, UI language), connects to
// the network process, and renders. The whole UI is keyed on the language,
// so a switch rebuilds every view in the new language (the Swift client's
// theme carries `lang` for the same reason); the open session reconnects.

import { render } from 'preact';
import { App } from './app/app.tsx';
import { cacheSize, clearCache, list, net, servers, startServers } from './state/servers.ts';
import { provideLocalCache } from './settings/local-cache.ts';
import { select, selection } from './state/navigation.ts';
import { initAppearance, lang, registerTextSizeActions } from './state/appearance.ts';
import { initServerVisibility } from './state/server-visibility.ts';
import { runAction } from './state/actions.ts';
import * as sessionView from './session/session-view.tsx';
import * as sidebar from './sidebar/sidebar.tsx';
import { SettingsWindow } from './settings/settings.tsx';
import './settings/slots.ts';
import { prompt } from './ui/sheet.tsx';

function Root({ settings }: { settings: boolean }) {
  // Reading lang here re-renders (and the key rebuilds) everything on a language switch.
  return settings ? <SettingsWindow key={lang.value} /> : <App key={lang.value} />;
}

async function main() {
  const settings = new URLSearchParams(location.search).get('view') === 'settings';
  await Promise.all([initAppearance(), initServerVisibility()]);
  registerTextSizeActions();
  // Settings → Servers: the cache row (the network process keeps the cache).
  provideLocalCache({ size: cacheSize, clear: clearCache });
  startServers({ sessions: !settings });
  net.listen(window);
  render(<Root settings={settings} />, document.getElementById('root')!);
  // For end-to-end tests and debugging from the devtools console (no secrets here).
  Object.assign(window, {
    __binary: { list, servers, selection, select, runAction, kit: { prompt }, session: () => sessionView.current, transcript: () => sessionView.transcript, listView: () => sidebar.listView },
  });
}

void main();
