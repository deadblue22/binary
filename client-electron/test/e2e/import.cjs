// "Import Servers from the macOS App Backup…" for test/e2e/run.mjs. The
// backup of the native app's folder is a temporary one (BINARY_ELECTRON_IMPORT_DIR, written by run.mjs):
// This Mac at the sandbox's address (already here), a second sandbox binaryd
// (E2E_URL2 / E2E_TOKEN2) and an address nothing listens on. The driver
// clicks the button in Settings → Servers, answers the confirmation (native
// message boxes are replaced by a recorder here), then checks that the two
// new servers were added with the native ids, that the second one connects
// with the imported token, and that no token reached the page or the dialog.

const fs = require('node:fs');
const path = require('node:path');
const { ipcMain } = require('electron');

exports.run = async ({ evaluate, openSettings }) => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const log = (...a) => console.log('[import-e2e]', ...a);
  const native = JSON.parse(fs.readFileSync(path.join(process.env.BINARY_ELECTRON_IMPORT_DIR, 'servers.json'), 'utf8'));
  const tokens = native.map((s) => s.token);
  const [local, second, dead] = native;
  async function until(what, fn, ms = 15000) {
    const t0 = Date.now();
    for (;;) {
      const v = await fn();
      if (v) return v;
      if (Date.now() - t0 > ms) throw new Error('timed out waiting for ' + what);
      await sleep(50);
    }
  }
  const saved = () => JSON.parse(fs.readFileSync(path.join(process.env.E2E_CLIENT_DIR, 'servers.json'), 'utf8'));
  const mainServers = () => evaluate('JSON.stringify(window.__binary.servers.value.map((s) => ({ id: s.view.id, kind: s.status.kind })))').then(JSON.parse);

  // This Mac was discovered from the sandbox's server.json, under an id of its own.
  await until('This Mac online', async () => (await mainServers()).some((s) => s.kind === 'online'));
  assert(saved().length === 1 && saved()[0].id !== local.id, 'one server (This Mac) before the import');

  // Message boxes: record them and confirm.
  const boxes = [];
  ipcMain.removeHandler('ui:message-box');
  ipcMain.handle('ui:message-box', (_e, spec) => {
    boxes.push(spec);
    return { response: 0, checkboxChecked: false };
  });

  const sw = openSettings('servers');
  await until('Settings loaded', async () => !sw.webContents.isLoading() && (await sw.webContents.executeJavaScript('!!document.querySelector(".sv-empty button")')));
  const ev = (js) => sw.webContents.executeJavaScript(js);

  // The page's view of the file: names and addresses only.
  const preview = await ev('window.binary.previewNativeServers()');
  assert(preview.ok, 'preview ok');
  assert(tokens.every((t) => !JSON.stringify(preview).includes(t)), 'no token in the preview');
  assert(JSON.stringify(preview.servers.map((s) => s.present)) === JSON.stringify(['address', false, false]), 'present flags ' + JSON.stringify(preview.servers));

  // The button in the empty detail pane.
  // Shown once the main process says there is a backup.
  await until('the import button', () => ev(`[...document.querySelectorAll('.sv-empty button')].some((x) => x.textContent.includes('Import Servers from the macOS App Backup'))`));
  const clicked = await ev(`(() => { const b = [...document.querySelectorAll('.sv-empty button')].find((x) => x.textContent.includes('Import Servers from the macOS App Backup')); if (!b) return false; b.click(); return true; })()`);
  assert(clicked, 'the import button is there');
  await until('servers added', () => saved().length === 3);
  assert(boxes.length === 1, 'one confirmation, got ' + boxes.length);
  const box = boxes[0];
  log('confirmation:', box.message, '|', box.detail.replace(/\n/g, ' / '));
  assert(/Import 2 servers/.test(box.message), 'asks for two servers');
  assert(box.detail.includes(second.url) && box.detail.includes(dead.url) && box.detail.includes('already added'), 'lists names and addresses');
  assert(tokens.every((t) => !box.detail.includes(t) && !box.message.includes(t)), 'no token in the dialog');

  const list = saved();
  assert(list[1].id === second.id && list[2].id === dead.id, 'native ids kept: ' + JSON.stringify(list.map((s) => s.id)));
  assert(list[1].token === second.token && list[1].name === second.name, 'token and name copied');
  assert((fs.statSync(path.join(process.env.E2E_CLIENT_DIR, 'servers.json')).mode & 0o777) === 0o600, 'servers.json stays 0600');

  // The imported token works: the second sandbox comes online in the main window; the dead address shows offline.
  await until('imported server online', async () => (await mainServers()).find((s) => s.id === second.id)?.kind === 'online', 20000);
  await until('dead server offline', async () => (await mainServers()).find((s) => s.id === dead.id)?.kind === 'offline', 20000);
  // Selected in Settings after the import.
  await until('selected', () => ev(`!!document.querySelector('.sv-row.on')`));

  // Again: everything is here now.
  boxes.length = 0;
  await ev(`(() => { const b = [...document.querySelectorAll('button')].find((x) => x.getAttribute('aria-haspopup') === 'menu'); return !!b; })()`);
  const again = await ev('window.binary.previewNativeServers()');
  assert(again.ok && again.servers.every((s) => s.present), 'all present after the import');
  const none = await ev(`window.binary.importNativeServers(${JSON.stringify(native.map((s) => s.id))})`);
  assert(none.ok && none.added.length === 0, 'a second import adds nothing');
  assert(saved().length === 3, 'still three servers');

  // The log says it happened, without tokens.
  const logText = fs.readFileSync(path.join(process.env.E2E_CLIENT_DIR, 'logs', 'binary.log'), 'utf8');
  assert(/imported 2 server\(s\) from the macOS app backup/.test(logText), 'logged');
  assert(tokens.every((t) => !logText.includes(t)), 'no token in the log');
  sw.close();
  log('ok');
};

function assert(cond, msg) {
  if (!cond) throw new Error('assertion failed: ' + msg);
}
