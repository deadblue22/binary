// The main window and the app around it: the selection outlives the window
// (the Swift Navigation store is app-wide), so the main process keeps the
// last one and a reopened window starts there; a clicked notification
// selects its session (Notifier: `nav.selection = …`).

import { effect } from '@preact/signals';
import { select, selection } from '../state/navigation.ts';
import { bridge, hasBridge } from '../ui/bridge.ts';

export async function followShell(): Promise<void> {
  if (!hasBridge()) return;
  const b = bridge();
  b.onSelect((ref) => select({ server: ref.server, session: ref.session }));
  const first = await b.initialSelection();
  if (first && !selection.peek()) select({ server: first.server, session: first.session });
  effect(() => {
    const ref = selection.value;
    b.reportSelection(ref ? { server: ref.server, session: ref.session } : null);
  });
}
