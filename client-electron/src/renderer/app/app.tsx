// The window: sidebar | divider | detail, as in the Swift client's ContentView,
// with the window-level actions: Toggle Sidebar (⌘B, the toolbar button),
// Previous / Next session (⌥⌘↑ / ⌥⌘↓), New Session (⌘N) and Session Info
// (⌥⌘I, the inspector setting). Views elsewhere register their own actions
// (state/actions.ts); the menus enable an item once its action is there.

import { signal } from '@preact/signals';
import { useEffect, useState } from 'preact/hooks';
import { tr } from '../../shared/i18n.ts';
import { Sidebar } from '../sidebar/sidebar.tsx';
import * as sidebar from '../sidebar/sidebar.tsx';
import { SessionView } from '../session/session-view.tsx';
import { InspectorColumn } from '../inspector/inspector.tsx';
import { registerAction, withShortcut } from '../state/actions.ts';
import { appearance, setAppearance } from '../state/appearance.ts';
import { draft, newSession, selection } from '../state/navigation.ts';
import { CopyNotice } from '../ui/copy.tsx';
import { IconButton } from '../ui/kit.ts';

/** Sidebar width (Swift @AppStorage("sidebarWidth")): 320 by default, 240–520. */
const MIN = 240;
const MAX = 520;

/** Whether the sidebar shows (Swift @AppStorage("showSidebar"), default on). */
export const showSidebar = signal(localStorage.getItem('showSidebar') !== 'false');

export function toggleSidebar(): void {
  showSidebar.value = !showSidebar.value;
  localStorage.setItem('showSidebar', String(showSidebar.value));
}

/** Moves the selection up or down the sidebar and scrolls its row into view (Navigation.step): the sidebar's model steps over its rows, subagent rows included. */
export function step(d: 1 | -1): void {
  sidebar.stepSelection(d);
}

/** The window-level actions; returns the function that removes them. */
export function registerWindowActions(): () => void {
  const offs = [
    registerAction('toggleSidebar', { run: toggleSidebar }),
    registerAction('previousSession', { run: () => step(-1) }),
    registerAction('nextSession', { run: () => step(1) }),
    registerAction('newSession', { run: () => newSession() }),
    // The inspector (the info panel) shows the setting; only with a session open.
    registerAction('sessionInfo', {
      run: () => setAppearance({ inspector: !appearance.peek().inspector }),
      enabled: () => !!selection.value && !draft.value,
    }),
  ];
  return () => offs.forEach((f) => f());
}

export function App() {
  const [width, setWidth] = useState(() => Math.max(MIN, Math.min(MAX, Number(localStorage.getItem('sidebarWidth')) || 320)));
  useEffect(() => registerWindowActions(), []);
  const drag = (e: PointerEvent) => {
    const el = e.currentTarget as HTMLElement;
    el.setPointerCapture(e.pointerId);
    const move = (ev: PointerEvent) => setWidth(Math.max(MIN, Math.min(MAX, ev.clientX)));
    const up = (ev: PointerEvent) => {
      el.releasePointerCapture(ev.pointerId);
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
      localStorage.setItem('sidebarWidth', String(Math.max(MIN, Math.min(MAX, ev.clientX))));
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
  };
  const shown = showSidebar.value;
  return (
    <div class={'app' + (shown ? '' : ' no-sidebar')} style={{ '--sidebar-w': width + 'px' }}>
      <IconButton
        icon="sidebar.left"
        class="sidebar-toggle no-drag"
        size={26}
        help={withShortcut(tr('Show or hide the sidebar'), 'toggleSidebar')}
        aria-label={tr('Toggle Sidebar')}
        onClick={toggleSidebar}
      />
      <Sidebar />
      <div class="divider" onPointerDown={drag} />
      <SessionView />
      <InspectorColumn />
      <CopyNotice />
    </div>
  );
}
