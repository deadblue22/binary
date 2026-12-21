import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ClientFiles } from '../src/main/files.ts';
import { localServer, ServerList } from '../src/main/servers.ts';
import { binaryHome, settingsDir } from '../src/main/paths.ts';

test('paths: the app\'s name under Application Support, overridable', () => {
  assert.equal(settingsDir('/AS', 'Binary', {}), '/AS/Binary');
  assert.equal(settingsDir('/AS', undefined, {}), '/AS/Binary');
  assert.equal(settingsDir('/AS', 'Binary Test', {}), '/AS/Binary Test');
  assert.equal(settingsDir('/AS', 'Binary', { BINARY_ELECTRON_DIR: '/x/y' }), '/x/y');
  assert.equal(binaryHome({ BINARY_HOME: '/sb' }), '/sb');
});

test('client files: whitelisted names, atomic, private where needed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'be-files-'));
  const f = new ClientFiles(join(dir, 'client'));
  f.write('drafts.json', { a: 'b' });
  assert.deepEqual(f.read('drafts.json'), { a: 'b' });
  assert.equal(statSync(join(dir, 'client/drafts.json')).mode & 0o777, 0o600);
  assert.equal(f.read('sidebar.json'), undefined);
  assert.throws(() => f.write('servers.json', []), /not a client file/);
  assert.throws(() => f.read('../x.json'), /not a client file/);
});

test('local server discovery like ServerStore.localServerConfig; first run adds This Mac', () => {
  const home = mkdtempSync(join(tmpdir(), 'be-home-'));
  assert.equal(localServer(home), undefined);
  writeFileSync(join(home, 'server.json'), JSON.stringify({ listen: '0.0.0.0:7444', token: 'tk', tlsCert: 'c.pem' }));
  const l = localServer(home)!;
  assert.equal(l.url, 'https://127.0.0.1:7444');
  assert.equal(l.name, 'This Mac');
  const dir = mkdtempSync(join(tmpdir(), 'be-list-'));
  const list = new ServerList(join(dir, 'servers.json'));
  list.load(home);
  assert.equal(list.servers.length, 1);
  assert.equal(statSync(join(dir, 'servers.json')).mode & 0o777, 0o600);
  list.add({ name: 'R', url: 'http://r:1', token: 't2' });
  const again = new ServerList(join(dir, 'servers.json'));
  again.load(home);
  assert.deepEqual(again.servers.map((s) => s.name), ['This Mac', 'R']);
});

test('server list: update keeps the token when none is typed; move reorders; both persist', () => {
  const dir = mkdtempSync(join(tmpdir(), 'be-list2-'));
  const list = new ServerList(join(dir, 'servers.json'));
  list.load(mkdtempSync(join(tmpdir(), 'be-nohome-')));
  const a = list.add({ name: 'A', url: 'http://a:1', token: 'ta' });
  const b = list.add({ name: 'B', url: 'http://b:1', token: 'tb' });
  list.update(a.id, { name: ' A2 ', url: 'http://a:2', token: '' });
  assert.deepEqual({ ...list.servers[0] }, { ...a, name: 'A2', url: 'http://a:2', token: 'ta' });
  list.update(a.id, { name: 'A2', url: 'http://a:2', token: 'new' });
  assert.equal(list.token(a.id), 'new');
  list.move(b.id, 0);
  const again = new ServerList(join(dir, 'servers.json'));
  again.load(dir);
  assert.deepEqual(again.servers.map((s) => s.name), ['B', 'A2']);
  assert.equal(statSync(join(dir, 'servers.json')).mode & 0o777, 0o600);
});
