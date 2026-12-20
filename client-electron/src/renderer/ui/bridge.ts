// The preload's API (shared/bridge.ts) for renderer code. Outside Electron
// (unit tests, the benchmark page) there is none, and `hasBridge()` is false.

import type { Bridge } from '../../shared/bridge.ts';

export function hasBridge(): boolean {
  return typeof window !== 'undefined' && !!(window as unknown as { binary?: Bridge }).binary;
}

export function bridge(): Bridge {
  const b = typeof window !== 'undefined' ? (window as unknown as { binary?: Bridge }).binary : undefined;
  if (!b) throw new Error('no preload bridge');
  return b;
}
