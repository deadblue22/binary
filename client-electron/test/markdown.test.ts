// The Markdown corpus: inputs covering every rule of the Swift client's
// MarkdownParser (Views/MarkdownParser.swift), with the block structure that
// parser gives them (read from its code), plus the HTML pieces the views
// draw and the streaming cut.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inlineHtml, webLinks, listItem, parseBlocks, renderMarkdown, splitOpen, stableCut, type MDBlock } from '../src/renderer/transcript/markdown.ts';

/** Blocks without their line numbers. */
const blocks = (s: string): MDBlock[] => parseBlocks(s).map(({ line: _line, ...b }) => b as MDBlock);

const corpus: [string, string, MDBlock[]][] = [
  // Fences
  ['fence with a language', '```swift\nlet a = 1\n\nlet b = 2\n```', [{ t: 'code', lang: 'swift', text: 'let a = 1\n\nlet b = 2' }]],
  ['tilde fence, no language', '~~~\nx\n~~~', [{ t: 'code', lang: '', text: 'x' }]],
  ['fence language trimmed, indented fence', '  ```  ts  \n  a\n  ```', [{ t: 'code', lang: 'ts', text: '  a' }]],
  ['a closing line only needs the same three characters', '```\na\n```python\nafter', [{ t: 'code', lang: '', text: 'a' }, { t: 'p', text: 'after' }]],
  ['~~~ does not close ```', '```\na\n~~~\nb\n```', [{ t: 'code', lang: '', text: 'a\n~~~\nb' }]],
  ['unclosed fence runs to the end', 'text\n```js\nconst a = 1;\nmore', [{ t: 'p', text: 'text' }, { t: 'code', lang: 'js', text: 'const a = 1;\nmore' }]],
  ['fence interrupts a paragraph', 'para\n```\ncode\n```\npara 2', [{ t: 'p', text: 'para' }, { t: 'code', lang: '', text: 'code' }, { t: 'p', text: 'para 2' }]],
  // Blank lines and paragraphs
  ['every newline stays in the paragraph', 'line one\nline two\n\nnext', [{ t: 'p', text: 'line one\nline two' }, { t: 'p', text: 'next' }]],
  ['paragraph lines are kept untrimmed', '  indented\ntext  ', [{ t: 'p', text: '  indented\ntext  ' }]],
  ['CRLF', 'a\r\nb\r\n\r\nc', [{ t: 'p', text: 'a\nb' }, { t: 'p', text: 'c' }]],
  ['whitespace-only lines are blank', 'a\n \t \nb', [{ t: 'p', text: 'a' }, { t: 'p', text: 'b' }]],
  // Headings
  ['ATX headings 1-6', '# One\n## Two\n### Three\n#### Four\n##### Five\n###### Six', [1, 2, 3, 4, 5, 6].map((level) => ({ t: 'h', level, text: ['One', 'Two', 'Three', 'Four', 'Five', 'Six'][level - 1] }) as MDBlock)],
  ['seven #s is a paragraph', '####### Seven', [{ t: 'p', text: '####### Seven' }]],
  ['a heading needs a space', '#hashtag\n#\ttab', [{ t: 'p', text: '#hashtag\n#\ttab' }]],
  ['closing #s stay, text trimmed', '##   Title ##  ', [{ t: 'h', level: 2, text: 'Title ##' }]],
  ['indented heading', '   ### Indented', [{ t: 'h', level: 3, text: 'Indented' }]],
  ['heading interrupts a paragraph', 'para\n# H\nafter', [{ t: 'p', text: 'para' }, { t: 'h', level: 1, text: 'H' }, { t: 'p', text: 'after' }]],
  ['no setext headings', 'Title\n=====\nSub\n---', [{ t: 'p', text: 'Title\n=====\nSub' }, { t: 'hr' }]],
  // Rules (before lists)
  ['rules', '---\n***\n___\n- - -\n* * *\n_ _ _ _', [{ t: 'hr' }, { t: 'hr' }, { t: 'hr' }, { t: 'hr' }, { t: 'hr' }, { t: 'hr' }]],
  ['two characters are no rule', '--', [{ t: 'p', text: '--' }]],
  ['mixed characters are no rule', '-*-', [{ t: 'p', text: '-*-' }]],
  // Quotes
  ['quote lines join with inline text only', '> first\n>second\n  >  third', [{ t: 'quote', text: 'first\nsecond\nthird' }]],
  ['quotes keep block syntax as text', '> # not a heading\n> - not a list\n>> nested', [{ t: 'quote', text: '# not a heading\n- not a list\n> nested' }]],
  ['a quote ends at the first other line', '> q\nplain', [{ t: 'quote', text: 'q' }, { t: 'p', text: 'plain' }]],
  // Tables
  ['pipe table, alignment ignored', '| A | B |\n|:--|--:|\n| 1 | 2 |\n|3|4|', [{ t: 'table', rows: [['A', 'B'], ['1', '2'], ['3', '4']] }]],
  ['rows of different widths', '|a|b|c|\n|-|-|-|\n|1|', [{ t: 'table', rows: [['a', 'b', 'c'], ['1']] }]],
  ['a table needs a separator line', '| a |\n| b |', [{ t: 'p', text: '| a |\n| b |' }]],
  ['a separator needs a dash', '| a |\n| : |', [{ t: 'p', text: '| a |\n| : |' }]],
  ['a table ends at a line without a leading pipe', '|a|\n|-|\n|1|\nafter', [{ t: 'table', rows: [['a'], ['1']] }, { t: 'p', text: 'after' }]],
  ['a header without a leading pipe is a paragraph', 'a | b\n--|--', [{ t: 'p', text: 'a | b\n--|--' }]],
  ['table interrupts a paragraph', 'text\n|h|\n|--|', [{ t: 'p', text: 'text' }, { t: 'table', rows: [['h']] }]],
  // Lists
  ['bullets -*+', '- a\n* b\n+ c', [{ t: 'list', items: [{ indent: 0, marker: '•', text: 'a' }, { indent: 0, marker: '•', text: 'b' }, { indent: 0, marker: '•', text: 'c' }] }]],
  ['levels from indent / 2', '- a\n  - b\n    - c\n   - d\n\t- e', [{ t: 'list', items: [
    { indent: 0, marker: '•', text: 'a' }, { indent: 1, marker: '•', text: 'b' }, { indent: 2, marker: '•', text: 'c' }, { indent: 1, marker: '•', text: 'd' }, { indent: 0, marker: '•', text: 'e' },
  ] }]],
  ['numbered: 1-3 digits, . or ), the number kept', '1. one\n2) two\n10. ten\n999. big', [{ t: 'list', items: [
    { indent: 0, marker: '1.', text: 'one' }, { indent: 0, marker: '2.', text: 'two' }, { indent: 0, marker: '10.', text: 'ten' }, { indent: 0, marker: '999.', text: 'big' },
  ] }]],
  ['four digits are a paragraph', '1000. no', [{ t: 'p', text: '1000. no' }]],
  ['a marker needs a space', '-a\n1.b', [{ t: 'p', text: '-a\n1.b' }]],
  ['task items', '- [ ] todo\n- [x] done\n- [X] Done\n- [ ]\n- [y] other', [{ t: 'list', items: [
    { indent: 0, marker: '•', text: 'todo', checked: false }, { indent: 0, marker: '•', text: 'done', checked: true }, { indent: 0, marker: '•', text: 'Done', checked: true },
    { indent: 0, marker: '•', text: '[ ]' }, { indent: 0, marker: '•', text: '[y] other' },
  ] }]],
  ['numbered task item', '1. [x] shipped', [{ t: 'list', items: [{ indent: 0, marker: '1.', text: 'shipped', checked: true }] }]],
  ['continuation lines need 2 spaces or a tab', '- item\n  more\n\tand more\n not this', [{ t: 'list', items: [{ indent: 0, marker: '•', text: 'item\nmore\nand more' }] }, { t: 'p', text: ' not this' }]],
  ['a blank line ends a list', '- a\n\n- b', [{ t: 'list', items: [{ indent: 0, marker: '•', text: 'a' }] }, { t: 'list', items: [{ indent: 0, marker: '•', text: 'b' }] }]],
  ['an open fence interrupts a list', '- a\n  ```\n  b', [
    { t: 'list', items: [{ indent: 0, marker: '•', text: 'a' }] }, { t: 'code', lang: '', text: 'b' },
  ]],
  ['a tilde fence with a tab inside a task list', '- [x] a\n\t~~~md\n\t- b\n\t~~~\n- c', [
    { t: 'list', items: [{ indent: 0, marker: '•', text: 'a', checked: true }] },
    { t: 'code', lang: 'md', text: '- b' },
    { t: 'list', items: [{ indent: 0, marker: '•', text: 'c' }] },
  ]],
  ['a list interrupts a paragraph', 'intro\n- a', [{ t: 'p', text: 'intro' }, { t: 'list', items: [{ indent: 0, marker: '•', text: 'a' }] }]],
  // Not supported
  ['indented code is a paragraph', '    code line', [{ t: 'p', text: '    code line' }]],
  ['HTML is text', '<div>\nhi\n</div>', [{ t: 'p', text: '<div>\nhi\n</div>' }]],
  ['footnotes and math are text', 'a[^1]\n\n[^1]: note\n\n$$x$$', [{ t: 'p', text: 'a[^1]' }, { t: 'p', text: '[^1]: note' }, { t: 'p', text: '$$x$$' }]],
  // Order of the checks
  ['a lone - line is a paragraph line', 'a\n-', [{ t: 'p', text: 'a\n-' }]],
  ['all at once', '# T\ntext\n> q\n---\n- a\n|x|\n|-|\n```\nc\n```', [
    { t: 'h', level: 1, text: 'T' }, { t: 'p', text: 'text' }, { t: 'quote', text: 'q' }, { t: 'hr' },
    { t: 'list', items: [{ indent: 0, marker: '•', text: 'a' }] }, { t: 'table', rows: [['x']] }, { t: 'code', lang: '', text: 'c' },
  ]],
];

for (const [name, src, want] of corpus) {
  test(`markdown blocks: ${name}`, () => assert.deepEqual(blocks(src), want));
}

test('markdown: list item markers', () => {
  assert.deepEqual(listItem('  12) x'), { indent: 1, marker: '12.', text: 'x' });
  assert.deepEqual(listItem('- '), { indent: 0, marker: '•', text: '' });
  assert.equal(listItem('1.'), null);
});

test('markdown: blocks know their first line', () => {
  assert.deepEqual(parseBlocks('a\n\n# h\n- x\n  y\n\n```\nc\n```').map((b) => b.line), [0, 2, 3, 6]);
});

test('markdown HTML: flow runs, headings, lists, code, quotes, tables, rules', () => {
  const html = renderMarkdown('# Title\npara **bold**\n- [x] done\n- b\n\n```ts\nlet a = 1 < 2;\n```\n> *q*\n\n|h|\n|-|\n|1|\n|2|\n\n---');
  assert.match(html, /^<div class="flow"><h1 class="h1">Title<\/h1><p>para <strong>bold<\/strong><\/p><div class="list">/);
  assert.match(html, /<div class="li wide done" style="--lvl:0"><span class="mk">☑<\/span><span class="lt">done<\/span><\/div>/);
  assert.match(html, /<div class="li" style="--lvl:0"><span class="mk">•<\/span><span class="lt">b<\/span><\/div><\/div><\/div><div class="code">/);
  assert.match(html, /<span class="lang">ts<\/span>/);
  assert.match(html, /data-act="copy"/);
  assert.match(html, /<pre>let a = 1 &lt; 2;<\/pre>/);
  assert.match(html, /<blockquote><em>q<\/em><\/blockquote>/);
  assert.match(html, /<tr class="th"><td>h<\/td><\/tr><tr class="tr-row"><td>1<\/td><\/tr><tr class="tr-alt"><td>2<\/td><\/tr>/);
  assert.match(html, /<hr>$/);
  assert.match(renderMarkdown('##### five'), /<h5 class="h4">five<\/h5>/, 'h4–h6 share the h4 size');
  assert.match(renderMarkdown('```\nx\n```'), /<span class="lang">code<\/span>/);
  assert.match(renderMarkdown('1. [ ] a'), /class="li wide".*☐/);
  assert.match(renderMarkdown('10. ten'), /class="li wide"/, 'numbers take the wider marker column');
});

test('markdown inline: styles, links, line breaks, no HTML, no images', () => {
  assert.equal(inlineHtml('**b** *i* ~~s~~ `c`'), '<strong>b</strong> <em>i</em> <s>s</s> <code>c</code>');
  assert.equal(inlineHtml('[x](https://a.example/b)'), '<a href="https://a.example/b">x</a>');
  assert.equal(inlineHtml('<https://a.example>'), '<a href="https://a.example">https://a.example</a>');
  assert.equal(inlineHtml('see https://a.example'), 'see <a href="https://a.example">https://a.example</a>');
  assert.equal(inlineHtml('a\nb'), 'a\nb');
  assert.equal(inlineHtml('a  \nb'), 'a\nb');
  assert.equal(inlineHtml('<b>x</b>'), '&lt;b&gt;x&lt;/b&gt;');
  assert.equal(inlineHtml('![alt text](i.png)'), 'alt text');
  assert.equal(inlineHtml('[f](file:///tmp/a.md)'), '<a href="file:///tmp/a.md">f</a>');
  assert.equal(inlineHtml('[f](src/a.ts:12)'), '<a href="src/a.ts:12">f</a>');
  assert.equal(inlineHtml('[x](javascript:alert(1))'), '[x](javascript:alert(1))');
});

test('bare web links keep balanced parentheses and queries without surrounding punctuation', () => {
  const url = 'https://a.example/a_(b)?x=1&amp;y=2#top';
  assert.equal(inlineHtml('见https://a.example/a_(b)?x=1&y=2#top。'), `见<a href="${url}">${url}</a>。`);
  assert.equal(inlineHtml('（www.example.com）'), '（<a href="https://www.example.com">www.example.com</a>）');
  assert.equal(inlineHtml('`https://a.example`'), '<a href="https://a.example"><code>https://a.example</code></a>');
  assert.equal(inlineHtml('[`https://a.example`](https://b.example)'), '<a href="https://b.example"><code>https://a.example</code></a>');
  assert.doesNotMatch(inlineHtml('main.py src/a.ts //host `curl https://a.example` javascript:alert(1)'), /<a /);
  assert.doesNotMatch(renderMarkdown('```\nhttps://a.example\n```'), /<a /);
});

test('plain user text keeps literal labels and multiple adjacent web links', () => {
  const s = '查看`http://localhost:3000/x`，见https://a.example/中文。www.example.com！';
  assert.deepEqual([...webLinks(s)].map(l => [s.slice(l.start, l.end), l.href]), [
    ['http://localhost:3000/x', 'http://localhost:3000/x'],
    ['https://a.example/中文', 'https://a.example/%E4%B8%AD%E6%96%87'],
    ['www.example.com', 'https://www.example.com'],
  ]);
});

test('markdown: links in quotes and tables are links too', () => {
  assert.match(renderMarkdown('> see [a](docs/a.md)'), /<blockquote>see <a href="docs\/a.md">a<\/a><\/blockquote>/);
  assert.match(renderMarkdown('|f|\n|-|\n|[b](b.html)|'), /<td><a href="b.html">b<\/a><\/td>/);
});

const steps = [
  '1. 确认', '2. 执行', '   保留 `行内代码`。', '   ```bash',
  '   echo one \\', '     --first', '', '   echo two \\', '     --second', '   ```',
  '3. 检查 `结果`',
].join('\n');

test('markdown: fenced commands in an ordered list retain blank lines and shell continuations', () => {
  const code = 'echo one \\\n  --first\n\necho two \\\n  --second';
  assert.deepEqual(parseBlocks(steps), [
    { t: 'list', line: 0, items: [
      { marker: '1.', indent: 0, text: '确认' },
      { marker: '2.', indent: 0, text: '执行\n保留 `行内代码`。' },
    ] },
    { t: 'code', line: 3, lang: 'bash', text: code },
    { t: 'list', line: 10, items: [{ marker: '3.', indent: 0, text: '检查 `结果`' }] },
  ]);
  const html = renderMarkdown(steps);
  assert.ok(html.includes('<pre>' + code + '</pre>'));
  assert.match(html, /<span class="mk">3\.<\/span><span class="lt">检查 <code>结果<\/code>/);
});

/** Streams `text` in pieces as StreamingMarkdown does: final blocks never change once cut. */
function stream(text: string, step: number): void {
  let stable = 0;
  const committed: MDBlock[] = [];
  for (let n = step; ; n = Math.min(text.length, n + step)) {
    const shown = text.slice(0, n);
    const rest = shown.slice(stable);
    const cut = stableCut(rest);
    if (cut > 0) {
      committed.push(...blocks(rest.slice(0, cut)));
      stable += cut;
      // What was committed is what the whole text gives for those lines, whatever follows.
      assert.deepEqual(blocks(text).slice(0, committed.length), committed, `at ${n}: ${JSON.stringify(shown)}`);
    }
    if (n >= text.length) break;
  }
  assert.deepEqual([...committed, ...blocks(text.slice(stable))], blocks(text));
}

test('markdown streaming: blocks cut as final never change', () => {
  const texts = [
    steps, steps.replaceAll('\n', '\r\n'), 'intro\n\n' + steps + '\n\nend',
    '# Plan\nFirst a paragraph\nwith two lines.\n\n- one\n- two\n  more\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n```py\nprint(1)\n```\nDone.',
    'para\n| h |\n|---|\n| c |\nend',
    '- a\n- b\n1. c\n# h\n> q\n> r\nlast',
    'text\n```\nunclosed',
    'a\n---\nb\n***\n- x\n- y',
  ];
  for (const t of texts) for (const step of [1, 2, 3, 7]) stream(t, step);
});

test('markdown streaming: the open end is re-parsed alone', () => {
  const t = 'para one\n\npara two\n\npara three';
  assert.equal(t.slice(stableCut(t)), 'para two\n\npara three', 'the block before one on the last line stays open');
  assert.equal(stableCut('# a\n\nb\n\nc\n\n'), '# a\n\nb\n\n'.length);
  assert.equal(stableCut('only one block'), 0);
  // The open blocks of one parse are the blocks of the text after the cut.
  for (const x of ['# a\n\nb\n\nc\n\n', 'p\n| h |\n|-|\n| c |\nend', '- a\n- b\n\n```\nx']) {
    const r = splitOpen(x);
    assert.deepEqual(r.open.map(({ line: _l, ...b }) => b), blocks(x.slice(r.cut)));
    assert.deepEqual(r.done.map(({ line: _l, ...b }) => b), blocks(x.slice(0, r.cut)));
  }
});

test('Codex browser completions are plain titles, only on standalone lines outside code', () => {
  const title = 'Checked "result" <img> [link](https://example.org)';
  const marker = '::browser-complete{title=' + JSON.stringify(title) + '}';
  assert.deepEqual(blocks('before\r\n' + marker + '\r\nafter'), [
    { t: 'p', text: 'before' }, { t: 'browser', title }, { t: 'p', text: 'after' },
  ]);
  const html = renderMarkdown(marker);
  assert.match(html, /browser-complete.*i-globe.*&lt;img&gt;/);
  assert.doesNotMatch(html, /::browser|<img|<a /);
  assert.deepEqual(blocks('~~~\n' + marker + '\n~~~'), [{ t: 'code', lang: '', text: marker }]);
  for (const text of ['example ' + marker, marker.slice(0, -1), '::browser-complete{title=""}', '::browser-complete{title="a" extra="b"}'])
    assert.deepEqual(blocks(text), [{ t: 'p', text }]);
});
