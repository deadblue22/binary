import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { loadConfig } from '../src/config.js';
import { compatibleSdk, SdkUpdates } from '../src/sdk-update.js';

function setup(t: TestContext, current = '0.3.355') {
  const home = mkdtempSync(join(tmpdir(), 'sdk-'));
  const cfg = loadConfig(home);
  const activations: (string | null)[] = [];
  const hooks = {
    latest: async (_signal: AbortSignal) => '0.3.358',
    activate: async (version: string | null, _signal: AbortSignal) => { activations.push(version); },
    changed: () => {},
  };
  const sdk = new SdkUpdates(cfg, '0.3.355', current, hooks);
  t.after(() => {
    sdk.stop();
    rmSync(home, { recursive: true, force: true });
  });
  return { sdk, cfg, activations, hooks };
}

test('active runtime checks at startup and every six hours without a client, then stops on drain', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { sdk, hooks, activations } = setup(t);
  let checks = 0;
  hooks.latest = async () => ++checks === 1 ? '0.3.355' : '0.3.358';
  const tick = async (ms: number) => {
    t.mock.timers.tick(ms);
    await new Promise(resolve => setImmediate(resolve));
  };
  sdk.start();
  sdk.start();
  assert.equal(sdk.info.autoUpdate, true);
  await tick(15_000);
  assert.equal(checks, 1);
  assert.equal(sdk.info.updateAvailable, false);
  await tick(6 * 3600_000);
  assert.deepEqual(activations, ['0.3.358']);
  sdk.stop();
  await tick(6 * 3600_000);
  assert.equal(checks, 2);
});

test('manual checking never installs, opt-out persists, manual install still works', async t => {
  const { sdk, cfg, activations } = setup(t);
  sdk.configure(false);
  assert.equal(loadConfig(cfg.dir).data.autoUpdateClaudeSdk, false);
  await sdk.run('auto');
  assert.equal(sdk.info.checkedAt, undefined);
  await sdk.run('check');
  assert.equal(sdk.info.updateAvailable, true);
  assert.deepEqual(activations, []);
  await sdk.run('install');
  assert.deepEqual(activations, ['0.3.358']);
});

test('rollback selects the pinned SDK and prevents immediate automatic reinstall', async t => {
  const { sdk, cfg, activations } = setup(t, '0.3.358');
  await sdk.run('rollback');
  await sdk.run('auto');
  assert.deepEqual(activations, [null]);
  assert.equal(loadConfig(cfg.dir).data.autoUpdateClaudeSdk, false);
});

test('no automatic downgrade, incompatible upgrade, preview or update while disabled', async t => {
  const { sdk, cfg, activations, hooks } = setup(t);
  assert.equal(compatibleSdk('0.3.355', '0.3.359-beta.1'), false);
  assert.equal(compatibleSdk('0.3.355', '1.3.400'), false);
  assert.equal(compatibleSdk('1.0.0', '1.1.0'), true);
  for (const version of ['0.3.354', '0.4.0', '1.0.0']) {
    hooks.latest = async () => version;
    await sdk.run('auto');
    assert.equal(sdk.info.updateAvailable, false);
  }
  assert.equal(sdk.info.status, 'error');
  cfg.data.agents = { claude: false };
  hooks.latest = async () => '0.3.360';
  await sdk.run('auto');
  assert.deepEqual(activations, []);
});

test('overlapping checks install once, cancellation and a failed candidate leave the current version in place', async t => {
  const { sdk, hooks, activations } = setup(t);
  const run = sdk.run('auto');
  await sdk.run('install');
  await run;
  assert.deepEqual(activations, ['0.3.358']);
  const pending = sdk.run('install');
  sdk.cancel();
  await pending;
  assert.equal(sdk.info.status, 'error');
  assert.deepEqual(activations, ['0.3.358']);
  hooks.activate = async () => { throw Error('failed startup'); };
  await sdk.run('auto');
  assert.equal(sdk.info.status, 'error');
  assert.equal(sdk.info.sdkVersion, '0.3.355');
  assert.equal(sdk.busy, false);
});
