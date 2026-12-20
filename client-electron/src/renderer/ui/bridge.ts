// The preload's API (shared/bridge.ts) for renderer code. Outside Electron
// (unit tests, the benchmark page) there is none, and `hasBridge()` is false.

import type { Bridge } from '../../shared/bridge.ts';

export function hasBridge(): boolean {
  return typeof window !== 'undefined' && !!(window as unknown as { binary?: Bridge }).binary;
}

/**
 * Puts objects on `window` for end-to-end drivers and the devtools console,
 * only where the main process allows it (never in the packaged app without
 * BINARY_ELECTRON_E2E or BINARY_ELECTRON_DEBUG).
 */
export function exposeForTests(hooks: Record<string, unknown>): void {
  if (!hasBridge() || !bridge().testHooks) return;
  Object.assign(window, hooks);
}

export function bridge(): Bridge {
  const b = typeof window !== 'undefined' ? (window as unknown as { binary?: Bridge }).binary : undefined;
  if (!b) throw new Error('no preload bridge');
  return b;
}
