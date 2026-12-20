// What a packaged app allows beyond normal use. Run from source (`electron .`)
// everything stays open for development. The packaged app (scripts/package-mac.mjs,
// which also sets Electron's fuses: no ELECTRON_RUN_AS_NODE, no NODE_OPTIONS,
// no --inspect or SIGUSR1 inspector) also:
// - opens no devtools and puts no test hooks on `window`, unless
//   BINARY_ELECTRON_E2E (an end-to-end driver) or BINARY_ELECTRON_DEBUG=1 is set;
// - refuses Chromium's remote debugging switches without BINARY_ELECTRON_DEBUG=1,
//   so another local process cannot start it with a debugging port.

export interface HardeningInput {
  packaged: boolean;
  env: NodeJS.ProcessEnv;
  /** Whether Chromium got a command-line switch. */
  hasSwitch(name: string): boolean;
}

export const DEBUG_SWITCHES = ['remote-debugging-port', 'remote-debugging-pipe', 'remote-debugging-address', 'remote-allow-origins'];

/** Devtools and the page's test hooks (preload: `testHooks`). */
export function testHooksAllowed(i: Pick<HardeningInput, 'packaged' | 'env'>): boolean {
  return !i.packaged || !!i.env.BINARY_ELECTRON_E2E || i.env.BINARY_ELECTRON_DEBUG === '1';
}

/** A debugging switch the packaged app was started with and must not run with, or undefined. */
export function refusedSwitch(i: HardeningInput): string | undefined {
  if (!i.packaged || i.env.BINARY_ELECTRON_DEBUG === '1') return undefined;
  return DEBUG_SWITCHES.find((s) => i.hasSwitch(s));
}

/** The argument the preload reads to set `testHooks`. */
export const TEST_HOOKS_ARG = '--binary-test-hooks';
