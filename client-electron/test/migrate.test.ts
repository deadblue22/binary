// The settings folder's first-launch migration (src/main/migrate.ts), on
// temporary folders only: every branch, a stop before each step followed by
// another launch, two launches at once, the marker, the backup names, the
// running-app check and the BINARY_ELECTRON_DIR override.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { backupName, hasMarker, latestBackup, MARKER, migrateSettings, migrationPending, runningBlockers } from '../src/main/migrate.ts';
import { settingsDir } from '../src/main/paths.ts';

const NOW = new Date(2026, 11, 21, 10, 30);
const BACKUP = 'Binary (macOS app backup 2026-12-21)';

function root(): string {
  return mkdtempSync(join(tmpdir(), 'be-migrate-'));
}

/** The native app's folder as it leaves it: servers with tokens, appearance, sidebar, a cache. */
function nativeFolder(dir: string): void {
  mkdirSync(join(dir, 'cache'), { recursive: true });
  writeFileSync(join(dir, 'servers.json'), JSON.stringify([{ id: 'N1', name: 'native', url: 'http://127.0.0.1:7350', token: 'native-token' }]), { mode: 0o600 });
  writeFileSync(join(dir, 'appearance.json'), '{"style":"primary"}');
  writeFileSync(join(dir, 'cache', 'sessions.json'), '[]');
}

/** The Electron app's folder: servers, sidebar, drafts, logs, Chromium's profile files. */
function electronFolder(dir: string): void {
  mkdirSync(join(dir, 'logs'), { recursive: true });
  mkdirSync(join(dir, 'Local Storage'), { recursive: true });
  writeFileSync(join(dir, 'servers.json'), JSON.stringify([{ id: 'E1', name: 'electron', url: 'http://100.64.0.2:7350', token: 'electron-token', local: false }]), { mode: 0o600 });
  writeFileSync(join(dir, 'sidebar.json'), '{"pinned":{}}');
  writeFileSync(join(dir, 'drafts.json'), '{"s":"draft"}', { mode: 0o600 });
  writeFileSync(join(dir, 'logs', 'binary-electron.log'), 'old log\n');
}

const read = (p: string) => readFileSync(p, 'utf8');
const migrate = (appData: string, extra: Partial<Parameters<typeof migrateSettings>[0]> = {}) =>
  migrateSettings({ appData, name: 'Binary', version: '0.1.0', now: () => NOW, ...extra });

test('both folders: the native one becomes a dated backup, Binary Electron becomes Binary with the marker', () => {
  const r = root();
  try {
    nativeFolder(join(r, 'Binary'));
    electronFolder(join(r, 'Binary Electron'));
    assert.ok(migrationPending(r, 'Binary'));
    const res = migrate(r);
    assert.equal(res.dir, join(r, 'Binary'));
    assert.equal(res.backup, join(r, BACKUP));
    assert.equal(res.movedFrom, join(r, 'Binary Electron'));
    assert.deepEqual(res.actions, [`renamed the macOS app's "Binary" folder to "${BACKUP}"`, 'moved "Binary Electron" to "Binary"']);
    assert.deepEqual(readdirSync(r).sort(), ['Binary', BACKUP]);
    // The Electron data, whole, under the new name.
    assert.match(read(join(r, 'Binary', 'servers.json')), /electron-token/);
    assert.equal(read(join(r, 'Binary', 'drafts.json')), '{"s":"draft"}');
    assert.ok(existsSync(join(r, 'Binary', 'Local Storage')) && existsSync(join(r, 'Binary', 'logs', 'binary-electron.log')));
    // The native data, whole, in the backup.
    assert.match(read(join(r, BACKUP, 'servers.json')), /native-token/);
    assert.ok(existsSync(join(r, BACKUP, 'cache', 'sessions.json')) && existsSync(join(r, BACKUP, 'appearance.json')));
    assert.ok(!existsSync(join(r, BACKUP, MARKER)));
    const marker = JSON.parse(read(join(r, 'Binary', MARKER)));
    assert.deepEqual(marker, { app: 'electron', version: '0.1.0', created: NOW.toISOString(), migratedFrom: 'Binary Electron' });
    // The next launch changes nothing.
    assert.ok(!migrationPending(r, 'Binary'));
    assert.deepEqual(migrate(r).actions, []);
    assert.deepEqual(readdirSync(r).sort(), ['Binary', BACKUP]);
  } finally {
    rmSync(r, { recursive: true, force: true });
  }
});

test('only the native folder: backed up, then a fresh Binary', () => {
  const r = root();
  try {
    nativeFolder(join(r, 'Binary'));
    const res = migrate(r);
    assert.deepEqual(res.actions, [`renamed the macOS app's "Binary" folder to "${BACKUP}"`, 'created "Binary"']);
    assert.deepEqual(readdirSync(join(r, 'Binary')), [MARKER]);
    assert.ok(hasMarker(join(r, 'Binary')));
    assert.ok(!('migratedFrom' in JSON.parse(read(join(r, 'Binary', MARKER)))));
    assert.match(read(join(r, BACKUP, 'servers.json')), /native-token/);
  } finally {
    rmSync(r, { recursive: true, force: true });
  }
});

test('only Binary Electron: moved to Binary', () => {
  const r = root();
  try {
    electronFolder(join(r, 'Binary Electron'));
    const res = migrate(r);
    assert.deepEqual(res.actions, ['moved "Binary Electron" to "Binary"']);
    assert.equal(res.backup, undefined);
    assert.deepEqual(readdirSync(r), ['Binary']);
    assert.match(read(join(r, 'Binary', 'servers.json')), /electron-token/);
  } finally {
    rmSync(r, { recursive: true, force: true });
  }
});

test('neither: a new Binary with the marker; an Application Support that does not exist yet is created', () => {
  const r = root();
  try {
    assert.ok(!migrationPending(r, 'Binary'));
    assert.deepEqual(migrate(r).actions, ['created "Binary"']);
    assert.deepEqual(readdirSync(r), ['Binary']);
    const deeper = join(r, 'no', 'such');
    assert.deepEqual(migrate(deeper).actions, ['created "Binary"']);
    assert.ok(hasMarker(join(deeper, 'Binary')));
  } finally {
    rmSync(r, { recursive: true, force: true });
  }
});

test('the marker: only {"app":"electron"} counts; an unreadable or other client.json is the native folder\'s', () => {
  const r = root();
  try {
    for (const [i, content] of ['{"app":"native"}', 'not json', '[]', 'null'].entries()) {
      const d = join(r, `case${i}`);
      mkdirSync(join(d, 'Binary'), { recursive: true });
      writeFileSync(join(d, 'Binary', MARKER), content);
      assert.ok(!hasMarker(join(d, 'Binary')), content);
      assert.ok(migrationPending(d, 'Binary'), content);
      migrate(d);
      assert.equal(read(join(d, BACKUP, MARKER)), content, 'kept in the backup');
    }
    const ok = join(r, 'ok');
    mkdirSync(join(ok, 'Binary'), { recursive: true });
    writeFileSync(join(ok, 'Binary', MARKER), '{"app":"electron","version":"0.0.1"}');
    writeFileSync(join(ok, 'Binary', 'servers.json'), '[]');
    electronFolder(join(ok, 'Binary Electron'));
    // Already this app's: a leftover Binary Electron is not touched.
    assert.ok(!migrationPending(ok, 'Binary'));
    assert.deepEqual(migrate(ok).actions, []);
    assert.ok(existsSync(join(ok, 'Binary Electron', 'servers.json')));
    assert.equal(read(join(ok, 'Binary', MARKER)), '{"app":"electron","version":"0.0.1"}', 'the marker is not rewritten');
  } finally {
    rmSync(r, { recursive: true, force: true });
  }
});

test('backup names: a taken name gets " 2", " 3"; latestBackup picks the newest day, then the highest number', () => {
  const r = root();
  try {
    assert.equal(backupName(r, 'Binary', NOW), BACKUP);
    mkdirSync(join(r, BACKUP));
    assert.equal(backupName(r, 'Binary', NOW), 'Binary (macOS app backup 2026-12-21 2)');
    nativeFolder(join(r, 'Binary'));
    assert.equal(migrate(r).backup, join(r, 'Binary (macOS app backup 2026-12-21 2)'));
    assert.equal(latestBackup(r), join(r, 'Binary (macOS app backup 2026-12-21 2)'));
    mkdirSync(join(r, 'Binary (macOS app backup 2026-12-21 10)'));
    mkdirSync(join(r, 'Binary (macOS app backup 2025-01-01 99)'));
    writeFileSync(join(r, 'Binary (macOS app backup 2027-01-01)'), 'a file, not a folder');
    mkdirSync(join(r, 'Binary Test (macOS app backup 2028-01-01)'));
    assert.equal(latestBackup(r), join(r, 'Binary (macOS app backup 2026-12-21 10)'));
    assert.equal(latestBackup(join(r, 'missing')), undefined);
    const empty = root();
    assert.equal(latestBackup(empty), undefined);
    rmSync(empty, { recursive: true });
  } finally {
    rmSync(r, { recursive: true, force: true });
  }
});

test('an empty Binary folder is removed, not backed up; a file named Binary is backed up', () => {
  const r = root();
  try {
    mkdirSync(join(r, 'Binary'));
    electronFolder(join(r, 'Binary Electron'));
    assert.deepEqual(migrate(r).actions, ['moved "Binary Electron" to "Binary"']);
    assert.deepEqual(readdirSync(r), ['Binary']);
    const f = root();
    writeFileSync(join(f, 'Binary'), 'x');
    assert.deepEqual(migrate(f).actions, [`renamed the macOS app's "Binary" folder to "${BACKUP}"`, 'created "Binary"']);
    assert.equal(read(join(f, BACKUP)), 'x');
    rmSync(f, { recursive: true });
  } finally {
    rmSync(r, { recursive: true, force: true });
  }
});

test('a stop before any step loses nothing, and the next launch finishes the job', () => {
  for (const at of ['backup', 'mark-legacy', 'move-legacy']) {
    const r = root();
    try {
      nativeFolder(join(r, 'Binary'));
      electronFolder(join(r, 'Binary Electron'));
      assert.throws(() => migrate(r, { beforeStep: (s) => { if (s === at) throw new Error(`stopped at ${at}`); } }), /stopped/);
      // Both data sets are still there, each whole, under one of their names.
      const names = readdirSync(r);
      const nativeAt = names.find((n) => existsSync(join(r, n, 'servers.json')) && read(join(r, n, 'servers.json')).includes('native-token'));
      const electronAt = names.find((n) => existsSync(join(r, n, 'servers.json')) && read(join(r, n, 'servers.json')).includes('electron-token'));
      assert.ok(nativeAt && electronAt, `${at}: both present (${names.join(', ')})`);
      assert.ok(existsSync(join(r, electronAt, 'drafts.json')) && existsSync(join(r, nativeAt, 'cache', 'sessions.json')));
      // The next launch.
      migrate(r);
      assert.deepEqual(readdirSync(r).sort(), ['Binary', BACKUP], at);
      assert.match(read(join(r, 'Binary', 'servers.json')), /electron-token/, at);
      assert.match(read(join(r, BACKUP, 'servers.json')), /native-token/, at);
      assert.ok(hasMarker(join(r, 'Binary')) && !hasMarker(join(r, BACKUP)), at);
    } finally {
      rmSync(r, { recursive: true, force: true });
    }
  }
  // A stop after the marker went into Binary Electron but before the move: the marked folder is still moved, the native one still backed up.
  const r = root();
  try {
    electronFolder(join(r, 'Binary Electron'));
    assert.throws(() => migrate(r, { beforeStep: (s) => { if (s === 'move-legacy') throw new Error('stop'); } }));
    assert.ok(hasMarker(join(r, 'Binary Electron')));
    nativeFolder(join(r, 'Binary'));
    migrate(r);
    assert.deepEqual(readdirSync(r).sort(), ['Binary', BACKUP]);
    assert.match(read(join(r, 'Binary', 'servers.json')), /electron-token/);
  } finally {
    rmSync(r, { recursive: true, force: true });
  }
});

test('a second launch racing the first: its failed renames are re-read, and the result is the same', () => {
  const r = root();
  try {
    nativeFolder(join(r, 'Binary'));
    electronFolder(join(r, 'Binary Electron'));
    // While this launch is about to move Binary Electron, another one does the whole migration first.
    let raced = false;
    const res = migrate(r, {
      beforeStep: (s) => {
        if (s === 'move-legacy' && !raced) {
          raced = true;
          migrate(r);
        }
      },
    });
    assert.ok(raced);
    assert.equal(res.dir, join(r, 'Binary'));
    assert.deepEqual(readdirSync(r).sort(), ['Binary', BACKUP]);
    assert.match(read(join(r, 'Binary', 'servers.json')), /electron-token/);
    assert.match(read(join(r, BACKUP, 'servers.json')), /native-token/);
  } finally {
    rmSync(r, { recursive: true, force: true });
  }
});

test('the test bundle migrates its own names only', () => {
  const r = root();
  try {
    electronFolder(join(r, 'Binary Electron Test'));
    electronFolder(join(r, 'Binary Electron'));
    nativeFolder(join(r, 'Binary'));
    const res = migrateSettings({ appData: r, name: 'Binary Test', version: '0.1.0', now: () => NOW });
    assert.deepEqual(res.actions, ['moved "Binary Electron Test" to "Binary Test"']);
    assert.deepEqual(readdirSync(r).sort(), ['Binary', 'Binary Electron', 'Binary Test']);
  } finally {
    rmSync(r, { recursive: true, force: true });
  }
});

test('BINARY_ELECTRON_DIR: the folder named, whatever Application Support holds (main.ts then migrates nothing)', () => {
  assert.equal(settingsDir('/AS', 'Binary', { BINARY_ELECTRON_DIR: '/tmp/x' }), '/tmp/x');
  const main = readFileSync(new URL('../src/main/main.ts', import.meta.url), 'utf8');
  const fn = main.slice(main.indexOf('function settingsFolder()'), main.indexOf('function otherApps()'));
  // The override returns before anything looks at or moves a folder.
  assert.ok(fn.indexOf('process.env.BINARY_ELECTRON_DIR') < fn.indexOf('migrationPending') && fn.indexOf('migrationPending') < fn.indexOf('migrateSettings'));
  // userData is set from the migrated folder before the single-instance lock, the log and app.ready.
  const set = main.indexOf("app.setPath('userData', dir)");
  assert.ok(set > 0 && set < main.indexOf('new AppLog') && set < main.indexOf('requestSingleInstanceLock') && set < main.indexOf('app.whenReady'));
  assert.ok(main.indexOf('settingsFolder();') < set);
});

test('running apps that hold the old folders: the native Binary (by the process, not the bundle on disk) and Binary Electron, not an Electron Binary', () => {
  const ps = [
    // The native app, still running from dist/ (whatever bundle is there now).
    '  101     1 /Users/x/dev/binary/dist/Binary.app/Contents/MacOS/Binary',
    '  102     1 /Users/x/dev/binary/dist/Binary Electron.app/Contents/MacOS/Binary Electron',
    '  103   102 /Users/x/dev/binary/dist/Binary Electron.app/Contents/Frameworks/Binary Electron Helper (Renderer).app/Contents/MacOS/Binary Electron Helper (Renderer)',
    // Another Electron Binary: it has helpers from its own Frameworks.
    '  104     1 /Applications/Binary.app/Contents/MacOS/Binary',
    '  110   104 /Applications/Binary.app/Contents/Frameworks/Binary Helper (GPU).app/Contents/MacOS/Binary Helper (GPU)',
    // This process.
    '  105     1 /tmp/new/Binary.app/Contents/MacOS/Binary',
    '  106   105 /tmp/new/Binary.app/Contents/Frameworks/Binary Helper.app/Contents/MacOS/Binary Helper',
    '  107     1 /Users/x/Library/Application Support/BinaryTail/binarytail',
    '  108     1 /usr/bin/Binary',
    // A child that is not a helper does not make the native app an Electron one.
    '  109   101 /usr/bin/git',
    'garbage',
    '',
  ].join('\n');
  const found = runningBlockers(ps, 105);
  assert.deepEqual(found.map((b) => [b.pid, b.kind]), [[101, 'native'], [102, 'legacy']]);
  assert.deepEqual(runningBlockers('', 1), []);
});
