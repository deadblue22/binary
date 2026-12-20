// The window: sidebar | divider | detail, as in the Swift client's ContentView.

import { useState } from 'preact/hooks';
import { Sidebar } from '../sidebar/sidebar.tsx';
import { SessionView } from '../session/session-view.tsx';
import { AddServerDialog } from '../settings/add-server.tsx';

const MIN = 220;
const MAX = 480;

export function App() {
  const [width, setWidth] = useState(() => Number(localStorage.getItem('sidebarWidth')) || 300);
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
  return (
    <div class="app" style={{ '--sidebar-w': width + 'px' }}>
      <Sidebar />
      <div class="divider" onPointerDown={drag} />
      <SessionView />
      <AddServerDialog />
    </div>
  );
}
