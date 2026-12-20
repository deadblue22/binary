// The sidebar column: search field, the virtualized session list (a plain
// class, not a component: see list-view.ts) and the server controls.

import { useEffect, useRef, useState } from 'preact/hooks';
import { effect } from '@preact/signals';
import { tr } from '../../shared/i18n.ts';
import { list, listVersion, net, servers } from '../state/servers.ts';
import { select, selection } from '../state/navigation.ts';
import { SessionListView } from './list-view.ts';
import { Button, SearchField } from '../ui/kit.ts';
import { bridge, hasBridge } from '../ui/bridge.ts';

export let listView: SessionListView | null = null;

export function Sidebar() {
  const host = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState('');
  useEffect(() => {
    const view = new SessionListView(host.current!, list, {
      select: (ref) => select(ref),
      selected: () => selection.peek(),
      serverName: (id) => {
        const s = servers.peek().find((x) => x.view.id === id);
        return s ? s.view.name || s.info?.name || s.view.url : '';
      },
      multiServer: () => servers.peek().length > 1,
      serverStatus: (id) => {
        const st = servers.peek().find((x) => x.view.id === id)?.status;
        return st ? { kind: st.kind, message: st.kind === 'offline' ? st.message : undefined } : { kind: 'connecting' };
      },
      reconnect: (id) => void net.call.reconnect(id),
    });
    listView = view;
    // Repaint on list changes, server status changes and selection changes.
    const stop = effect(() => {
      void listVersion.value;
      void servers.value;
      void selection.value;
      view.request();
    });
    return () => {
      stop();
      listView = null;
    };
  }, []);
  return (
    <aside class="sidebar">
      <div class="titlebar drag" />
      <div class="search">
        <SearchField
          value={query}
          placeholder={tr('Search')}
          onValue={(q) => {
            setQuery(q);
            list.setQuery(q);
            listVersion.value = list.version;
          }}
        />
      </div>
      <div class="list" ref={host} />
      <div class="sidebar-footer">
        <Button kind="ghost" compact icon="plus" onClick={() => hasBridge() && void bridge().openSettings('servers', true)}>
          {tr('Add Server')}
        </Button>
      </div>
    </aside>
  );
}
