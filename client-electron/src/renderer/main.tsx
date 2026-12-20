// Renderer entry: connects to the network process, loads the UI language
// table, and renders the window.

import { render } from 'preact';
import { setTranslations } from '../shared/i18n.ts';
import { App } from './app/app.tsx';
import { list, net, servers, startServers } from './state/servers.ts';
import { select, selection } from './state/navigation.ts';
import * as sessionView from './session/session-view.tsx';
import * as sidebar from './sidebar/sidebar.tsx';

async function main() {
  // Chinese UI later comes from a setting; the table ships with the app (zh-Hans.json).
  if (new URLSearchParams(location.search).get('lang') === 'zh') {
    setTranslations(await (await fetch('./zh-Hans.json')).json());
  }
  startServers();
  net.listen(window);
  render(<App />, document.getElementById('root')!);
  // For end-to-end tests and debugging from the devtools console (no secrets here).
  Object.assign(window, {
    __binary: { list, servers, selection, select, session: () => sessionView.current, transcript: () => sessionView.transcript, listView: () => sidebar.listView },
  });
}

void main();
