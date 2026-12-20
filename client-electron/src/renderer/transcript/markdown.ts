// Markdown to HTML, used in the transcript worker (message rows are parsed
// once there) and on the main thread (the streaming row, card bodies).
//
// Plug-in point for the Markdown package: replace the renderer here (code
// block headers with Copy, task items, tables as the Swift MarkdownView
// draws them, file links). Everything in the transcript renders Markdown
// through `renderMarkdown` / `renderTokens`, so one change applies to message
// rows, streaming text, notification bodies and card bodies alike. Links stay
// plain `<a href>`: clicks go through the transcript's link hook
// (Transcript.onLink), never navigate the page.

import MarkdownIt from 'markdown-it';

export const md = new MarkdownIt({ html: false, linkify: false, typographer: false });

export type MarkdownToken = ReturnType<typeof md.parse>[number];

export function parseMarkdown(src: string): MarkdownToken[] {
  return md.parse(src, {});
}

export function renderTokens(tokens: MarkdownToken[]): string {
  return md.renderer.render(tokens, md.options, {});
}

export function renderMarkdown(src: string): string {
  return md.render(src);
}
