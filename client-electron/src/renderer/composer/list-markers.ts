// Chromium's text-control ranges paint directly in the textarea. The native
// editor still owns wrapping, selection, IME, undo and the Markdown source.
import { listItems } from './list-break.ts';

// Electron supports this API ahead of TypeScript's DOM declarations.
type ValueRange = AbstractRange & { disconnect(): void };
type Field = HTMLTextAreaElement & { createValueRange(start: number, end: number): ValueRange };

export function listMarkers(field: HTMLTextAreaElement) {
  const el = field as Field;
  if (!el.createValueRange) return;
  const numbers = new Highlight();
  const bullets = new Highlight();
  CSS.highlights.set('composer-number', numbers);
  CSS.highlights.set('composer-bullet', bullets);
  const active: { range: ValueRange; style: Highlight }[] = [];

  function remove(from: number) {
    while (active.length > from) {
      const { range, style } = active.pop()!;
      style.delete(range);
      range.disconnect();
    }
  }

  return {
    update(text: string) {
      let i = 0;
      for (const { start, indent, marker } of listItems(text)) {
        const from = start + indent.length;
        const end = from + marker.length;
        const style = marker.length === 1 ? bullets : numbers;
        // Live ranges follow normal edits. Don't rebuild a long list when
        // the user types in the body of an item.
        const prev = active[i];
        if (prev?.style !== style || prev.range.startOffset !== from || prev.range.endOffset !== end) {
          remove(i);
          const range = el.createValueRange(from, end);
          style.add(range);
          active.push({ range, style });
        }
        i++;
      }
      remove(i);
    },
    dispose() {
      remove(0);
      if (CSS.highlights.get('composer-number') === numbers) CSS.highlights.delete('composer-number');
      if (CSS.highlights.get('composer-bullet') === bullets) CSS.highlights.delete('composer-bullet');
    },
  };
}
