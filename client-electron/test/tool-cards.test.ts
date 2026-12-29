// Tool cards (ToolCallView.swift ToolInfo, ToolInputView, ToolDetail):
// icons, tints, summaries and the opened card's body for every tool of the
// per-tool table, the Codex and Antigravity names, and Swift's pretty JSON.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { monoSummary, toolIcon, toolSummary, toolTint, toolTitle } from '../src/renderer/transcript/tool-info.ts';
import { prettyInput, toolCardBodyHtml, toolInputHtml } from '../src/renderer/transcript/tools/registry.ts';

// Quotes are escaped in the HTML (&quot;); the checks read them back.
const body = (name: string, input: unknown) => toolInputHtml({ name, input, cwd: '/w', home: '/h' }).replaceAll('&quot;', '"');

test('tool icons and tints (ToolInfo.icon / tint)', () => {
  const table: [string, string, string][] = [
    ['Bash', 'terminal', 'focus'], ['BashOutput', 'terminal', 'focus'], ['KillShell', 'terminal', 'focus'],
    ['Read', 'doc.text', 'running'], ['Write', 'square.and.pencil', 'success'], ['Edit', 'pencil.line', 'success'],
    ['MultiEdit', 'pencil.line', 'success'], ['NotebookEdit', 'pencil.line', 'success'], ['Grep', 'magnifyingglass', 'running'],
    ['Glob', 'folder.badge.questionmark', 'running'], ['WebFetch', 'globe', 'external'], ['WebSearch', 'network', 'external'],
    ['Task', 'person.2', 'external'], ['Agent', 'person.2', 'external'], ['TodoWrite', 'checklist', 'warning'],
    ['Skill', 'wand.and.stars', 'muted'], ['AskUserQuestion', 'questionmark.bubble', 'warning'], ['ask_question', 'questionmark.bubble', 'warning'],
    ['ExitPlanMode', 'list.bullet.clipboard', 'warning'], ['EnterPlanMode', 'list.bullet.clipboard', 'warning'],
    ['mcp__github__get_issue', 'puzzlepiece.extension', 'muted'], ['Something', 'wrench.and.screwdriver', 'muted'],
    // Codex and Antigravity decisions
    ['fileChange', 'pencil.line', 'success'], ['webSearch', 'network', 'external'], ['run_command', 'terminal', 'focus'],
    ['collabAgentToolCall', 'wrench.and.screwdriver', 'muted'], ['view_file', 'wrench.and.screwdriver', 'muted'],
  ];
  for (const [name, icon, tint] of table) {
    assert.equal(toolIcon(name), icon, name);
    assert.equal(toolTint(name), tint, name);
  }
  assert.equal(toolTitle('mcp__github__get_issue'), 'get_issue');
  assert.equal(toolTitle('mcp__x__'), 'mcp__x__', 'an empty last part keeps the name');
  assert.equal(monoSummary('Grep'), true);
  assert.equal(monoSummary('Bash'), false);
});

test('tool summaries (ToolInfo.summary)', () => {
  assert.equal(toolSummary('Bash', { command: 'ls', description: 'List' }), 'List');
  assert.equal(toolSummary('Bash', { command: 'ls' }), 'ls');
  assert.equal(toolSummary('Read', { file_path: '/w/src/a.ts' }, '/w', '/h'), 'src/a.ts');
  assert.equal(toolSummary('Write', { file_path: '/h/notes.md' }, '/w', '/h'), '~/notes.md');
  assert.equal(toolSummary('NotebookEdit', { notebook_path: '/w/n.ipynb' }, '/w'), 'n.ipynb');
  assert.equal(toolSummary('Grep', { pattern: 'foo.*' }), 'foo.*');
  assert.equal(toolSummary('WebFetch', { url: 'https://x' }), 'https://x');
  assert.equal(toolSummary('WebSearch', { query: 'q' }), 'q');
  assert.equal(toolSummary('Task', { description: 'Explore', prompt: 'p' }), 'Explore');
  assert.equal(toolSummary('Skill', { skill: 'pdf' }), 'pdf');
  assert.equal(toolSummary('TodoWrite', { todos: [{}, {}] }), '2 items');
  assert.equal(toolSummary('AskUserQuestion', { questions: [{ question: 'A?' }, { question: 'B?' }] }), 'A? (+1)');
  assert.equal(toolSummary('ask_question', { questions: [{ question: 'Only?' }] }), 'Only?');
  assert.equal(toolSummary('ExitPlanMode', { plan: '# Plan' }), '# Plan');
  assert.equal(toolSummary('mcp__s__t', { b: 'second', a: '', c: 1, aa: 'first' }), 'first', 'first non-empty string, keys sorted');
  assert.equal(toolSummary('Other', undefined), '');
  // Codex / Antigravity
  assert.equal(toolSummary('webSearch', { query: 'codex q' }), 'codex q');
  assert.equal(toolSummary('fileChange', { changes: [{ path: '/w/a.ts' }, { path: '/w/b.ts' }] }, '/w'), 'a.ts (+1)');
  assert.equal(toolSummary('fileChange', { changes: [] }), '');
  assert.equal(toolSummary('run_command', { CommandLine: 'npm test', Cwd: '/w' }), 'npm test');
  assert.equal(toolSummary('run_command', { CommandLine: 'npm test', toolSummary: 'Run tests' }), 'Run tests');
  assert.equal(toolSummary('commandExecution', { command: 'x' }), 'x');
});

test("pretty JSON as Foundation's JSONEncoder writes it (sorted keys, ` : `)", () => {
  assert.equal(prettyInput({ b: 1, a: { d: [1, 'x'], c: null } }), '{\n  "a" : {\n    "c" : null,\n    "d" : [\n      1,\n      "x"\n    ]\n  },\n  "b" : 1\n}');
  assert.equal(prettyInput({}), '{}');
  assert.equal(prettyInput([]), '[]');
  assert.equal(prettyInput(undefined), '{}');
  assert.equal(prettyInput({ url: 'https://a/b' }), '{\n  "url" : "https://a/b"\n}', 'slashes are not escaped');
});

test('card bodies per tool (ToolInputView)', () => {
  assert.match(body('Bash', { command: 'ls -la' }), /<pre class="box" style="max-height:calc\(200px \* var\(--scale, 1.115\)\)">\$ ls -la<\/pre>/);
  assert.equal(body('Read', { file_path: '/w/a.ts' }), '<div class="dpath"><span class="sym i-doc"></span><span>a.ts</span></div>');
  const w = body('Write', { file_path: '/w/a.ts', content: 'x' });
  assert.match(w, /dstack.*dpath.*<pre class="box success" style="max-height:calc\(240px/);
  const e = body('Edit', { file_path: '/w/a.ts', old_string: 'a\nb', new_string: 'c' });
  assert.match(e, /<pre class="box danger"[^>]*>- a\n- b<\/pre><pre class="box success"[^>]*>\+ c<\/pre>/);
  assert.match(e, /max-height:calc\(180px/);
  assert.doesNotMatch(body('Edit', { file_path: '/w/a', old_string: '', new_string: 'n' }), /danger/, 'no "- " box for an empty old_string');
  const me = body('MultiEdit', { file_path: '/w/a', edits: [{ old_string: 'x', new_string: 'y' }, { old_string: '', new_string: 'z' }] });
  assert.equal(me.match(/class="diff"/g)?.length, 2);
  assert.match(body('NotebookEdit', { notebook_path: 'n', new_source: 's' }), /"new_source" : "s"/);
  for (const n of ['Grep', 'Glob', 'WebFetch', 'WebSearch', 'Skill', 'mcp__a__b', 'BashOutput', 'webSearch', 'Weird']) {
    assert.match(body(n, { z: 1, a: 'q' }), /<pre class="box"[^>]*>\{\n  "a" : "q",\n  "z" : 1\n\}<\/pre>/, n);
  }
  const todo = body('TodoWrite', { todos: [
    { content: 'Done', status: 'completed' }, { content: 'Doing', activeForm: 'Doing it', status: 'in_progress' }, { content: 'Later', status: 'pending' },
  ] });
  assert.match(todo, /todo completed"><span class="sym i-checkmark-circle-fill"><\/span><span>Done/);
  assert.match(todo, /todo in_progress"><span class="sym i-circle-inset-filled"><\/span><span>Doing it/);
  assert.match(todo, /todo pending"><span class="sym i-circle"><\/span><span>Later/);
  const task = body('Agent', { subagent_type: 'Explore', prompt: 'Find **x**' });
  assert.match(task, /<div class="dlabel">Subagent: Explore<\/div><div class="md callout"><div class="flow"><p>Find <strong>x<\/strong><\/p>/);
  assert.doesNotMatch(body('Task', { prompt: 'p' }), /dlabel/);
  assert.match(body('ExitPlanMode', { plan: '## Steps\n1. a' }), /^<div class="md"><div class="flow"><h2 class="h2">Steps<\/h2>/);
  assert.match(body('EnterPlanMode', {}), /<pre class="box"[^>]*>\{\}<\/pre>/);
});

test('AskUserQuestion: header chip, options (square for multi-select), answers', () => {
  const html = body('AskUserQuestion', {
    questions: [
      { header: 'Lib', question: 'Which?', multiSelect: false, options: [{ label: 'A', description: 'first' }, { label: 'B' }] },
      { question: 'Extras?', multiSelect: true, options: [{ label: 'X' }] },
      { question: 'Agy?', is_multi_select: true, options: ['plain'] },
    ],
    answers: { 'Which?': 'A' },
  });
  assert.match(html, /k-chip" style="--k-tint: var\(--warning\)"><span class="k-chip-text">Lib<\/span>/);
  assert.match(html, /<span class="qtext">Which\?<\/span>/);
  assert.match(html, /i-circle"><\/span><div class="qopt-text"><span class="qlabel">A<\/span><span class="qdesc">first<\/span>/);
  assert.match(html, /i-square"><\/span><div class="qopt-text"><span class="qlabel">X<\/span>/);
  assert.match(html, /i-square"><\/span><div class="qopt-text"><span class="qlabel">plain<\/span>/, 'is_multi_select and string options');
  assert.match(html, /<div class="qanswer">A<\/div>/);
  assert.equal(html.match(/qanswer/g)?.length, 1);
  assert.match(body('ask_question', { other: 1 }), /<pre class="box"/, 'no questions: JSON');
});

test('Codex fileChange and Antigravity run_command bodies', () => {
  const fc = body('fileChange', { changes: [{ path: '/w/a.ts', kind: { type: 'update' }, diff: '@@ -1 +1 @@\n-a\n+b' }, { path: '/w/new.ts' }] });
  assert.match(fc, /<span>a.ts<\/span><\/div><pre class="box"[^>]*>@@ -1 \+1 @@\n-a\n\+b<\/pre><div class="dpath"><span class="sym i-doc"><\/span><span>new.ts<\/span>/);
  assert.match(body('fileChange', { changes: 'odd' }), /"changes" : "odd"/);
  assert.match(body('run_command', { CommandLine: 'npm test' }), />\$ npm test<\/pre>/);
});

test('opened card: subagent button, input, RESULT / ERROR box with the truncation note', () => {
  const ok = toolCardBodyHtml('Agent', { input: { prompt: 'p' }, result: { text: 'out', isError: false, truncated: true } }, { expanded: true, subagent: () => true });
  assert.match(ok, /data-act="subagent"><span class="sym i-person-2"><\/span><span>Open Subagent Conversation<\/span>/);
  assert.match(ok, /<div class="dlabel">Result<\/div><pre class="box" style="max-height:calc\(320px[^"]*">out\n… \(truncated\)<\/pre>/);
  const err = toolCardBodyHtml('Bash', { input: { command: 'x' }, result: { text: 'boom', isError: true, truncated: false } }, { expanded: true, subagent: () => true });
  assert.doesNotMatch(err, /subagent/);
  assert.match(err, /<div class="dlabel err">Error<\/div><pre class="box danger"[^>]*>boom<\/pre>/);
  assert.doesNotMatch(toolCardBodyHtml('Task', { input: {}, result: null }, { expanded: true, subagent: () => false }), /data-act="subagent"/);
  // A result whose call is not loaded: the input as an empty object (Swift: use.input ?? [:]).
  assert.match(toolCardBodyHtml('Tool result', { result: { text: 'r', isError: false, truncated: false } }, { expanded: true }), /<pre class="box"[^>]*>\{\}<\/pre>/);
  // TodoWrite closed: the list only.
  assert.match(toolCardBodyHtml('TodoWrite', { input: { todos: [{ content: 'a' }] }, result: null }, { expanded: false }), /^<div class="tool-input todo-only"><div class="todos">/);
});

test('Codex text results show real lines and keep mixed, structured or unrelated JSON intact', () => {
  const wrap = { content: [{ type: 'text', text: 'one\n<two>' }, { type: 'text', text: 'three' }],
    structuredContent: null, _meta: { 'codex/computerUseChrome': true } };
  const show = (text: string) => toolCardBodyHtml('js', { result: { text, isError: false, truncated: false } }, { expanded: true });
  const html = show(JSON.stringify(wrap));
  assert.match(html, /one\n&lt;two&gt;\nthree/);
  assert.doesNotMatch(html, /_meta|structuredContent/);
  for (const result of [{ ...wrap, _meta: {} }, { ...wrap, structuredContent: { more: 1 } },
    { ...wrap, content: [...wrap.content, { type: 'image' }] }]) {
    assert.match(show(JSON.stringify(result)), /structuredContent/);
  }
  assert.match(show(JSON.stringify(wrap).slice(0, -1)), /_meta/);
});
