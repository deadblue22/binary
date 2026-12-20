import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { addressKey, nativeDir, planImport, preview, readNativeServers, toImport } from '../src/main/import.ts';
import { ServerList } from '../src/main/servers.ts';

const NATIVE = [
  { id: 'E621E1F8-C36C-495A-93FC-0C247A3E6E5F', name: 'This Mac', url: 'http://127.0.0.1:7350', token: 'bin_native_local_token_123' },
  { id: '0B9F1C52-0000-4000-8000-000000000001', name: 'devbox', url: 'http://100.64.0.2:7350/', token: 'bin_native_devbox_token_456' },
  { id: '0B9F1C52-0000-4000-8000-000000000002', name: 'laptop', url: 'https://laptop.example.ts.net', token: 'bin_native_laptop_token_789' },
];

function folder(content: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), 'be-native-'));
  writeFileSync(join(dir, 'servers.json'), typeof content === 'string' ? content : JSON.stringify(content), { mode: 0o600 });
  return dir;
}

test('nativeDir: the native app folder under Application Support, or BINARY_ELECTRON_IMPORT_DIR', () => {
  assert.equal(nativeDir('/Users/x/Library/Application Support', {}), '/Users/x/Library/Application Support/Binary');
  assert.equal(nativeDir('/ignored', { BINARY_ELECTRON_IMPORT_DIR: '/tmp/native' }), '/tmp/native');
});

test('readNativeServers: entries need an id, an address and a token; a repeated id counts once; errors say which file', () => {
  const dir = folder([...NATIVE, { id: 'x', name: 'no token', url: 'http://h' }, { name: 'no id', url: 'http://h', token: 't' }, null, 'junk', { ...NATIVE[1], name: 'again' }]);
  try {
    const r = readNativeServers(dir);
    assert.ok(r.ok);
    assert.deepEqual(r.servers.map((s) => s.name), ['This Mac', 'devbox', 'laptop']);
    assert.equal(r.servers[1].url, 'http://100.64.0.2:7350/');
    const missing = readNativeServers(join(dir, 'nope'));
    assert.ok(!missing.ok && missing.error.includes('servers.json'));
    writeFileSync(join(dir, 'servers.json'), '{"not":"a list"}');
    assert.ok(!readNativeServers(dir).ok);
    writeFileSync(join(dir, 'servers.json'), '[{');
    assert.ok(!readNativeServers(dir).ok);
    chmodSync(join(dir, 'servers.json'), 0o000);
    const denied = readNativeServers(dir);
    if (process.getuid?.() !== 0) assert.ok(!denied.ok && /EACCES/.test(denied.error));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('addressKey: loopback names, default ports and a trailing slash compare equal', () => {
  assert.equal(addressKey('http://localhost:7350/'), addressKey('http://127.0.0.1:7350'));
  assert.equal(addressKey('https://h.example'), addressKey('https://h.example:443/'));
  assert.notEqual(addressKey('http://h:7350'), addressKey('https://h:7350'));
  assert.notEqual(addressKey('http://h:7350'), addressKey('http://h:7351'));
});

test('planImport: present by id or by address, the rest to add; two native entries for one address add once', () => {
  const existing = [
    { id: 'local-random-id', url: 'http://localhost:7350' },
    { id: NATIVE[2].id, url: 'https://renamed.example' },
  ];
  const plan = planImport(existing, [...NATIVE, { ...NATIVE[1], id: 'dup-address' }]);
  assert.deepEqual(plan.map((c) => [c.name, c.present]), [['This Mac', 'address'], ['devbox', false], ['laptop', 'id'], ['devbox', 'address']]);
});

test('preview: names and addresses for the page, never a token', () => {
  const dir = folder(NATIVE);
  try {
    const p = preview([], dir);
    assert.ok(p.ok);
    const json = JSON.stringify(p);
    for (const s of NATIVE) assert.ok(!json.includes(s.token), 'token in the preview');
    assert.ok(!/token/i.test(json));
    assert.deepEqual(Object.keys(p.servers[0]).sort(), ['id', 'name', 'present', 'url']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('import: the confirmed new servers are added at the end with their ids and tokens; present ones and unknown ids are left', () => {
  const dir = folder(NATIVE);
  const mine = mkdtempSync(join(tmpdir(), 'be-mine-'));
  try {
    const list = new ServerList(join(mine, 'servers.json'));
    list.load(join(mine, 'no-binaryd'));
    list.add({ name: 'This Mac', url: 'http://localhost:7350', token: 'bin_my_own_local_token' });
    const r = toImport(list.servers, dir, [NATIVE[0].id, NATIVE[1].id, NATIVE[2].id, 'not-in-the-file']);
    assert.ok(r.ok);
    assert.deepEqual(r.add.map((s) => s.name), ['devbox', 'laptop']);
    for (const s of r.add) assert.ok(list.addWithId(s));
    // Again: nothing more to add, and an id already taken is refused.
    const again = toImport(list.servers, dir, NATIVE.map((s) => s.id));
    assert.ok(again.ok && again.add.length === 0);
    assert.equal(list.addWithId(NATIVE[1]), undefined);
    const saved = JSON.parse(readFileSync(join(mine, 'servers.json'), 'utf8')) as { id: string; name: string; token: string; local: boolean }[];
    assert.deepEqual(saved.map((s) => [s.name, s.id]), [['This Mac', saved[0].id], ['devbox', NATIVE[1].id], ['laptop', NATIVE[2].id]]);
    assert.equal(saved[0].token, 'bin_my_own_local_token');
    assert.equal(saved[1].token, NATIVE[1].token);
    assert.equal(saved[1].local, false);
    assert.equal(statSync(join(mine, 'servers.json')).mode & 0o777, 0o600);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(mine, { recursive: true, force: true });
  }
});

test('nothing reads the native app\'s folder but the import action', () => {
  // The only callers of the reader are the two IPC handlers of the action (main.ts), and the server list never looks there.
  const main = readFileSync(new URL('../src/main/main.ts', import.meta.url), 'utf8');
  const uses = main.split('\n').filter((l) => /nativeDir\(|previewImport\(|toImport\(/.test(l));
  assert.equal(uses.length, 2);
  assert.ok(uses.every((l) => /servers:native-preview|toImport\(servers\.servers/.test(l)));
  assert.ok(!readFileSync(new URL('../src/main/servers.ts', import.meta.url), 'utf8').includes('import.ts'));
});
