// Render counts per card and per row (by label), read by the end-to-end run
// to check that a summary update re-renders only the rows whose value changed,
// and that scrolling or streaming the transcript re-renders nothing here.

export const renders: Record<string, number> = {};

export function counted(name: string): void {
  renders[name] = (renders[name] ?? 0) + 1;
}
