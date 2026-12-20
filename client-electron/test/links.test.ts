// Link routing (FlowText.LinkRouter, FileLinks) and the file preview's
// addresses and path rules (FileSchemeHandler).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { canOpenExternally, documentType, fileName, isExternalLink, linkPath, localPath, previewable, previewTarget, previewUrl, routeLink } from '../src/shared/file-links.ts';

test('links: any scheme but file opens externally; the rest are server paths', () => {
  assert.equal(isExternalLink('https://example.com/a'), true);
  assert.equal(isExternalLink('mailto:a@b.c'), true);
  assert.equal(isExternalLink('vscode://file/x'), true);
  assert.equal(isExternalLink('file:///Users/a/b.md'), false);
  assert.equal(isExternalLink('src/a.ts'), false);
  assert.equal(isExternalLink('/abs/a.ts'), false);
  assert.equal(isExternalLink('~/notes.md'), false);
  assert.equal(isExternalLink('README.md:12'), false, 'a name with a line number is a path, not a scheme');
  assert.equal(isExternalLink('main.go:3:7'), false);
  assert.equal(canOpenExternally('javascript:alert(1)'), false);
  assert.equal(canOpenExternally('data:text/html,x'), false);
  assert.equal(canOpenExternally('https://x'), true);
});

test('links: a path is percent-decoded, without #fragment and :line[:col]', () => {
  assert.equal(linkPath('src/My%20File.ts'), 'src/My File.ts');
  assert.equal(linkPath('docs/a.md#section'), 'docs/a.md');
  assert.equal(linkPath('src/a.ts:12'), 'src/a.ts');
  assert.equal(linkPath('src/a.ts:12:4'), 'src/a.ts');
  assert.equal(linkPath('src/a.ts#L12'), 'src/a.ts');
  assert.equal(linkPath('file:///Users/me/a%20b.md#x'), '/Users/me/a b.md');
  assert.equal(linkPath('file:///tmp/x.ts:9'), '/tmp/x.ts');
  assert.equal(linkPath('bad%zzescape'), 'bad%zzescape');
  assert.deepEqual(routeLink('https://a.example'), { kind: 'external', url: 'https://a.example' });
  assert.deepEqual(routeLink('src/a.ts:3'), { kind: 'file', path: 'src/a.ts' });
  assert.deepEqual(routeLink('#top'), { kind: 'none' });
  assert.deepEqual(routeLink('javascript:void(0)'), { kind: 'none' });
});

test('preview addresses: relative (-c) and absolute (-r), assets resolve inside the grant', () => {
  const rel = previewUrl('ab12', 'docs/My Page.html');
  assert.equal(rel, 'binary-file://ab12-c/docs/My%20Page.html');
  assert.deepEqual(previewTarget(rel), { grant: 'ab12', path: 'docs/My Page.html' });
  const abs = previewUrl('ab12', '/Users/me/r#1.html');
  assert.equal(abs, 'binary-file://ab12-r/Users/me/r%231.html');
  assert.deepEqual(previewTarget(abs), { grant: 'ab12', path: '/Users/me/r#1.html' });
  assert.deepEqual(previewTarget(new URL('img/a.png', rel).href), { grant: 'ab12', path: 'docs/img/a.png' }, 'a relative asset');
  assert.deepEqual(previewTarget(new URL('../../../x.css', rel).href), { grant: 'ab12', path: 'x.css' }, '.. stops at the host');
  assert.deepEqual(previewTarget(previewUrl('ab12', '~/a.html')), { grant: 'ab12', path: '~/a.html' }, '~ goes to the server as written');
  assert.equal(previewTarget('https://ab12-c/x'), null);
  assert.equal(previewTarget('binary-file://evil/x'), null);
  assert.equal(previewTarget('binary-file://ab12-c/'), null);
});

test('preview: local paths, names, what shows and as what', () => {
  assert.equal(localPath('src/a.ts', '/w/p', '/h'), '/w/p/src/a.ts');
  assert.equal(localPath('../b.ts', '/w/p', '/h'), '/w/b.ts');
  assert.equal(localPath('~/n.md', '/w', '/Users/me'), '/Users/me/n.md');
  assert.equal(localPath('/abs/x', undefined, '/h'), '/abs/x');
  assert.equal(localPath('rel', undefined, '/h'), null);
  assert.equal(fileName('/a/b/c.html'), 'c.html');
  assert.equal(fileName('c.html'), 'c.html');
  for (const t of ['text/html; charset=utf-8', 'text/markdown; charset=utf-8', 'text/csv', 'image/png', 'image/svg+xml', 'application/pdf', 'application/json', 'video/mp4']) assert.equal(previewable(t), true, t);
  for (const t of ['application/octet-stream', 'image/heic', 'image/tiff', 'font/woff2']) assert.equal(previewable(t), false, t);
  assert.equal(documentType('text/markdown; charset=utf-8'), 'text/plain; charset=utf-8', 'Markdown shows as text');
  assert.equal(documentType('text/csv; charset=utf-8'), 'text/plain; charset=utf-8');
  assert.equal(documentType('text/html; charset=utf-8'), 'text/html; charset=utf-8');
  assert.equal(documentType('image/png'), 'image/png');
});
