import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import type { AgentInfo, Summary } from '../src/shared/wire.ts';
import {
  badEnvKeys, compareProjects, decodeProject, defaultName, encodeProject, envDictionary, favoritesOf, isValidEnvName, newProject, projectsOn, selectAgent,
  shortcutNumber, startConfigOf, toShared, withStartConfig, type Project,
} from '../src/renderer/new-session/model.ts';
import { mergeProjects, stampAfter, fitsServer } from '../src/renderer/new-session/sync.ts';
import { ProjectStore, ProjectSync, PROJECTS_FILE, MEMORY_FILE, SYNC_FILE } from '../src/renderer/new-session/projects.ts';
import {
  branchHelp, canSend, createRequest, effectiveMode, gitNote, latestFolder, pickerBranches, startingPlace, stepEffortLevel, switchesDirtyFolder, withModel, type StartWorld,
} from '../src/renderer/new-session/start.ts';
import { cursorAfterRemove, listing, moveCursor } from '../src/renderer/new-session/picker-model.ts';
import { canGoUp, childPath, chosenPath, validFolderName } from '../src/renderer/new-session/dirs.ts';
import { agentHint, agentRow, agentStatusLabel, anyChecking, logTail } from '../src/renderer/new-session/agent-status.ts';
import { applyBranchItem, branchMenuItems, serverMenuItems } from '../src/renderer/new-session/menus.ts';
import { scoped } from '../src/renderer/composer/format.ts';

const proj = (o: Partial<Project> & { name: string; server?: string }): Project => ({ ...newProject(o.name, o.server ?? 'S', o.folder ?? '/w/' + o.name), ...o });
const summary = (o: Partial<Summary>): Summary => ({ id: 'x', title: 't', cwd: '/w', project: 'w', createdAt: '', updatedAt: '2026-01-01T00:00:00Z', state: 'idle', live: false, permissionMode: 'default', pending: 0, messages: 1, managed: true, ...o });

function memFiles() {
  const data: Record<string, unknown> = {};
  const writes: string[] = [];
  return { data, writes, files: { read: async (n: string) => data[n], write: async (n: string, v: unknown) => void (writes.push(n), (data[n] = JSON.parse(JSON.stringify(v)))) } };
}

test('env names: letters, digits and _, not starting with a digit; the dictionary drops empty names and a later duplicate wins', () => {
  for (const k of ['A', '_x', 'PATH_2', 'a1']) assert.ok(isValidEnvName(k), k);
  for (const k of ['', '1A', 'A-B', 'É', 'A B', 'a.b']) assert.ok(!isValidEnvName(k), k);
  assert.deepEqual(badEnvKeys([{ key: '' }, { key: 'OK' }, { key: '9x' }]), ['9x']);
  assert.deepEqual(envDictionary([{ key: 'A', value: '1' }, { key: '', value: 'z' }, { key: 'A', value: '2' }]), { A: '2' });
});

test('projects: by last use, then name; favorites keep array order and starring appends; ⌥⌘ numbers 1…9', () => {
  const a = proj({ name: 'b', lastUsed: 100 });
  const b = proj({ name: 'a' });
  const c = proj({ name: 'c', lastUsed: 200 });
  const d = proj({ name: 'a2', server: 'T' });
  assert.deepEqual(projectsOn([a, b, c, d], 'S').map((p) => p.name), ['c', 'b', 'a']);
  assert.equal(compareProjects(proj({ name: 'x' }), proj({ name: 'y' })), -1);
  const s1 = { ...a, starred: true };
  const s2 = { ...c, starred: true };
  assert.deepEqual(favoritesOf([s2, b, s1]).map((p) => p.name), ['c', 'b']);
  const many = Array.from({ length: 11 }, (_, i) => proj({ name: 'p' + i, starred: true }));
  assert.equal(shortcutNumber(many, many[0].id), 1);
  assert.equal(shortcutNumber(many, many[8].id), 9);
  assert.equal(shortcutNumber(many, many[9].id), undefined);
  assert.equal(defaultName('/a/b/'), 'b');
  assert.equal(defaultName('/'), '/');
});

test('start config: switching agents keeps each one’s settings; the top level of a project is Claude’s', () => {
  let c = { worktree: false, model: 'opus', effort: 'high', permissionMode: 'plan' };
  const codex = selectAgent(c, 'codex');
  assert.deepEqual([codex.agent, codex.model, codex.effort], ['codex', '', '']);
  const back = selectAgent({ ...codex, model: 'gpt-5' }, 'claude');
  assert.deepEqual([back.agent, back.model, back.effort, back.permissionMode], [undefined, 'opus', 'high', 'plan']);
  assert.equal(back.agentDefaults!.codex.model, 'gpt-5');
  const p = withStartConfig(proj({ name: 'x' }), { ...codex, model: 'gpt-5' });
  assert.deepEqual([p.preferredAgent, p.model, p.agentDefaults!.codex.model], ['codex', 'opus', 'gpt-5']);
  const sc = startConfigOf(p);
  assert.deepEqual([sc.agent, sc.model], ['codex', 'gpt-5']);
  // projects.json round trip: ISO dates, env ids kept.
  const q = { ...p, lastUsed: Date.parse('2026-05-01T10:00:00Z'), env: [{ id: 'E1', key: 'A', value: '1' }] };
  const enc = encodeProject(q);
  assert.equal(enc.lastUsed, '2026-05-01T10:00:00Z');
  assert.deepEqual(decodeProject(JSON.parse(JSON.stringify(enc))), q);
  assert.equal(decodeProject({ name: 'no server' }), undefined);
});

test('sync: newer side wins; the first sync takes the union and keeps a star from either side; older servers are never pushed to', () => {
  const mine = [toShared(proj({ id: 'A', name: 'a', folder: '/a' })), toShared(proj({ id: 'B', name: 'b', folder: '/b', starred: true }))];
  const theirs = [toShared(proj({ id: 'X', name: 'b2', folder: '/b' })), toShared(proj({ id: 'C', name: 'c', folder: '/c' }))];
  const first = mergeProjects(mine, theirs, 50, undefined, 1000);
  assert.deepEqual(first.replace!.map((p) => [p.id, p.starred]), [['X', true], ['C', false], ['A', false]]);
  assert.equal(first.at, 1000);
  assert.equal(first.push, true);
  // Nothing new here: take theirs as is, at their stamp, no push.
  const same = mergeProjects([], theirs, 50, undefined, 1000);
  assert.deepEqual([same.at, same.push, same.replace?.length], [50, false, 2]);
  assert.deepEqual(mergeProjects(mine, theirs, 900, 800), { replace: theirs, at: 900, push: false });
  assert.deepEqual(mergeProjects(mine, theirs, 700, 800), { push: true });
  assert.deepEqual(mergeProjects(mine, theirs, 800, 800), { push: false });
  assert.deepEqual(mergeProjects(mine, undefined, 0, undefined), { push: false });
  assert.equal(stampAfter(5000, 1000), 5001);
  assert.equal(stampAfter(10, 1000), 1000);
  assert.ok(fitsServer(mine));
  assert.ok(!fitsServer(Array.from({ length: 1001 }, (_, i) => ({ ...mine[0], id: String(i) }))));
  assert.ok(!fitsServer([{ ...mine[0], name: 'x'.repeat(1_000_001) }]));
});

test('store: remember makes settings the defaults and the place the last one; star order; recent folders hidden; changes stamped and pushed', async () => {
  const m = memFiles();
  let now = 10_000;
  const store = new ProjectStore(m.files, () => now);
  await store.load();
  const sent: { server: string; at: number; n: number }[] = [];
  const sync = new ProjectSync(store, async (server, u) => void sent.push({ server, at: u.at!.projects!, n: u.projects!.length }), () => now);
  const a = proj({ name: 'a', folder: '/a' });
  store.save(a);
  assert.equal(sent.length, 0, 'never synced: nothing to stamp yet');
  // The server's first layout: ours are added to its list and sent.
  sync.layout('S', { at: { pinned: 0, archived: 0, groupOrder: 0, projects: 0 }, projects: [] });
  assert.deepEqual(sent.at(-1), { server: 'S', at: 10_000, n: 1 });
  assert.equal(store.syncedAt.S, 10_000);
  now = 20_000;
  store.setStarred(a.id, true);
  assert.deepEqual(sent.at(-1), { server: 'S', at: 20_000, n: 1 });
  const b = proj({ name: 'b', folder: '/b' });
  store.save(b);
  store.setStarred(b.id, true);
  store.setStarred(a.id, false);
  store.setStarred(a.id, true);
  assert.deepEqual(store.favorites.map((p) => p.name), ['b', 'a'], 'restarred goes last');
  // remember: a project's settings and last use; a folder's settings in new-session.json.
  now = 30_000;
  store.remember({ server: 'S', folder: '/a', project: a.id }, { worktree: true, branch: 'dev', model: 'opus', effort: 'max', permissionMode: 'plan', agent: 'codex' });
  const a2 = store.project(a.id)!;
  assert.deepEqual([a2.lastUsed, a2.worktree, a2.branch, a2.preferredAgent], [30_000, true, 'dev', 'codex']);
  assert.deepEqual(store.lastTarget, { server: 'S', folder: '/a', project: a.id });
  store.hideRecent('S', '/tmp/x');
  assert.deepEqual(store.shownRecent(['/tmp/x', '/tmp/y'], 'S'), ['/tmp/y']);
  store.remember({ server: 'S', folder: '/tmp/x' }, { worktree: false, model: 'm', effort: '', permissionMode: '' });
  assert.deepEqual(store.shownRecent(['/tmp/x'], 'S'), ['/tmp/x'], 'starting there brings it back');
  assert.equal(store.config({ server: 'S', folder: '/tmp/x' }).model, 'm');
  store.hideRecent('S', '/q');
  store.showHiddenRecent('S');
  assert.deepEqual(store.shownRecent(['/q'], 'S'), ['/q']);
  // rememberPlace writes only on a change.
  const before = m.writes.length;
  store.rememberPlace({ server: 'S', folder: '/tmp/x' });
  assert.equal(m.writes.length, before);
  store.rememberPlace({ server: 'S', folder: '/b', project: b.id });
  assert.equal(m.writes.at(-1), MEMORY_FILE);
  // Files on disk: what another store reads back.
  const other = new ProjectStore(m.files);
  await other.load();
  assert.deepEqual(other.projects.map((p) => p.name).sort(), ['a', 'b']);
  assert.deepEqual(other.lastTarget, { server: 'S', folder: '/b', project: b.id });
  assert.equal((m.data[SYNC_FILE] as Record<string, number>).S, store.syncedAt.S);
  // A newer server list replaces ours; an edit in another window is stamped and sent from here.
  sync.layout('S', { at: { pinned: 0, archived: 0, groupOrder: 0, projects: 99_000 }, projects: [toShared(proj({ id: 'Z', name: 'z', folder: '/z' }))] });
  assert.deepEqual(store.projectsOn('S').map((p) => p.name), ['z']);
  assert.equal(store.syncedAt.S, 99_000);
  now = 40_000;
  const edited = [encodeProject(proj({ id: 'Z', name: 'renamed', folder: '/z', server: 'S' }))];
  store.adoptFile(PROJECTS_FILE, edited);
  assert.equal(store.projectsOn('S')[0].name, 'renamed');
  assert.deepEqual(sent.at(-1), { server: 'S', at: 99_001, n: 1 }, 'stamped after the server’s stamp');
  // A server without projects in its layout is never sent to.
  const n = sent.length;
  sync.layout('OLD', { at: { pinned: 0, archived: 0, groupOrder: 0 } } as never);
  store.save(proj({ name: 'o', server: 'OLD' }));
  assert.equal(sent.length, n);
});

const world = (o: Partial<StartWorld> = {}): StartWorld => ({
  servers: ['S', 'T'],
  session: () => undefined,
  project: () => undefined,
  projectAt: () => undefined,
  projectsOn: () => [],
  config: () => ({ worktree: false, model: 'remembered', effort: '', permissionMode: '' }),
  latestFolder: () => undefined,
  ...o,
});

test('starting place: parent, then template, then the last place, the first project, the latest session’s folder, nothing', () => {
  const p = proj({ name: 'p', server: 'T', folder: '/p', model: 'pm' });
  const parent = summary({ id: 'P', cwd: '/par', agent: 'codex', tag: 'G' });
  const r1 = startingPlace({ parent: { server: 'S', session: 'P' }, group: 'other' }, world({ session: (_s, id) => (id === 'P' ? parent : undefined) }));
  assert.deepEqual([r1.target, r1.config.agent, r1.group, r1.parent], [{ server: 'S', folder: '/par' }, 'codex', 'G', { server: 'S', session: 'P' }]);
  const r2 = startingPlace({ template: { server: 'S', session: 'X' }, folder: '/proj', group: 'g' }, world({ session: () => summary({ cwd: '/tmpl' }) }));
  assert.deepEqual([r2.target, r2.group], [{ server: 'S', folder: '/proj' }, 'g']);
  const r2b = startingPlace({ template: { server: 'S', session: 'X' } }, world({ session: () => summary({ cwd: '/tmpl' }), projectAt: (_s, f) => (f === '/tmpl' ? p : undefined) }));
  assert.deepEqual(r2b.target, { server: 'T', folder: '/p', project: p.id }, 'a folder that is a project is that project');
  const r3 = startingPlace({}, world({ lastTarget: { server: 'T', folder: '/last' }, projectsOn: () => [p] }));
  assert.deepEqual([r3.target, r3.config.model], [{ server: 'T', folder: '/last' }, 'remembered']);
  const r3b = startingPlace({}, world({ lastTarget: { server: 'GONE', folder: '/last' }, projectsOn: (s) => (s === 'T' ? [p] : []) }));
  assert.deepEqual([r3b.target?.project, r3b.config.model], [p.id, 'pm'], 'a last place on a removed server is skipped');
  const r4 = startingPlace({}, world({ latestFolder: (s) => (s === 'T' ? '/latest' : undefined) }));
  assert.deepEqual(r4.target, { server: 'T', folder: '/latest' });
  assert.equal(startingPlace({}, world()).target, null);
  assert.equal(latestFolder([summary({ cwd: '/old', updatedAt: '2026-01-01T00:00:00Z' }), summary({ cwd: '/ssh', updatedAt: '2026-03-01T00:00:00Z', sshHost: 'h' }), summary({ cwd: '/new', updatedAt: '2026-02-01T00:00:00Z' })], (s) => !!s.sshHost), '/new');
});

test('create request: agent omitted for Claude, mode never empty, branch only when it changes something, worktree, env and images', () => {
  const git = { isRepo: true, current: 'main', branches: ['main', 'dev'], dirty: false };
  const base = { target: { server: 'S', folder: '/w' }, git, text: '  hi\n', mode: 'default', group: '', env: {}, images: [] };
  const claude = createRequest({ ...base, config: { worktree: false, model: '', effort: '', permissionMode: '' } });
  assert.deepEqual(claude, { cwd: '/w', prompt: 'hi', model: '', effort: '', permissionMode: 'default', title: '' });
  const codex = createRequest({ ...base, config: { agent: 'codex', worktree: false, branch: 'dev', model: 'gpt', effort: 'high', permissionMode: '' }, mode: 'on-request', parentId: 'P', group: 'G', env: { A: '1' }, images: [{ mediaType: 'image/png', data: 'x' }] });
  assert.deepEqual(codex, { cwd: '/w', prompt: 'hi', model: 'gpt', effort: 'high', permissionMode: 'on-request', title: '', agent: 'codex', parentId: 'P', tag: 'G', branch: 'dev', env: { A: '1' }, images: [{ mediaType: 'image/png', data: 'x' }] });
  assert.equal(createRequest({ ...base, config: { worktree: false, branch: 'main', model: '', effort: '', permissionMode: '' } }).branch, undefined, 'the current branch without a worktree');
  const wt = createRequest({ ...base, config: { agent: 'agy', worktree: true, branch: 'main', model: '', effort: '', permissionMode: '' } });
  assert.deepEqual([wt.branch, wt.worktree, wt.agent], ['main', true, 'agy']);
  const noRepo = createRequest({ ...base, git: { isRepo: false, branches: [] }, config: { worktree: true, branch: 'dev', model: '', effort: '', permissionMode: '' } });
  assert.deepEqual([noRepo.branch, noRepo.worktree], [undefined, undefined]);
  // Defaults per agent: Claude the server's, Codex on-request, Antigravity default.
  const info = { models: [], effortLevels: [], permissionModes: [], defaultPermissionMode: 'acceptEdits', name: '', hostname: '', os: '', arch: '', version: '', claudeVersion: '', home: '' };
  assert.equal(effectiveMode({ permissionMode: '' }, scoped(info, 'claude')), 'acceptEdits');
  assert.equal(effectiveMode({ permissionMode: '' }, scoped(info, 'codex')), 'on-request');
  assert.equal(effectiveMode({ permissionMode: '' }, scoped(info, 'agy')), 'default');
  assert.equal(effectiveMode({ permissionMode: 'plan' }, scoped(info, 'claude')), 'plan');
  const ok = { hasText: true, images: 0, creating: false, folder: '/w', online: true, canStart: true };
  assert.ok(canSend(ok));
  assert.ok(canSend({ ...ok, hasText: false, images: 1 }));
  for (const k of [{ hasText: false }, { creating: true }, { folder: '' }, { online: false }, { canStart: false }]) assert.ok(!canSend({ ...ok, ...k }), JSON.stringify(k));
});

test('branch menu: picker branches, dirty-folder warning, help, worktree toggle; model change resets an unsupported effort; effort steps through Default', () => {
  const git = { isRepo: true, current: 'main', branches: ['main', 'dev'], dirty: true };
  assert.deepEqual(pickerBranches(git, 'old'), ['old', 'main', 'dev']);
  assert.deepEqual(pickerBranches(git, 'dev'), ['main', 'dev']);
  const c = { worktree: false, model: '', effort: '', permissionMode: '' };
  assert.ok(switchesDirtyFolder({ ...c, branch: 'dev' }, git));
  assert.ok(!switchesDirtyFolder({ ...c, branch: 'main' }, git));
  assert.ok(!switchesDirtyFolder({ ...c, branch: 'dev', worktree: true }, git));
  assert.equal(branchHelp({ ...c, branch: 'dev' }, git), 'Switches the folder to dev (it has uncommitted changes)');
  assert.equal(branchHelp(c, git), 'Works in the folder itself');
  assert.equal(branchHelp({ ...c, worktree: true, agent: 'codex' }, git), 'New worktree in .binary/worktrees on branch codex/<name> from main');
  const items = branchMenuItems({ branch: undefined, worktree: false }, git);
  assert.deepEqual(items.map((i) => ('label' in i ? i.label : '-')), ['Start From', 'Current (main)', 'main', 'dev', '-', 'New Worktree for Each Session']);
  assert.deepEqual(applyBranchItem({ branch: undefined, worktree: false }, 'branch:dev'), { branch: 'dev', worktree: false });
  assert.deepEqual(applyBranchItem({ branch: 'dev', worktree: false }, 'branch:'), { branch: undefined, worktree: false });
  assert.deepEqual(applyBranchItem({ branch: 'dev', worktree: false }, 'worktree'), { branch: 'dev', worktree: true });
  assert.equal(gitNote({ git: { isRepo: false, branches: [] }, folder: '/x', worktree: false, agent: 'claude' })!.text, 'Not a git repository: branch and worktree are off.');
  assert.deepEqual(gitNote({ git, folder: '/x', branch: 'dev', worktree: false, agent: 'claude' }), { text: 'Sessions switch the folder to dev first; it has uncommitted changes, so that will fail.', warning: true });
  const info = { models: [{ value: 'small', displayName: 'Small', supportedEffortLevels: ['low', 'medium'] }, { value: 'big', displayName: 'Big' }], effortLevels: ['low', 'medium', 'high', 'max'], permissionModes: [], defaultPermissionMode: 'default' };
  assert.equal(withModel({ ...c, effort: 'max' }, 'small', info).effort, '');
  assert.equal(withModel({ ...c, effort: 'low' }, 'small', info).effort, 'low');
  assert.equal(withModel({ ...c, effort: 'max' }, 'big', info).effort, 'max');
  assert.equal(stepEffortLevel(['low', 'high'], '', 1), 'low');
  assert.equal(stepEffortLevel(['low', 'high'], 'low', -1), '');
  assert.equal(stepEffortLevel(['low', 'high'], 'high', 1), 'high');
  assert.deepEqual(serverMenuItems([{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }, { id: 'c', name: 'C' }], new Set(['a']), 'c').map((i) => ('label' in i ? i.label : '')), ['B', 'C', 'A (hidden)']);
});

test('picker: sections, search over name and folder, recent folders minus projects and hidden ones; the cursor', () => {
  const ps = [proj({ name: 'Alpha', folder: '/w/alpha', starred: true }), proj({ name: 'Beta', folder: '/w/beta' })];
  const l = listing(ps, ['/w/beta', '/w/gamma', '/w/hidden'], (d) => d.filter((x) => x !== '/w/hidden'), '');
  assert.deepEqual([l.favs.map((p) => p.name), l.rest.map((p) => p.name), l.dirs, l.hidden], [['Alpha'], ['Beta'], ['/w/gamma'], 1]);
  assert.equal(l.items.length, 3);
  const s = listing(ps, ['/w/gamma'], (d) => d, ' GAM ');
  assert.deepEqual([s.favs.length, s.rest.length, s.dirs], [0, 0, ['/w/gamma']]);
  assert.deepEqual(listing(ps, [], (d) => d, 'w/b').rest.map((p) => p.name), ['Beta'], 'matches the folder');
  assert.equal(moveCursor(l.items, null, 1), l.items[0].id);
  assert.equal(moveCursor(l.items, null, -1), l.items[2].id);
  assert.equal(moveCursor(l.items, l.items[2].id, 1), l.items[2].id);
  assert.equal(cursorAfterRemove(l.items, l.items[2].id, l.items[2].id), l.items[1].id);
  assert.equal(cursorAfterRemove(l.items, l.items[0].id, l.items[2].id), l.items[0].id);
  // 1,000 projects and a search: fast enough to run on every keystroke.
  const many = Array.from({ length: 1000 }, (_, i) => proj({ name: 'project ' + i, folder: '/srv/work/project-' + i, starred: i % 10 === 0 }));
  const t0 = performance.now();
  for (const q of ['p', 'pr', 'pro', 'proj', 'project 9', 'project 99']) listing(many, [], (d) => d, q);
  assert.ok(performance.now() - t0 < 50, 'six searches over 1,000 projects');
});

test('directory paths: folder names, joining, up at the root, the chosen path', () => {
  assert.ok(validFolderName(' new '));
  for (const n of ['', '   ', 'a/b', '/']) assert.ok(!validFolderName(n), n);
  assert.equal(childPath('/a/b', ' c '), '/a/b/c');
  assert.equal(childPath('/a/b/', 'c'), '/a/b/c');
  assert.equal(childPath('/', 'c'), '/c');
  assert.ok(!canGoUp({ parent: '' }));
  assert.ok(canGoUp({ parent: '/' }));
  assert.equal(chosenPath({ path: '/a' }, null), '/a');
  assert.equal(chosenPath({ path: '/a' }, '/a/b'), '/a/b');
  assert.equal(chosenPath(null, null), null);
});

test('agents: status labels, row detail and badge, buttons, hints, update outcomes, the log', () => {
  const a = (o: Partial<AgentInfo>): AgentInfo => ({ id: 'codex', status: 'ready', models: [], effortLevels: [], permissionModes: [], canFork: true, ...o });
  const labels = ['ready', 'missing', 'checking', 'login', 'disabled', 'error'].map((s) => agentStatusLabel(a({ status: s as AgentInfo['status'] })));
  assert.deepEqual(labels, ['Available', 'Not installed', 'Checking…', 'Sign in required', 'Disabled', 'Unavailable']);
  assert.equal(agentStatusLabel(undefined), 'Unavailable');
  const r = agentRow('codex', a({ version: '1.0', upgrade: { supported: true, status: 'idle', updateAvailable: true, latestVersion: '1.1' } }));
  assert.deepEqual([r.detail, r.badge, r.enabled], ['1.0', '→ 1.1', true]);
  const sdk = agentRow('claude', a({ version: '2.1.355', upgrade: {
    supported: true, status: 'idle', sdkVersion: '0.3.355', autoUpdate: true, latestVersion: '0.3.358', updateAvailable: true,
  } }));
  assert.deepEqual([sdk.detail, sdk.badge], ['2.1.355 · SDK 0.3.355', '→ SDK 0.3.358']);
  const current = agentRow('agy', a({ version: '1.6.3', upgrade: { supported: true, status: 'idle', latestVersion: '1.6.3', updateAvailable: false } }));
  assert.deepEqual([current.detail, current.badge], ['1.6.3 · Up to date', undefined]);
  assert.equal(agentRow('claude', a({ upgrade: { supported: false, status: 'idle', reason: 'Bundled' } })).detail, 'Managed by Binary');
  assert.equal(agentRow('agy', a({ upgrade: { supported: true, status: 'idle', checkedAt: 'today' } })).detail, 'Could not check for updates');
  assert.equal(agentRow('codex', a({ upgrade: { supported: true, status: 'idle' } })).detail, 'Not checked');
  assert.equal(agentRow('codex', a({ upgrade: { supported: true, status: 'checking', updateAvailable: true } })).badge, undefined);
  assert.equal(agentRow('codex', a({ upgrade: { supported: true, status: 'idle', updateAvailable: true } })).badge, 'Update available');
  const up = agentRow('codex', a({ upgrade: { supported: true, status: 'upgrading', output: 'a\nb\n' } }));
  assert.deepEqual([up.upgrading, up.badge, up.toggleLocked, up.log], [true, undefined, true, true]);
  assert.equal(agentRow('codex', a({ status: 'login' })).command!.text, 'Run codex login on this server and refresh.');
  assert.equal(agentRow('agy', a({ id: 'agy', status: 'login' })).command!.command, 'agy login --no-browser');
  assert.equal(agentRow('agy', a({ id: 'agy', status: 'missing' })).command!.text, 'Install agy on this server and refresh.');
  assert.equal(agentRow('codex', a({ status: 'disabled', upgrade: { supported: true, status: 'idle', updateAvailable: true } })).badge, undefined);
  assert.equal(agentRow('codex', a({ upgrade: { supported: false, reason: 'Installed by Homebrew', status: 'idle' } })).reason, 'Installed by Homebrew');
  assert.equal(agentRow('codex', a({ upgrade: { supported: true, status: 'error', error: 'boom' } })).error, 'boom');
  assert.equal(logTail('1\n2\n3\n4\n5\n6\n7\n'), '3\n4\n5\n6\n7');
  assert.ok(anyChecking([a({ upgrade: { supported: true, status: 'checking' } })], false));
  assert.ok(!anyChecking([a({})], false));
  assert.match(agentHint('agy'), /^Only CLI and ACP sessions/);
});

test('strings: every tr() key of the new-session views is in the Swift zh-Hans table, but the listed new ones', () => {
  const root = new URL('../', import.meta.url);
  const zh = JSON.parse(readFileSync(new URL('../client/Resources/zh-Hans.json', root), 'utf8'));
  const NEW = new Set<string>();
  const missing: string[] = [];
  for (const f of readdirSync(new URL('src/renderer/new-session/', root))) {
    const src = readFileSync(new URL('src/renderer/new-session/' + f, root), 'utf8');
    for (const m of src.matchAll(/\btr\(\s*(['"])((?:\\.|(?!\1).)*)\1/g)) {
      const k = m[2].replace(/\\'/g, "'").replace(/\\n/g, '\n');
      if (!(k in zh) && !NEW.has(k)) missing.push(`${k} (${f})`);
    }
  }
  assert.deepEqual(missing, []);
});
