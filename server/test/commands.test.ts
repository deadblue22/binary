import assert from 'node:assert/strict';
import { test } from 'node:test';
import { harness, waitFor } from './helpers.js';

const names = (list: { name: string }[]) => list.map((c) => c.name);

test('slash commands of a live session, of a folder, without terminal-only ones', async () => {
  const h = await harness();
  try {
    // No session yet: a process starts up in the folder and answers.
    const probed = await h.manager.commands(undefined, h.cwd);
    assert.deepEqual(names(probed), ['compact', 'review', 'code-review', 'exit', 'my-skill']);
    const compact = probed.find((c) => c.name === 'compact')!;
    assert.deepEqual(compact, { name: 'compact', description: 'Summarize the conversation', argumentHint: '<instructions>', builtin: true });
    assert.deepEqual(probed.find((c) => c.name === 'code-review')!.aliases, ['review']);

    // A session's init message names the terminal-only commands.
    const sum = await h.manager.create({ cwd: h.cwd, prompt: 'hello' });
    const s = h.manager.session(sum.id)!;
    await waitFor('first turn', () => s.state === 'idle' && s.log.entries.length >= 3);
    // A session's list ends with Binary's own /mcp.
    assert.deepEqual(names(await h.manager.commands(sum.id, undefined)), ['compact', 'review', 'code-review', 'my-skill', 'mcp']);

    // The live process replaces its list as it changes.
    await s.send('a new skill', []);
    await waitFor('second turn', () => s.state === 'idle' && s.log.entries.length >= 6);
    assert.ok(names(await h.manager.commands(sum.id, undefined)).includes('found'));

    await assert.rejects(h.manager.commands('no-such-session', undefined), /not found/i);
  } finally {
    await h.close();
  }
});

test('a session\'s MCP servers, and reconnecting one', async () => {
  const h = await harness();
  try {
    const sum = await h.manager.create({ cwd: h.cwd, prompt: 'hello' });
    const s = h.manager.session(sum.id)!;
    await waitFor('first turn', () => s.state === 'idle' && s.log.entries.length >= 3);

    // Binary's own session tools are left out.
    const before = await h.manager.mcpServers(sum.id);
    assert.equal(before.live, true);
    assert.deepEqual(before.servers, [
      { name: 'docs', status: 'connected', scope: 'user', tools: 2 },
      { name: 'linear', status: 'failed', error: 'ECONNREFUSED', scope: 'project', tools: 0 },
    ]);

    await h.manager.reconnectMcp(sum.id, 'linear');
    const after = await h.manager.mcpServers(sum.id);
    assert.deepEqual(after.servers.find((m) => m.name === 'linear'), { name: 'linear', status: 'connected', scope: 'project', tools: 1 });
    await assert.rejects(h.manager.reconnectMcp(sum.id, 'nope'), /not found/i);

    // No process: nothing to list or reconnect.
    await s.stop();
    await waitFor('stopped', () => !s.live);
    assert.deepEqual(await h.manager.mcpServers(sum.id), { live: false, servers: [] });
    await assert.rejects(h.manager.reconnectMcp(sum.id, 'linear'), /no running process/i);

    await assert.rejects(h.manager.mcpServers('no-such-session'), /not found/i);
  } finally {
    await h.close();
  }
});
