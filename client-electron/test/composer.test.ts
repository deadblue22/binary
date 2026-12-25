// The composer's rules, without a window: placeholder and banners, slash
// command matching and keys, the model ladder and the effort / model steps
// with their pauses, the HUD, attachment limits and the image pipeline's
// decisions, permission answers per card kind and agent, draft timings.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Summary, PermissionRequest, SlashCommand } from '../src/shared/wire.ts';
import { banner, canStart, cost, contextText, effortSetting, heldHint, modelLabel, modelSetting, modeLabel, modesFor, nativeId, placeholder, processLabel, queuedPreview, resumeCommand, scoped, sendHelp, levelsFor, supportsFast, unrestricted } from '../src/renderer/composer/format.ts';
import { acceptCommand, matchCommands, slashKey, slashQuery, SlashSuggestions, windowStart } from '../src/renderer/composer/slash.ts';
import { ladderIndex, ladderRows, nextEffort, SettingSteps, StepHud, version, type HudState, type StepSource } from '../src/renderer/composer/steps.ts';
import { addWithin, afterPng, fitSize, kindOf, passesThrough, pasteChoice, prepare, fitsLimit, PICK_EXTENSIONS, type ImageWorkerApi } from '../src/renderer/composer/attachments.ts';
import { cardKind, complete, deny, describeSuggestions, keepPlanning, noAnswers, pick, questions, skipQuestions, submitAnswers, toolCard, typeOther } from '../src/renderer/composer/permissions.ts';
import { ComposerBuffer, ComposerDrafts, type Timers } from '../src/renderer/composer/drafts.ts';
import { listBreak, listItems } from '../src/renderer/composer/list-break.ts';

test('the marker becomes active after whitespace and stays active as the item grows', () => {
  for (const text of ['1.', '-', 'text - ', '1.2 ', '2026. report', '~~~\n- ', '```md\n1. code']) {
    assert.deepEqual([...listItems(text)], [], text);
  }
  const draft = '1. 第一项\n  - 子项\n```\n1. code\n```\n009) \n* [x] done\n+ ';
  const spans = [...listItems(draft)].map(({ start, indent, marker }) => {
    const from = start + indent.length;
    return draft.slice(from, from + marker.length);
  });
  assert.deepEqual(spans, ['1.', '-', '009)', '*', '+']);
});

test('list breaks preserve indentation and marker style, increment numbers and clear checkboxes', () => {
  for (const [text, next] of [
    ['1. 第一项', '2. '], ['计划\n  9. 复核', '  10. '], ['009) item', '010) '],
    ['- task', '- '], ['\t* item', '\t* '], ['  +  [x] done', '  +  [ ] '],
    ['```\n- code\n```\n- item', '- '],
  ]) assert.deepEqual(listBreak(text, text.length), { from: text.length, insert: '\n' + next }, text);
  assert.deepEqual(listBreak('- abcdef', 5), { from: 5, insert: '\n- ' });
  assert.deepEqual(listBreak('1. A\n2. \nnext', 8), { from: 5, insert: '' });
  assert.deepEqual(listBreak('  - [ ] ', 8), { from: 0, insert: '' });
});

test('list breaks skip prose, code fences and the start of an existing item', () => {
  for (const text of ['', 'hello - there', '1.2', '---', '-x', '2026. report', '```md\n- item', '~~~\n```\n1. item']) {
    assert.equal(listBreak(text, text.length), null, text);
  }
  assert.equal(listBreak('- untouched', 2), null);
});

const summary = (extra: Partial<Summary> = {}): Summary => ({
  id: 's1', title: 'T', cwd: '/w', project: 'w', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', state: 'idle', live: true,
  permissionMode: 'default', pending: 0, messages: 0, managed: true, ...extra,
});

/** A clock for timers: advance(ms) runs what falls due, in order. */
function clock() {
  let now = 0;
  let id = 0;
  const due = new Map<number, { at: number; f: () => void }>();
  const timers: Timers & { set: typeof setTimeout; clear: typeof clearTimeout } = {
    set: ((f: () => void, ms: number) => {
      due.set(++id, { at: now + ms, f });
      return id as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout,
    clear: ((t: unknown) => void due.delete(t as number)) as typeof clearTimeout,
  };
  return {
    timers,
    async advance(ms: number) {
      const end = now + ms;
      for (;;) {
        const next = [...due.entries()].filter(([, d]) => d.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) break;
        due.delete(next[0]);
        now = next[1].at;
        next[1].f();
        await new Promise((r) => setImmediate(r));
      }
      now = end;
    },
  };
}

// ---- placeholder, banners, words --------------------------------------------------

test('placeholder: first match of agent, held mid-turn, busy, not live, else', () => {
  assert.equal(placeholder(summary({ agent: 'codex', state: 'running' })), 'Message Codex…');
  assert.equal(placeholder(summary({ agent: 'agy' })), 'Message Antigravity…');
  assert.equal(placeholder(summary({ state: 'external', external: { busy: true, holder: 'terminal' } })), 'Message… sent when Terminal finishes this turn');
  // Held, but only a background task keeps it busy: not mid-turn.
  assert.equal(placeholder(summary({ state: 'external', live: false, external: { busy: true, background: true, holder: 'desktop' } })), 'Message Claude… (resumes the session)');
  assert.equal(placeholder(summary({ state: 'running' })), 'Claude is working — keep typing, messages queue up…');
  assert.equal(placeholder(summary({ state: 'waiting', live: false })), 'Claude is working — keep typing, messages queue up…');
  assert.equal(placeholder(summary({ live: false })), 'Message Claude… (resumes the session)');
  assert.equal(placeholder(summary()), 'Message Claude…');
  assert.equal(placeholder(undefined), 'Message Claude…');
  assert.equal(sendHelp(summary({ state: 'running' })), 'Queue: sent after the current turn');
  assert.equal(sendHelp(summary({ state: 'external', external: { busy: true, holder: 'ide' } })), 'Queue: sent when IDE finishes this turn (↩)');
  assert.equal(sendHelp(summary()), 'Send (↩) · ⇧↩ or ⌥↩ for a new line');
});

test('banner above the box: hold hint, then the external warning, then the error', () => {
  const held = banner(summary({ state: 'external', external: { busy: false, holder: 'tmux' } }));
  assert.deepEqual(held, { kind: 'hold', text: 'Also open in tmux. Before continuing there, exit claude there and resume.', icon: 'rectangle.split.3x1' });
  assert.equal(heldHint({ busy: false, holder: 'desktop' }), 'Also open in Claude desktop. Before continuing there, close and reopen it there.');
  assert.equal(heldHint({ busy: true, holder: 'desktop' }), 'Claude desktop is working on a turn. What you send here waits and goes out when it finishes.');
  assert.equal(banner(summary({ state: 'external' }))?.kind, 'external');
  assert.deepEqual(banner(summary({ state: 'error', error: 'boom' })), { kind: 'error', text: 'boom' });
  assert.equal(banner(summary({ state: 'error' })), null);
  assert.equal(banner(summary()), null);
  // Old servers' read-only history marked external counts as idle.
  assert.equal(banner(summary({ state: 'external', requiresHandoff: true })), null);
});

test('words: modes per agent, risky modes, models, effort settings, cost, context, resume command', () => {
  assert.equal(modeLabel('default'), 'Ask every time');
  assert.equal(modeLabel('default', 'agy'), 'Request Review');
  assert.equal(modeLabel('auto', 'agy'), 'Auto');
  assert.equal(modeLabel('auto'), 'Auto-approve (classifier)');
  assert.equal(modeLabel('on-request', 'codex'), 'Ask for approval');
  assert.equal(modeLabel('weird'), 'weird');
  assert.equal(modeLabel(''), 'Default');
  assert.deepEqual(['bypassPermissions', 'full-access', 'turbo', 'plan'].map(unrestricted), [true, true, true, false]);
  const info = { name: 'x', hostname: '', os: '', arch: '', version: '', claudeVersion: '', home: '', defaultPermissionMode: 'default',
    models: [{ value: 'default', displayName: 'Default' }, { value: 'opus', displayName: 'Opus', supportedEffortLevels: ['low', 'high'] }],
    effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'], permissionModes: ['default', 'plan'],
    agents: [{ id: 'codex' as const, status: 'ready' as const, models: [{ value: 'gpt', displayName: 'GPT' }], effortLevels: ['low', 'high'], permissionModes: ['on-request', 'read-only'], canFork: false },
      { id: 'agy' as const, status: 'missing' as const, models: [], effortLevels: [], permissionModes: [], canFork: false }] };
  const fast = { ...info, models: [{ value: 'x', displayName: 'X', isDefault: true, supportsFastMode: true }] };
  assert.equal(supportsFast(scoped(fast, 'claude'), 'x'), false, 'old server');
  const capable = { ...fast, fastMode: true };
  assert.equal(supportsFast(scoped(capable, 'claude'), 'x'), true);
  assert.equal(supportsFast(scoped(capable, 'claude'), 'unknown'), false);
  assert.equal(supportsFast(scoped(capable, 'codex', { models: fast.models }), ''), true);
  assert.equal(supportsFast(scoped(capable, 'agy', { models: fast.models }), 'x'), false);
  const claude = scoped(info, 'claude');
  assert.deepEqual(modesFor(claude), ['default', 'plan']);
  assert.deepEqual(levelsFor(claude, 'opus'), ['low', 'high']);
  assert.deepEqual(levelsFor(claude, 'sonnet'), ['low', 'medium', 'high', 'xhigh', 'max']);
  const codex = scoped(info, 'codex');
  assert.deepEqual(codex.permissionModes, ['on-request', 'read-only']);
  assert.equal(codex.defaultPermissionMode, 'on-request');
  assert.deepEqual(scoped(info, 'codex', { models: [] }).models, [], 'the session options win');
  assert.equal(canStart(info, 'codex'), true);
  assert.equal(canStart(info, 'agy'), false);
  assert.equal(canStart({ ...info, agents: undefined }, 'codex'), false, 'an older server runs Claude only');
  assert.deepEqual(modesFor(scoped({ ...info, permissionModes: [] }, 'claude')), ['default', 'acceptEdits', 'plan', 'auto', 'dontAsk', 'bypassPermissions']);
  assert.equal(modelLabel('opus', claude), 'Opus');
  assert.equal(modelLabel('claude-sonnet-4-5', claude), 'sonnet-4-5');
  assert.deepEqual(modelSetting('', 'opus', claude), { note: 'Default', value: 'Opus' });
  assert.deepEqual(modelSetting('default', undefined, claude), { value: 'Default' });
  assert.deepEqual(effortSetting('', 'high'), { note: 'Default', value: 'High' });
  assert.deepEqual(effortSetting('xhigh', 'high'), { value: 'XHigh' });
  assert.equal(cost(0), undefined);
  assert.equal(cost(0.004), '$0.0040');
  assert.equal(cost(1.5), '$1.50');
  assert.equal(contextText({ percent: 41.6, tokens: 84_200, max: 1_200_000 }), '42% · 84k / 1.2M');
  assert.equal(nativeId({ id: 'codex-abc', agent: 'codex' }), 'abc');
  assert.equal(resumeCommand({ id: 'x1', cwd: '/a b/c', agent: undefined }), "cd '/a b/c' && claude --resume x1");
  assert.equal(resumeCommand({ id: 'agy-9', cwd: '/w', agent: 'agy' }), 'cd /w && agy --resume 9');
  assert.equal(queuedPreview({ text: 'a\nb' } as never), 'a b');
  assert.equal(queuedPreview({ text: '', images: 1 } as never), '1 image');
  assert.equal(queuedPreview({ images: 3 } as never), '3 images');
  assert.equal(processLabel(summary({ live: true })), 'Process idle');
  assert.equal(processLabel(summary({ tasks: [{ id: 't', type: 'shell', description: '', startedAt: '' }] })), '1 background task');
  assert.equal(processLabel(summary({ state: 'running' })), 'Running');
});

// ---- slash commands --------------------------------------------------------------

const cmd = (name: string, extra: Partial<SlashCommand> = {}): SlashCommand => ({ name, description: '', ...extra });

test('slash: the query, matching tiers in server order, the window, what picking fills in', () => {
  assert.equal(slashQuery('/comp'), 'comp');
  assert.equal(slashQuery('/'), '');
  assert.equal(slashQuery('/compact now'), null);
  assert.equal(slashQuery('hi /x'), null);
  const list = [cmd('review'), cmd('code-review', { aliases: ['rev'] }), cmd('pr'), cmd('prev'), cmd('re'), cmd('reset', { aliases: ['wipe'] })];
  assert.deepEqual(matchCommands(list, 're').map((c) => c.name), ['re', 'review', 'reset', 'code-review', 'prev']);
  assert.deepEqual(matchCommands(list, 'REV').map((c) => c.name), ['review', 'code-review', 'prev'], 'alias prefix before contains');
  assert.deepEqual(matchCommands(list, 'wi').map((c) => c.name), ['reset']);
  assert.equal(matchCommands(list, '').length, list.length);
  assert.equal(windowStart(3), 0);
  assert.equal(windowStart(10), 3);
  assert.deepEqual(acceptCommand(cmd('compact', { argumentHint: '<instructions>' }), true), { text: '/compact ' });
  assert.deepEqual(acceptCommand(cmd('exit', { argumentHint: '' }), true), { text: '/exit' });
  assert.deepEqual(acceptCommand(cmd('mcp'), true), { mcp: true });
  assert.deepEqual(acceptCommand(cmd('mcp'), false), { text: '/mcp' });
});

test('slash keys: IME composition, Esc, wrapping arrows, Tab, ↩ fills then sends, the MCP list', () => {
  const shown = [cmd('compact', { argumentHint: '<i>' }), cmd('code-review'), cmd('mcp')];
  const ctx = { open: true, shown, selected: 0, query: 'c', inSession: true };
  assert.deepEqual(slashKey({ key: 'Enter', composing: true }, ctx), { type: 'none' }, 'the input method owns the key');
  assert.deepEqual(slashKey({ key: 'Escape' }, ctx), { type: 'dismiss' });
  assert.deepEqual(slashKey({ key: 'ArrowUp' }, ctx), { type: 'select', index: 2 });
  assert.deepEqual(slashKey({ key: 'ArrowDown' }, { ...ctx, selected: 2 }), { type: 'select', index: 0 });
  assert.deepEqual(slashKey({ key: 'Tab' }, { ...ctx, selected: 1 }), { type: 'replace', text: '/code-review ' });
  assert.deepEqual(slashKey({ key: 'Enter' }, ctx), { type: 'replace', text: '/compact ' });
  assert.deepEqual(slashKey({ key: 'Enter' }, { ...ctx, selected: 1 }), { type: 'replace', text: '/code-review' });
  assert.deepEqual(slashKey({ key: 'Enter' }, { ...ctx, selected: 1, query: 'code-review' }), { type: 'none' }, 'already filled in: the box sends');
  assert.deepEqual(slashKey({ key: 'Enter' }, { ...ctx, selected: 2 }), { type: 'openMcp' });
  assert.deepEqual(slashKey({ key: 'Enter', shift: true }, ctx), { type: 'none' });
  assert.deepEqual(slashKey({ key: 'ArrowDown' }, { ...ctx, open: false }), { type: 'none' });
  const servers = [{ name: 'a', status: 'connected', tools: 1 }, { name: 'b', status: 'disabled', tools: 0 }];
  const mcp = { ...ctx, open: false, mcp: { servers, selected: 0, boxEmpty: true } };
  assert.deepEqual(slashKey({ key: 'ArrowUp' }, mcp), { type: 'mcpSelect', index: 1 });
  assert.deepEqual(slashKey({ key: 'Enter' }, mcp), { type: 'mcpReconnect', index: 0 });
  assert.deepEqual(slashKey({ key: 'Enter' }, { ...mcp, mcp: { ...mcp.mcp, selected: 1 } }), { type: 'mcpSelect', index: 1 }, 'a disabled server is not reconnected');
  assert.deepEqual(slashKey({ key: 'Enter' }, { ...mcp, mcp: { ...mcp.mcp, boxEmpty: false } }), { type: 'none' });
  assert.deepEqual(slashKey({ key: 'Escape' }, mcp), { type: 'closeMcp' });
});

test('slash list: loads per session, again after 30 s, keeps the old list on failure', async () => {
  let t = 0;
  const s = new SlashSuggestions(() => t);
  let calls = 0;
  let fail = false;
  const loader = async () => {
    calls++;
    return fail ? null : [cmd('a' + calls)];
  };
  await s.load('S', { session: 'x' }, loader);
  assert.deepEqual(s.commands.value.map((c) => c.name), ['a1']);
  t = 29_000;
  await s.load('S', { session: 'x' }, loader);
  assert.equal(calls, 1);
  t = 31_000;
  fail = true;
  await s.load('S', { session: 'x' }, loader);
  assert.equal(calls, 2);
  assert.deepEqual(s.commands.value.map((c) => c.name), ['a1'], 'a failed reload keeps the list');
  fail = false;
  await s.load('S', { cwd: '/w' }, loader);
  assert.deepEqual(s.commands.value.map((c) => c.name), ['a3'], 'another folder reloads at once');
});

// ---- the ladder and steps ----------------------------------------------------------

const models = [
  { value: 'default', displayName: 'Default' },
  { value: 'claude-opus-4-1-20250805', displayName: 'Opus 4.1' },
  { value: 'claude-opus-5-5', displayName: 'Opus 5.5 (id)', resolvedModel: 'claude-opus-5-5' },
  { value: 'opus', displayName: 'Opus 5.5', resolvedModel: 'claude-opus-5-5' },
  { value: 'sonnet', displayName: 'Sonnet' },
  { value: 'claude-haiku-4-5-20251001', displayName: 'Haiku 4.5' },
  { value: 'fable', displayName: 'Fable' },
];

test('ladder: Claude aliases win ties and old, custom and default selections add no rows', () => {
  assert.deepEqual(version('claude-opus-4-1-20250805'), [4, 1]);
  const rows = ladderRows(models);
  assert.deepEqual(rows.map(r => [r.value, r.power]), [['fable', 4], ['opus', 3], ['sonnet', 2], ['claude-haiku-4-5-20251001', 1]]);
  assert.equal(ladderIndex('claude-opus-4-1-20250805', rows, models), 1);
  assert.equal(ladderIndex('claude-opus-5-5', rows, models), 1);
  assert.equal(ladderIndex('my-model', rows, models), -1);
  assert.equal(ladderIndex('default', rows, models, 'sonnet'), 2);
});

const catalog = (...ids: string[]) => ids.map(value => ({ value, displayName: value }));

test('Codex keeps the newest numeric version per variant and cycles from the effective default', () => {
  const list = catalog('gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.10-astra', 'gpt-6.1-terra', 'gpt-6-sol', 'gpt-6-luna', 'gpt-5.6-luna');
  const { src } = source({ models: () => list.map(m => ({ ...m, isDefault: m.value === 'gpt-6.10-astra' })) });
  const steps = new SettingSteps(src, clock().timers);
  assert.deepEqual(steps.ladder().rows.map(r => r.value), ['gpt-6.10-astra', 'gpt-6.2-sol', 'gpt-6.1-terra', 'gpt-6-luna']);
  assert.equal(steps.stepModel(-1), 'gpt-6-luna');
  assert.equal(steps.stepModel(1), 'gpt-6.10-astra');
});

test('Antigravity groups Gemini and Claude and cycles across the divider', () => {
  const list = catalog('gemini-4-neon', 'claude-sonnet-5-5', 'gemini-3-neon', 'gemini-4-carbon', 'gemini-helium',
    'gemini-4-hydrogen', 'gemini-pro-orchestrator-neon', 'gemini-pro-orchestrator', 'claude-opus-5', 'claude-opus-5-5');
  const { src } = source({ models: () => list, lastModel: () => 'gemini-4-neon' });
  const steps = new SettingSteps(src, clock().timers);
  const { rows } = steps.ladder();
  assert.deepEqual(rows.map(r => r.value), ['gemini-4-neon', 'gemini-4-carbon', 'gemini-helium', 'gemini-4-hydrogen',
    'gemini-pro-orchestrator-neon', 'gemini-pro-orchestrator', 'claude-opus-5-5', 'claude-sonnet-5-5']);
  assert.deepEqual(rows.map(r => r.group), [...Array(6).fill('gemini'), 'claude', 'claude']);
  assert.equal(steps.stepModel(-1), 'claude-sonnet-5-5');
  assert.equal(steps.stepModel(-1), 'claude-opus-5-5');
  assert.equal(steps.stepModel(-1), 'gemini-pro-orchestrator');
});

test('effort steps: clamped, from Default via the applied level, else high / medium', () => {
  const L = ['low', 'medium', 'high', 'xhigh', 'max'];
  assert.equal(nextEffort(L, 'max', undefined, 1), 'max');
  assert.equal(nextEffort(L, 'low', undefined, -1), 'low');
  assert.equal(nextEffort(L, '', 'medium', 1), 'high');
  assert.equal(nextEffort(L, '', undefined, 1), 'high');
  assert.equal(nextEffort(L, '', undefined, -1), 'medium');
  assert.equal(nextEffort(['a', 'b', 'c', 'd'], '', undefined, 1), 'c', 'no high: the middle');
  assert.equal(nextEffort(['a', 'b', 'c', 'd'], '', undefined, -1), 'b');
  assert.equal(nextEffort([], '', undefined, 1), undefined);
});

function source(over: Partial<StepSource> = {}) {
  const sent: { effort?: string; model?: string }[] = [];
  const state = { effort: '', model: '', applied: undefined as string | undefined };
  const src: StepSource = {
    effort: () => state.effort, appliedEffort: () => state.applied, model: () => state.model,
    levels: () => ['low', 'medium', 'high', 'xhigh', 'max'], models: () => models,
    apply: (u) => {
      sent.push(u);
      if (u.effort !== undefined) state.effort = u.effort;
      if (u.model !== undefined) state.model = u.model;
    },
    ...over,
  };
  return { src, sent, state };
}

test('steps: effort presses end in one update after 0.3 s; the model in one after 1.35 s, skipped when unchanged', async () => {
  const c = clock();
  const { src, sent, state } = source();
  const steps = new SettingSteps(src, c.timers);
  state.applied = 'medium';
  assert.equal(steps.stepEffort(1), 'high');
  assert.equal(steps.stepEffort(1), 'xhigh');
  assert.equal(steps.effort(), 'xhigh', 'shown before it is sent');
  await c.advance(299);
  assert.equal(sent.length, 0);
  await c.advance(1);
  assert.deepEqual(sent, [{ effort: 'xhigh' }]);
  assert.equal(steps.effortDraft.value, undefined);
  // The slider: previews while dragged, sends on release at once.
  steps.previewEffort('low');
  assert.equal(steps.effort(), 'low');
  steps.setEffort('low', 0);
  await c.advance(0);
  assert.deepEqual(sent.at(-1), { effort: 'low' });
  // Back to Default.
  steps.setEffort('', 0);
  await c.advance(0);
  assert.deepEqual(sent.at(-1), { effort: '' });

  sent.length = 0;
  assert.equal(steps.stepModel(-1), 'claude-haiku-4-5-20251001', 'up from Default');
  assert.equal(steps.stepModel(-1), 'sonnet');
  assert.equal(steps.model(), 'sonnet');
  await c.advance(1349);
  assert.equal(sent.length, 0);
  await c.advance(1);
  assert.deepEqual(sent, [{ model: 'sonnet' }]);
  assert.equal(steps.stepModel(-1), 'opus');
  assert.equal(steps.stepModel(1), 'sonnet', 'back where it was');
  await c.advance(1400);
  assert.equal(sent.length, 1, 'no update when the model did not change');
  assert.equal(steps.stepModel(-2), 'fable');
  assert.equal(steps.stepModel(-1), 'claude-haiku-4-5-20251001', 'wraps past the top');
});

test('HUD: shows 1.3 s after the last press, the model HUD wins', async () => {
  const c = clock();
  const hud = new StepHud(c.timers);
  const cur = (): HudState => hud.state.value;
  hud.show({ effort: 'high' });
  assert.deepEqual(cur(), { effort: 'high', model: undefined, visible: true });
  await c.advance(1000);
  hud.show({ model: 'opus', effort: 'high' });
  assert.deepEqual(cur(), { effort: undefined, model: 'opus', visible: true });
  await c.advance(1299);
  assert.equal(cur().visible, true);
  await c.advance(1);
  assert.equal(cur().visible, false);
  assert.equal(cur().model, 'opus', 'the content stays while it fades out');
});

// ---- attachments -----------------------------------------------------------------

test('attachments: kinds by extension, the 20-file limit, the image pipeline decisions, paste priority', async () => {
  assert.equal(kindOf('a.HEIC'), 'image');
  assert.equal(kindOf('a.pdf'), 'pdf');
  assert.equal(kindOf('a.docx'), 'docx');
  assert.equal(kindOf('x/main.swift'), 'text');
  assert.equal(kindOf('a.zip'), null);
  assert.equal(kindOf('Makefile', 'text/plain'), 'text');
  assert.equal(kindOf('', 'image/png'), 'image');
  assert.ok(['png', 'pdf', 'docx', 'md', 'json', 'yaml', 'csv'].every((e) => PICK_EXTENSIONS.includes(e)));
  const r = addWithin([1, 2], Array.from({ length: 19 }, (_, i) => i));
  assert.equal(r.list.length, 20);
  assert.equal(r.over, true);
  assert.equal(addWithin([], [1, 2]).over, false);
  assert.equal(addWithin(Array(20).fill(0), [1]).list.length, 20);
  assert.equal(passesThrough('image/gif', 5_000_000), true);
  assert.equal(passesThrough('image/webp', 5_000_001), false);
  assert.equal(passesThrough('image/png', 10), false);
  assert.deepEqual(fitSize(4000, 3000), { width: 2000, height: 1500 });
  assert.deepEqual(fitSize(1000, 3001), { width: 666, height: 2000 });
  assert.deepEqual(fitSize(800, 600), { width: 800, height: 600 }, 'never enlarged');
  assert.equal(afterPng(3_500_000), 'png');
  assert.equal(afterPng(3_500_001), 'jpeg');
  assert.equal(fitsLimit(5_000_001), false);
  assert.deepEqual(pasteChoice({ files: ['/a/b.png'], hasText: true, imageTypes: ['image/png'] }), { kind: 'files' }, 'files first');
  assert.deepEqual(pasteChoice({ files: ['/a/b.zip'], hasText: true, imageTypes: [] }), { kind: 'text' }, 'a file that cannot be attached pastes its text');
  assert.deepEqual(pasteChoice({ files: [], hasText: true, imageTypes: ['image/png'] }), { kind: 'text' }, 'text wins over an image');
  assert.deepEqual(pasteChoice({ files: [], hasText: false, imageTypes: ['text/html', 'image/tiff', 'image/jpeg'] }), { kind: 'image', index: 2 }, 'one image, in type order');
  assert.deepEqual(pasteChoice({ files: [], hasText: false, imageTypes: ['image/svg+xml'] }), { kind: 'none' });

  const worker: ImageWorkerApi = {
    image: async (b, t) => (t === 'image/heic' ? null : { mediaType: 'image/png', data: 'cG5n', size: b.length, thumb: 'data:' }),
    base64: async (b) => Buffer.from(b).toString('base64'),
  };
  const doc = await prepare({ name: '/x/notes.md', bytes: new TextEncoder().encode('# hi') }, worker);
  assert.deepEqual({ ...doc, id: '' }, { id: '', mediaType: 'text/plain', data: 'IyBoaQ==', size: 4, name: 'notes.md' });
  assert.equal(await prepare({ name: 'latin1.txt', bytes: new Uint8Array([0xe9, 0x20]) }, worker), null, 'not UTF-8');
  assert.equal(await prepare({ name: 'big.pdf', bytes: new Uint8Array(24_000_001) }, worker), null);
  assert.equal((await prepare({ name: 'r.docx', bytes: new Uint8Array(3) }, worker))?.mediaType, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
  const img = await prepare({ name: 'p.png', bytes: new Uint8Array(3) }, worker);
  assert.equal(img?.name, undefined, 'images carry no name');
  assert.equal(await prepare({ name: 'p.heic', bytes: new Uint8Array(3) }, worker), null, 'silent failure');
  const viaMain = await prepare({ name: 'p.heic', bytes: new Uint8Array(3) }, worker, async () => new Uint8Array(9));
  assert.equal(viaMain?.size, 9, 'HEIC decoded by the main process, then redrawn');
});

// ---- permissions -------------------------------------------------------------------

const req = (extra: Partial<PermissionRequest> = {}): PermissionRequest => ({ id: 'r', toolName: 'Write', input: { file_path: '/w/a.txt' }, createdAt: '2026-01-01T00:00:00Z', ...extra });

test('permission cards: kinds, buttons per agent, decisions', () => {
  assert.equal(cardKind(req({ toolName: 'AskUserQuestion' }), 'claude'), 'question');
  assert.equal(cardKind(req({ toolName: 'ask_question' }), 'codex'), 'question');
  assert.equal(cardKind(req({ toolName: 'ExitPlanMode' }), 'claude'), 'plan');
  assert.equal(cardKind(req({ toolName: 'ExitPlanMode' }), 'agy'), 'tool');
  const claude = toolCard(req({ suggestions: [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }], title: 'a.txt' }), 'claude');
  assert.deepEqual(claude, { title: 'Write wants permission', line: undefined, reasonField: true, scopeNote: undefined, alwaysAllow: true, allowLabel: 'Allow', agentLine: false });
  assert.equal(toolCard(req({ displayName: 'Write file', description: 'Writes' }), 'claude').line, 'Writes');
  assert.equal(toolCard(req(), 'claude').alwaysAllow, false);
  const codex = toolCard(req({ suggestions: [{}] }), 'codex');
  assert.deepEqual([codex.alwaysAllow, codex.allowLabel, codex.scopeNote, codex.reasonField, codex.agentLine], [false, 'Allow once', 'This request only', false, true]);
  const turn = toolCard(req({ toolName: 'Permissions' }), 'agy');
  assert.deepEqual([turn.allowLabel, turn.scopeNote], ['Allow for this turn', 'This turn only']);
  assert.deepEqual(deny(''), { behavior: 'deny' });
  assert.deepEqual(deny('not now'), { behavior: 'deny', message: 'not now' });
  assert.equal(describeSuggestions([{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }, { type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'npm test' }, { toolName: 'Read' }], destination: 'localSettings' }, { type: 'addDirectories', directories: ['/a'] }]),
    'Switch to “Accept edits” (this session only)\nAllow Bash(npm test), Read (saved to .claude/settings.local.json)\nAllow access to /a');
  assert.equal(describeSuggestions([{ type: 'other' }]), 'Apply the permission rules Claude Code suggests');
  assert.deepEqual(keepPlanning(''), { behavior: 'deny', message: 'The user wants to keep refining the plan.' });
  assert.deepEqual(keepPlanning('shorter'), { behavior: 'deny', message: 'shorter' });
});

test('question card: picks, Other, complete only with every answer, answers in option order', () => {
  const input = { questions: [
    { question: 'Which?', header: 'Pick', multiSelect: false, options: [{ label: 'A', description: 'first' }, { label: 'B' }] },
    { question: 'Also?', is_multi_select: true, options: ['x', 'y', 'z'] },
  ], extra: 1 };
  const qs = questions(input);
  assert.deepEqual(qs.map((q) => [q.multi, q.options.map((o) => o.label)]), [[false, ['A', 'B']], [true, ['x', 'y', 'z']]]);
  let a = noAnswers();
  a = pick(a, 0, 'A', false);
  assert.equal(complete(qs, a), false);
  a = pick(a, 1, 'z', true);
  a = pick(a, 1, 'x', true);
  assert.equal(complete(qs, a), true);
  a = typeOther(a, 1, 'w', true);
  a = pick(a, 0, 'B', false);
  assert.deepEqual(a.picks[0], ['B'], 'a radio replaces');
  assert.deepEqual(submitAnswers(input, qs, a), { behavior: 'allow', updatedInput: { ...input, answers: { 'Which?': 'B', 'Also?': 'x, z, w' } } });
  a = typeOther(a, 0, 'mine', false);
  assert.deepEqual(a.picks[0], [], 'typing Other clears a single choice');
  a = pick(a, 0, 'A', false);
  assert.equal(a.other[0], undefined, 'and picking clears Other');
  a = pick(a, 0, 'A', false);
  assert.equal(complete(qs, a), false, 'picking it again clears it');
  assert.equal(skipQuestions().behavior, 'deny');
  assert.equal(skipQuestions().message, 'The user skipped these questions; continue with your best judgment.');
});

// ---- drafts --------------------------------------------------------------------------

test('drafts: the buffer hands text over after 0.5 s, the file is written 0.8 s later; flush at once; empty deletes', async () => {
  const c = clock();
  const writes: Record<string, string>[] = [];
  const store = new ComposerDrafts({ read: async () => ({ 'S/old': 'kept', bad: 3 }), write: async (v) => void writes.push(v) }, c.timers);
  await store.load();
  const buf = new ComposerBuffer(c.timers);
  const host = { value: '' };
  buf.attach(host);
  buf.track(store, (t) => store.setText('S/s1', t));
  host.value = 'h';
  buf.changed();
  host.value = 'hello';
  buf.changed();
  assert.equal(buf.isEmpty.value, false);
  await c.advance(499);
  assert.equal(store.text('S/s1'), '');
  await c.advance(1);
  assert.equal(store.text('S/s1'), 'hello');
  await c.advance(799);
  assert.equal(writes.length, 0);
  await c.advance(1);
  assert.deepEqual(writes, [{ 'S/old': 'kept', 'S/s1': 'hello' }]);
  // The box goes away right after typing: the text is handed over and saved at once.
  host.value = 'hello world';
  buf.changed();
  buf.untrack();
  assert.equal(store.text('S/s1'), 'hello world');
  await store.save();
  assert.deepEqual(writes.at(-1), { 'S/old': 'kept', 'S/s1': 'hello world' });
  store.setText('S/s1', '');
  await c.advance(800);
  assert.deepEqual(writes.at(-1), { 'S/old': 'kept' });
  // Flags: what views watch.
  buf.replace('/comp');
  assert.equal(buf.slashQuery.value, 'comp');
  buf.replace('  \n');
  assert.deepEqual([buf.isEmpty.value, buf.hasVisibleText.value, buf.slashQuery.value], [false, false, null]);
  buf.detach(host);
  assert.equal(buf.text, '  \n', 'kept when the field goes');
});

test('bottom bar: exactly one of view-only, agent unavailable, handoff, composer; effort footnotes per agent', async () => {
  const { bottomKind, effortFootnote } = await import('../src/renderer/composer/format.ts');
  assert.equal(bottomKind(true, false, summary({ requiresHandoff: true })), 'viewOnly');
  assert.equal(bottomKind(false, false, summary({ requiresHandoff: true })), 'agentUnavailable');
  assert.equal(bottomKind(false, true, summary({ requiresHandoff: true })), 'handoff');
  assert.equal(bottomKind(false, true, summary()), 'composer');
  assert.equal(bottomKind(true, false, undefined), 'composer', 'nothing known yet: the composer');
  assert.equal(effortFootnote({ level: 'persistent', agent: 'codex', live: true }), 'Keep working on long-running tasks.');
  assert.equal(effortFootnote({ level: 'high', agent: 'codex', live: true }), 'Applies to the next turn.');
  assert.equal(effortFootnote({ level: 'max', agent: 'claude', live: true }), 'Restarts the process before the next turn.');
  assert.equal(effortFootnote({ level: '', agent: 'claude', live: false }), "Uses Claude Code's own setting.");
  assert.equal(effortFootnote({ level: '', agent: 'claude', live: false, applied: 'high' }), "Claude Code's own setting, as applied on the last turn.");
  assert.match(effortFootnote({ level: 'high', agent: 'claude', live: true }), /lower or raise it from anywhere\.$/);
});

test('strings: every tr() key of the composer and session views is in the shared or Mac zh-Hans table', async () => {
  const { readFileSync, readdirSync } = await import('node:fs');
  const root = new URL('../', import.meta.url);
  const zh = JSON.parse(readFileSync(new URL('../client/Resources/zh-Hans.json', root), 'utf8'));
  const files = [
    ...readdirSync(new URL('src/renderer/composer/', root)).map((f) => 'src/renderer/composer/' + f),
    ...readdirSync(new URL('src/renderer/session/', root)).map((f) => 'src/renderer/session/' + f),
    'src/main/composer.ts', 'src/renderer/state/session.ts',
  ];
  const mac = JSON.parse(readFileSync(new URL('src/zh-Hans.port.json', root), 'utf8'));
  const missing: string[] = [];
  for (const f of files) {
    const src = readFileSync(new URL(f, root), 'utf8');
    for (const m of src.matchAll(/\btr\(\s*(['"])((?:\\.|(?!\1).)*)\1/g)) {
      const k = m[2].replace(/\\'/g, "'").replace(/\\n/g, '\n');
      if (!(k in zh) && !(k in mac)) missing.push(`${k} (${f})`);
    }
  }
  assert.deepEqual(missing, []);
});
