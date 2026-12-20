// The preload's API (shared/bridge.ts) for renderer code. Outside Electron
// (unit tests, the benchmark page) there is none, and `hasBridge()` is false.

import type { Bridge } from '../../shared/bridge.ts';

export function hasBridge(): boolean {
  return typeof window !== 'undefined' && !!(window as unknown as { binary?: Bridge }).binary;
}

/**
 * Puts objects on `window` for end-to-end drivers and the devtools console:
 * development and test builds only. Call it inside `if (__BINARY_TEST_BUILD__)`
 * so the production bundle holds neither the call nor the hooks' names
 * (src/build-flags.d.ts; test/production-bundle.test.ts checks).
 */
export function exposeForTests(hooks: Record<string, unknown>): void {
  if (__BINARY_TEST_BUILD__ && hasBridge() && bridge().testHooks) Object.assign(window, hooks);
}

export function bridge(): Bridge {
  const b = typeof window !== 'undefined' ? (window as unknown as { binary?: Bridge }).binary : undefined;
  if (!b) throw new Error('no preload bridge');
  return b;
}
