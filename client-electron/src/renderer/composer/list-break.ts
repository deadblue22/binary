// The hint and the actual edit must agree on markers, indentation and code fences.
function listItem(text: string, caret: number, blankOnly = false) {
  if (caret < 2) return null;
  const start = text.lastIndexOf('\n', caret - 1) + 1;
  const line = text.slice(start, caret);
  const match = /^([ \t]*)([-*+]|[0-9]{1,3}[.)])([ \t]+)(?:\[[ xX]\]([ \t]+))?/.exec(line);
  if (!match) return null;
  const [prefix, indent, marker, space, taskSpace] = match;
  const empty = prefix.length === line.length;
  if (blankOnly && !empty) return null;
  // Never remove a marker in front of existing text.
  if (empty && caret < text.length && text[caret] !== '\n') return null;

  // Only scan for fences once the current line matches a list marker.
  let fence = '';
  for (const [, marker] of text.slice(0, start).matchAll(/^[ \t]*(```|~~~)/gm)) {
    if (!fence) fence = marker;
    else if (marker === fence) fence = '';
  }
  if (fence) return null;

  const next = marker.replace(/^\d+/, n => String(Number(n) + 1).padStart(n.length, '0'));
  const task = taskSpace ? '[ ]' + taskSpace : '';
  return { start, empty, next, continuation: indent + next + space + task };
}

/** The next marker, shown only while the current item is still blank. */
export function listHint(text: string, caret: number): string | null {
  if (text[caret - 1] !== ' ' && text[caret - 1] !== '\t') return null;
  return listItem(text, caret, true)?.next ?? null;
}

// A line break in the message box. A null edit leaves the textarea in charge.
export function listBreak(text: string, caret: number): { from: number; insert: string } | null {
  const item = listItem(text, caret);
  if (!item) return null;
  if (item.empty) return { from: item.start, insert: '' };
  return { from: caret, insert: '\n' + item.continuation };
}
