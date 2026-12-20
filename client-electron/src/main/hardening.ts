// What the app allows beyond normal use is decided when it is built
// (src/build-flags.d.ts), never at run time:
// - The bundle `make electron` produces (__BINARY_TEST_BUILD__ false) has no
//   devtools, no test hooks on `window`, no end-to-end driver loader, and
//   ends when started with one of Chromium's remote debugging switches. With
//   its fuses (no ELECTRON_RUN_AS_NODE, NODE_OPTIONS, --inspect or SIGUSR1
//   inspector) nothing outside the app can run code in its main or network process.
// - A development or test build (`electron .` after `node build.mjs`, or the
//   test bundle `PACKAGE_TEST=1`) keeps all of that for development and tests.

export const DEBUG_SWITCHES = ['remote-debugging-port', 'remote-debugging-pipe', 'remote-debugging-address', 'remote-allow-origins'];

/** A debugging switch the app was started with and must not run with, or undefined. */
export function refusedSwitch(testBuild: boolean, hasSwitch: (name: string) => boolean): string | undefined {
  if (testBuild) return undefined;
  return DEBUG_SWITCHES.find((s) => hasSwitch(s));
}
