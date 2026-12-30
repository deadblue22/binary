import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { mainCheckout } from '../src/recent.js';
import { restoreWorktree, createWorktree, gitInfo, switchBranch, worktreeName } from '../src/git.js';

function repo(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'binaryd-git-')));
  const g = (...args: string[]) => execFileSync('git', ['-C', dir, ...args], { stdio: 'pipe' });
  g('init', '-q', '-b', 'main');
  g('config', 'user.email', 't@example.com');
  g('config', 'user.name', 'T');
  mkdirSync(join(dir, 'pkg'));
  writeFileSync(join(dir, 'pkg', 'a.txt'), 'a');
  g('add', '.');
  g('commit', '-q', '-m', 'one');
  g('branch', 'feature');
  return dir;
}

test('gitInfo', async () => {
  const dir = repo();
  const info = await gitInfo(join(dir, 'pkg'));
  assert.equal(info.isRepo, true);
  assert.equal(info.root, dir);
  assert.equal(info.current, 'main');
  assert.deepEqual([...info.branches].sort(), ['feature', 'main']);
  assert.equal(info.dirty, false);
  assert.equal((await gitInfo(tmpdir())).isRepo, false);
});

test('gitInfo keeps the main branch when newer branches crowd it out', async () => {
  const dir = repo();
  const g = (...args: string[]) => execFileSync('git', ['-C', dir, ...args], { stdio: 'pipe' });
  for (let i = 0; i < 12; i++) {
    g('switch', '-q', '-c', `topic-${i}`, 'main');
    execFileSync('git', ['-C', dir, 'commit', '-q', '--allow-empty', '-m', `t${i}`], {
      env: { ...process.env, GIT_COMMITTER_DATE: `@${2_000_000_000 + i}` },
    });
  }
  const info = await gitInfo(dir);
  assert.equal(info.branches.length, 11);
  assert.equal(info.branches.at(-1), 'main');
});

test('gitInfo lists a few recent branches, not agent ones', async () => {
  const dir = repo();
  const g = (...args: string[]) => execFileSync('git', ['-C', dir, ...args], { stdio: 'pipe' });
  for (let i = 0; i < 15; i++) g('branch', `topic-${i}`);
  g('branch', 'claude/some-session-abc123');
  g('branch', 'codex/some-task');
  g('branch', 'codex-fix');
  const info = await gitInfo(dir);
  assert.equal(info.branches.length, 10);
  assert.ok(info.branches.every((b) => !/^(claude|codex)/.test(b)));
});

test('worktree on a base branch, keeping the subfolder', async () => {
  const dir = repo();
  const wt = await createWorktree(join(dir, 'pkg'), 'try-it-abc123', 'feature');
  assert.equal(wt.path, join(dir, '.claude', 'worktrees', 'try-it-abc123'));
  assert.equal(wt.branch, 'claude/try-it-abc123');
  assert.equal(wt.cwd, join(wt.path, 'pkg'));
  assert.ok(existsSync(join(wt.cwd, 'a.txt')));
  assert.equal((await gitInfo(wt.cwd)).current, 'claude/try-it-abc123');
  assert.ok(readFileSync(join(dir, '.git', 'info', 'exclude'), 'utf8').includes('.claude/worktrees/'));
  // The new worktree isn't untracked noise in the main checkout.
  assert.equal(execFileSync('git', ['-C', dir, 'status', '--porcelain']).toString().trim(), '');
  await assert.rejects(createWorktree(dir, 'try-it-abc123'), /already exists/);
  await assert.rejects(createWorktree(dir, '../escape'), /Invalid/);
});

test('switching branches refuses uncommitted changes', async () => {
  const dir = repo();
  await switchBranch(dir, 'feature');
  assert.equal((await gitInfo(dir)).current, 'feature');
  writeFileSync(join(dir, 'pkg', 'a.txt'), 'changed');
  await assert.rejects(switchBranch(dir, 'main'), /uncommitted/);
  await assert.rejects(switchBranch(dir, 'nope'), /uncommitted|git/);
});

test('worktreeName', () => {
  assert.match(worktreeName('Fix the Login Bug, please!'), /^fix-the-login-bug-please-[0-9a-f]{6}$/);
  assert.match(worktreeName('Исправить вход'), /^session-[0-9a-f]{6}$/);
});

test('Codex and agy worktrees use distinct prefixes and stay grouped with the repository', async () => {
  const dir = repo();
  for (const agent of ['codex', 'agy'] as const) {
    const name = agent + '-trial';
    const wt = await createWorktree(dir, name, undefined, agent);
    assert.equal(wt.path, join(dir, '.binary', 'worktrees', name));
    assert.equal(wt.branch, agent + '/' + name);
    assert.equal(mainCheckout(wt.cwd), dir);
  }
  assert.equal((await gitInfo(dir)).dirty, false);
});

test('restore missing worktree without overwriting paths or moving the original branch', async () => {
  const root = repo();
  const cwd = join(root, '.claude/worktrees/example');
  const g = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { stdio: 'pipe' });
  await assert.rejects(restoreWorktree(join(root, 'example'), 'feature', false));
  await assert.rejects(restoreWorktree(cwd, 'unknown', false));
  assert.equal(await restoreWorktree(cwd, 'feature', false), 'feature');
  await assert.rejects(restoreWorktree(cwd, 'feature', false));
  assert.equal(readFileSync(join(cwd, 'pkg/a.txt'), 'utf8'), 'a');
  g('worktree', 'remove', cwd);
  g('remote', 'add', 'origin', root);
  g('commit', '--allow-empty', '-m', 'new');
  const branch = await restoreWorktree(cwd, 'feature', true);
  assert.match(branch, /^claude\//);
  assert.equal(g('rev-parse', branch).toString(), g('rev-parse', 'main').toString());
  assert.notEqual(g('rev-parse', branch).toString(), g('rev-parse', 'feature').toString());
});
