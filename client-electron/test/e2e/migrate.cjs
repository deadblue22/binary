// The first launch's settings migration (src/main/migrate.ts) in the running
// app, for test/e2e/run.mjs. run.mjs makes a temporary Application Support
// (BINARY_ELECTRON_APP_DATA, a test-build-only variable) holding a made-up
// native app folder and a made-up Electron folder, both naming the sandbox,
// and starts the app without BINARY_ELECTRON_DIR. By the time this runs, the
// app has migrated: the driver checks that its settings folder (and
// Chromium's userData) is the new one, the Electron folder's server list and
// drafts are what the app loaded, the native folder is a dated backup, the
// log says what happened, nothing was left under the old name, and the
// Servers settings offer the import from the backup.

const fs = require('node:fs');
const path = require('node:path');

exports.run = async ({ evaluate, app, openSettings, shell }) => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const log = (...a) => console.log('[migrate-e2e]', ...a);
  const appData = process.env.E2E_APP_DATA;
  const name = process.env.E2E_APP_NAME;
  const legacy = process.env.E2E_LEGACY_NAME;
  const dir = path.join(appData, name);
  async function until(what, fn, ms = 15000) {
    const t0 = Date.now();
    for (;;) {
      const v = await fn();
      if (v) return v;
      if (Date.now() - t0 > ms) throw new Error('timed out waiting for ' + what);
      await sleep(50);
    }
  }

  assert(shell.dir === dir, `settings folder ${shell.dir}, want ${dir}`);
  assert(app.getPath('userData') === dir, 'Chromium\'s userData is the migrated folder: ' + app.getPath('userData'));
  assert(app.getName() === name, 'app name ' + app.getName());
  const names = fs.readdirSync(appData).sort();
  log('Application Support now holds:', names.join(' | '));
  const backups = names.filter((n) => /^.+ \(macOS app backup \d{4}-\d{2}-\d{2}\)$/.test(n));
  assert(backups.length === 1 && names.length === 2 && names.includes(name), 'the new folder and one backup, nothing else: ' + names.join(', '));
  assert(!fs.existsSync(path.join(appData, legacy)), 'nothing under the old name');
  const backup = path.join(appData, backups[0]);

  // The marker, and the Electron data in place.
  const marker = JSON.parse(fs.readFileSync(path.join(dir, 'client.json'), 'utf8'));
  log('marker:', JSON.stringify(marker));
  assert(marker.app === 'electron' && marker.migratedFrom === legacy, 'marker');
  const servers = JSON.parse(fs.readFileSync(path.join(dir, 'servers.json'), 'utf8'));
  assert(servers.length === 1 && servers[0].id === 'E2E-ELECTRON-SERVER', 'the Electron folder\'s servers: ' + JSON.stringify(servers.map((s) => s.id)));
  assert(fs.readFileSync(path.join(dir, 'drafts.json'), 'utf8').includes('draft from Binary Electron'), 'drafts moved');
  // The native data, untouched, in the backup.
  const native = JSON.parse(fs.readFileSync(path.join(backup, 'servers.json'), 'utf8'));
  assert(native[0].id === 'E2E-NATIVE-SERVER' && fs.existsSync(path.join(backup, 'appearance.json')), 'the native folder is the backup');
  assert(!fs.existsSync(path.join(backup, 'client.json')), 'no marker in the backup');

  // The app runs on the moved list: the server comes online in the main window.
  await until('the moved server online', () => evaluate(`window.__binary.servers.value.some((s) => s.view.id === 'E2E-ELECTRON-SERVER' && s.status.kind === 'online')`), 20000);

  // The log: the migration lines, in the moved folder's logs (beside the old log file).
  const logFile = path.join(dir, 'logs', 'binary.log');
  const text = fs.readFileSync(logFile, 'utf8');
  assert(text.includes(`settings: renamed the macOS app's "${name}" folder to "${backups[0]}"`) && text.includes(`settings: moved "${legacy}" to "${name}"`), 'logged:\n' + text.split('\n').slice(0, 5).join('\n'));
  assert(fs.existsSync(path.join(dir, 'logs', 'binary-electron.log')), 'the old log file moved with the folder');

  // Settings → Servers: the import reads the backup.
  const sw = openSettings('servers');
  await until('Settings loaded', async () => !sw.webContents.isLoading() && (await sw.webContents.executeJavaScript('!!window.binary')));
  const ev = (js) => sw.webContents.executeJavaScript(js);
  assert((await ev('window.binary.hasNativeBackup()')) === true, 'a backup to import from');
  const preview = await ev('window.binary.previewNativeServers()');
  assert(preview.ok && preview.file === path.join(backup, 'servers.json'), 'preview reads the backup: ' + JSON.stringify(preview.file));
  assert(preview.servers.length === 1 && preview.servers[0].present === 'address', 'the native server is already here by address');
  await until('the menu button', () => ev(`!!document.querySelector('.sv-bar [aria-haspopup="menu"]')`));
  sw.close();
  log('ok');
};

function assert(cond, msg) {
  if (!cond) throw new Error('assertion failed: ' + msg);
}
