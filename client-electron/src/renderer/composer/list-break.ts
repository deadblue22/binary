// Match the same line starts for display and continuation. Outside a code
// fence, a marker becomes a list item only after its first space or tab.
const prefix = /^([ \t]*)(?:(```|~~~)|([-*+]|[0-9]{1,3}[.)])([ \t]+)(?:\[[ xX]\]([ \t]+))?)/gm;

export function* listItems(text: string) {
  let fence = '';
  for (const match of text.matchAll(prefix)) {
    const [raw, indent, delimiter, marker, space, taskSpace] = match;
    if (delimiter) {
      if (!fence) fence = delimiter;
      else if (fence === delimiter) fence = '';
    } else if (!fence) {
      yield { start: match.index, length: raw.length, indent, marker, space, taskSpace };
    }
  }
}

// A line break in the message box. A null edit leaves the textarea in charge.
export function listBreak(text: string, caret: number): { from: number; insert: string } | null {
  if (caret < 2) return null;
  const start = text.lastIndexOf('\n', caret - 1) + 1;
  for (const item of listItems(text.slice(0, caret))) {
    if (item.start !== start) continue;
    const { length, indent, marker, space, taskSpace } = item;
    if (start + length === caret) {
      // Never remove a marker in front of existing text.
      if (caret < text.length && text[caret] !== '\n') return null;
      return { from: start, insert: '' };
    }
    const next = marker.replace(/^\d+/, n => String(Number(n) + 1).padStart(n.length, '0'));
    const task = taskSpace ? '[ ]' + taskSpace : '';
    return { from: caret, insert: '\n' + indent + next + space + task };
  }
  return null;
}
