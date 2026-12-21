// A line break in the message box. A null edit leaves the textarea in charge.
export function listBreak(text: string, caret: number): { from: number; insert: string } | null {
  if (caret < 2) return null;
  const start = text.lastIndexOf('\n', caret - 1) + 1;
  const line = text.slice(start, caret);
  const match = /^([ \t]*)([-*+]|[0-9]{1,3}[.)])([ \t]+)(?:\[[ xX]\]([ \t]+))?/.exec(line);
  if (!match) return null;

  // Match the transcript's backtick and tilde fences. Only scan on a list break.
  let fence = '';
  for (const [, marker] of text.slice(0, start).matchAll(/^[ \t]*(```|~~~)/gm)) {
    if (!fence) fence = marker;
    else if (marker === fence) fence = '';
  }
  if (fence) return null;

  const [prefix, indent, marker, space, taskSpace] = match;
  if (prefix.length === line.length) {
    // A blank item ends the list. Never remove a marker in front of existing text.
    if (caret < text.length && text[caret] !== '\n') return null;
    return { from: start, insert: '' };
  }
  const next = marker.replace(/^\d+/, n => String(Number(n) + 1).padStart(n.length, '0'));
  const task = taskSpace ? '[ ]' + taskSpace : '';
  return { from: caret, insert: '\n' + indent + next + space + task };
}
