// Constants build.mjs puts into the bundles (esbuild `define`). They are
// fixed when the app is built: nothing at run time (an environment variable,
// a switch, a file) can change them.

/**
 * true in a build for development and tests (`node build.mjs`, the test
 * bundle `PACKAGE_TEST=1`): devtools, the page's `window.__binary…` hooks and
 * end-to-end drivers (BINARY_ELECTRON_E2E). false in the bundle `make
 * electron` produces, where that code is not even present (dead-code
 * eliminated; test/production-bundle.test.ts checks the archive).
 */
declare const __BINARY_TEST_BUILD__: boolean;

/** The app's name, which also names its default settings folder: "Binary Electron", or "Binary Electron Test" for the test bundle. */
declare const __BINARY_APP_NAME__: string;
