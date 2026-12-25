// Fetch rules for GitHub reference details (renderer/github/issues.ts) and
// the main process's api.github.com reader (main/github.ts), with fake
// fetchers and a fake credential: nothing reaches GitHub or runs `gh`.

import { effect } from '@preact/signals';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { GitHubIssueDetails } from '../src/shared/github-issue.ts';
import type { GitHubReference } from '../src/shared/github-refs.ts';
import { GitHubIssueCache, issueDetails, issueLoader, keepReferenceOrder, LIFETIME_MS, referencesHeading, referenceUrl, visibleReferences, type IssueSource } from '../src/renderer/github/issues.ts';
import { GitHubDirect, GH_PATHS } from '../src/main/github.ts';
import { pullRequestSvg, stateIconHtml } from '../src/renderer/github/state-icon.ts';

const json = (o: Record<string, unknown> = {}) => ({ title: 'T', state: 'open', updated_at: '2026-01-01T00:00:00Z', ...o });
const det = (o: Partial<GitHubIssueDetails> = {}): GitHubIssueDetails => ({ title: 'T', kind: 'Issue', status: 'open', updatedAt: 0, ...o });
const ref = (repository: string, number: string, kind?: string): GitHubReference => ({ repository, number, ...(kind && { kind }) });

test('details: the server first, then api.github.com when it fails or gives no issue', async () => {
  const log: string[] = [];
  const src: IssueSource = {
    server: async (r, n, k) => {
      log.push(`server ${r}#${n} ${k}`);
      if (n === '2') throw new Error('502');
      return n === '3' ? { error: 'x' } : json();
    },
    direct: async (r, n, pull) => {
      log.push(`direct ${r}#${n} ${pull}`);
      return det({ title: 'direct' });
    },
  };
  assert.equal((await issueDetails(ref('a/a', '1'), src))!.title, 'T');
  assert.equal((await issueDetails(ref('a/a', '2'), src))!.title, 'direct');
  assert.equal((await issueDetails(ref('a/a', '3'), src))!.title, 'direct');
  assert.deepEqual(log, ['server a/a#1 Issue', 'server a/a#2 Issue', 'direct a/a#2 false', 'server a/a#3 Issue', 'direct a/a#3 false']);
});

test('details: a PR tries pulls first, then the issue; an issue that is really a PR is read again as a pull', async () => {
  const log: string[] = [];
  const src: IssueSource = {
    direct: async (_r, n, pull) => {
      log.push(`${n} ${pull ? 'pulls' : 'issues'}`);
      if (n === '1') return pull ? null : det({ title: 'issue of PR' });
      if (n === '2') return pull ? det({ kind: 'PR', title: 'pull' }) : det({ kind: 'PR', author: 'ann', title: 'issue view' });
      if (n === '3') return pull ? null : det({ kind: 'PR', author: 'ann', title: 'issue view' });
      return pull ? assert.fail('no pull read without a user') : det({ kind: 'PR', title: 'no user' });
    },
  };
  assert.equal((await issueDetails(ref('a/a', '1', 'PR'), src))!.title, 'issue of PR');
  assert.equal((await issueDetails(ref('a/a', '2'), src))!.title, 'pull');
  assert.equal((await issueDetails(ref('a/a', '3', 'Issue'), src))!.title, 'issue view', 'kept when the pull read fails');
  assert.equal((await issueDetails(ref('a/a', '4'), src))!.title, 'no user');
  assert.deepEqual(log, ['1 pulls', '1 issues', '2 issues', '2 pulls', '3 issues', '3 pulls', '4 issues']);
});

test('details: a request that does not answer in time counts as a failure', async () => {
  const src: IssueSource = { server: () => new Promise(() => {}), direct: () => new Promise(() => {}) };
  assert.equal(await issueDetails(ref('a/a', '1'), src, 20), null);
});

test('loader: at most 4 at a time, every result handed over', async () => {
  let running = 0;
  let peak = 0;
  const src: IssueSource = {
    direct: async (_r, n) => {
      running++;
      peak = Math.max(peak, running);
      await new Promise((r) => setTimeout(r, 5 + (Number(n) % 3)));
      running--;
      return n === '5' ? null : det({ title: n });
    },
  };
  const got = new Map<string, GitHubIssueDetails | null>();
  const refs = Array.from({ length: 11 }, (_, i) => ref('a/a', String(i + 1)));
  await issueLoader(src)(refs, (id, d) => got.set(id, d));
  assert.equal(peak, 4);
  assert.equal(got.size, 11);
  assert.equal(got.get('a/a#5'), null);
  assert.equal(got.get('a/a#7')!.title, '7');
});

test('cache: fresh lookups (failures too) are kept 5 minutes, then read again; refreshDelay is the next expiry', async () => {
  let now = 1_000_000;
  const reads: string[] = [];
  const cache = new GitHubIssueCache(async (refs, receive) => {
    for (const r of refs) {
      reads.push(r.number);
      receive(r.repository.toLowerCase() + '#' + r.number, r.number === '2' ? null : det());
    }
  }, () => now);
  const rows = [ref('A/a', '1'), ref('a/a', '2')];
  const ready: number[] = [];
  const stop = effect(() => { ready.push(rows.filter(r => cache.lookup(r)).length); });
  assert.equal(cache.refreshDelay(rows), LIFETIME_MS);
  await cache.refresh(rows);
  assert.deepEqual(reads, ['1', '2']);
  stop();
  assert.deepEqual(ready, [0, 1, 2]);
  assert.equal(cache.details(rows[1]), null);
  assert.ok(cache.details(rows[0]));
  now += 60_000;
  await cache.refresh(rows);
  assert.deepEqual(reads, ['1', '2'], 'nothing read again within 5 minutes, failures included');
  assert.equal(cache.refreshDelay(rows), LIFETIME_MS - 60_000);
  now += LIFETIME_MS;
  await cache.refresh(rows);
  assert.deepEqual(reads, ['1', '2', '1', '2']);
});

test('cache: a row already loading is not read twice', async () => {
  const releases: (() => void)[] = [];
  const reads: string[] = [];
  const cache = new GitHubIssueCache(async (refs, receive) => {
    for (const r of refs) reads.push(r.number);
    await new Promise<void>((r) => releases.push(r));
    for (const r of refs) receive('a/a#' + r.number, det());
  });
  const a = cache.refresh([ref('a/a', '1')]);
  const b = cache.refresh([ref('a/a', '1'), ref('a/a', '2')]);
  assert.deepEqual(reads, ['1', '2']);
  for (const r of releases) r();
  await Promise.all([a, b]);
  assert.ok(cache.details(ref('a/a', '1')) && cache.details(ref('a/a', '2')));
});

test('cache: a failed batch releases unresolved rows and preserves completed lookups', async () => {
  const rows = [ref('a/a', '1'), ref('a/a', '2')];
  let now = 0;
  const cache = new GitHubIssueCache(async (refs, receive) => {
    receive('a/a#' + refs[0].number, det());
    if (!now) throw new Error('connection lost');
    receive('a/a#2', det());
  }, () => now);
  await cache.refresh(rows);
  assert.ok(cache.details(rows[0]));
  assert.equal(cache.details(rows[1]), null);
  now += LIFETIME_MS;
  await cache.refresh(rows);
  assert.ok(cache.details(rows[1]));
});

test('cache: staggered responses settle together for the next refresh, including failures', async () => {
  const rows = [ref('a/a', '1'), ref('a/a', '2')];
  let now = 1000;
  const pending: boolean[] = [];
  const cache = new GitHubIssueCache(async (_, receive) => {
    receive('a/a#2', null);
    pending.push(cache.pending(rows));
    now += 5000;
    receive('a/a#1', det());
    pending.push(cache.pending(rows));
  }, () => now);
  assert.ok(cache.pending(rows));
  await cache.refresh(rows);
  assert.equal(cache.refreshDelay(rows), LIFETIME_MS);
  now += LIFETIME_MS;
  await cache.refresh(rows);
  assert.deepEqual(pending, [true, false, true, false]);
});

test('holding the order keeps the same targets while history adds rows and identifies PRs', () => {
  const rows = [ref('a/a', '3'), ref('b/b', '1'), ref('a/a', '1')];
  const next = [ref('a/a', '2'), ref('A/a', '1', 'PR'), ref('b/b', '1')];
  assert.deepEqual(keepReferenceOrder(next, rows), [next[2], next[1], next[0]]);
});

test('visible: preview is the first five by status then most recently updated', () => {
  const d: Record<string, GitHubIssueDetails> = {
    '1': det({ status: 'closed', updatedAt: 10 }),
    '2': det({ status: 'open', updatedAt: 9 }),
    '3': det({ status: 'merged', updatedAt: 8 }),
    '4': det({ status: 'draft', updatedAt: 7 }),
    '5': det({ status: 'open', updatedAt: 11 }),
    '6': det({ status: 'open', updatedAt: 1 }),
  };
  const rows = ['6', '1', '2', '3', '4', '5', '7'].map((n) => ref('a/a', n));
  const of = (r: GitHubReference) => d[r.number];
  assert.deepEqual(visibleReferences(rows, false, of).map((r) => r.number), ['5', '2', '6', '4', '3']);
  assert.deepEqual(visibleReferences(rows, true, of).map((r) => r.number), ['5', '2', '6', '4', '3', '1', '7']);
  const ties = [ref('A/a', '9'), ref('a/a', '12'), ref('a/a', '100')];
  assert.deepEqual(visibleReferences(ties, false, () => det()).map(r => r.number), ['100', '12', '9']);
  // Ties (no details) by repository, then numeric ID.
  assert.deepEqual(visibleReferences([ref('b/b', '1'), ref('a/a', '2')], false, () => undefined).map((r) => r.repository), ['a/a', 'b/b']);
});

test('heading by kinds; urls by the kind the text gave', () => {
  const none = () => undefined;
  assert.equal(referencesHeading([ref('a/a', '1', 'PR')], none), 'Pull Requests');
  assert.equal(referencesHeading([ref('a/a', '1', 'Issue')], none), 'Issues');
  assert.equal(referencesHeading([ref('a/a', '1')], () => det({ kind: 'PR' })), 'Pull Requests');
  assert.equal(referencesHeading([ref('a/a', '1', 'PR'), ref('a/a', '2')], none), 'Issues and PRs');
  assert.equal(referenceUrl(ref('a/a', '3', 'PR')), 'https://github.com/a/a/pull/3');
  assert.equal(referenceUrl(ref('a/a', '3')), 'https://github.com/a/a/issues/3');
});

test('state icon: the PR glyph per status', () => {
  assert.match(pullRequestSvg('open'), /Q12 3\.5 9 3\.5/);
  assert.match(pullRequestSvg('merged'), /M3\.5 5Q4 10 12 11/);
  assert.match(pullRequestSvg('closed'), /M10 2L14 6M14 2L10 6/);
  assert.match(pullRequestSvg('draft'), /stroke-dasharray="1 3"/);
  assert.match(stateIconHtml('PR', 'open'), /gh-pr/);
  assert.doesNotMatch(stateIconHtml('Issue', 'open'), /gh-pr/);
});

test('main: api.github.com with the gh token, pulls or issues, 200 only; invalid references never fetched', async () => {
  const calls: { url: string; auth?: string; accept?: string }[] = [];
  let status = 200;
  let creds = 0;
  let now = 0;
  const fake = (async (url: string, init: RequestInit) => {
    const h = init.headers as Record<string, string>;
    calls.push({ url, auth: h.Authorization, accept: h.Accept });
    return new Response(JSON.stringify(json({ head: { ref: 'f' } })), { status });
  }) as unknown as typeof fetch;
  const gh = new GitHubDirect({ fetch: fake, credential: async () => (creds++, 'tok'), now: () => now });
  const d = await gh.issue('acme/app', '7', true);
  assert.equal(d!.kind, 'PR');
  assert.deepEqual(calls[0], { url: 'https://api.github.com/repos/acme/app/pulls/7', auth: 'Bearer tok', accept: 'application/vnd.github+json' });
  await gh.issue('acme/app', '7', false);
  assert.equal(calls[1].url, 'https://api.github.com/repos/acme/app/issues/7');
  assert.equal(creds, 1, 'the token is kept a while');
  now += 61_000;
  status = 404;
  assert.equal(await gh.issue('acme/app', '7', false), null);
  assert.equal(creds, 2);
  assert.equal(await gh.issue('../etc', '7', false), null);
  assert.equal(await gh.issue('acme/app', '0', false), null);
  assert.equal(calls.length, 3);

  // Without a login: no Authorization header. A failing fetch is null.
  const anon: string[] = [];
  const gh2 = new GitHubDirect({ fetch: (async (_u: string, init: RequestInit) => {
    anon.push(String((init.headers as Record<string, string>).Authorization));
    throw new Error('offline');
  }) as unknown as typeof fetch, executable: () => false });
  assert.equal(await gh2.issue('acme/app', '1', false), null);
  assert.deepEqual(anon, ['undefined']);
  assert.deepEqual(GH_PATHS, ['/opt/homebrew/bin/gh', '/usr/local/bin/gh', '/opt/local/bin/gh']);
});
