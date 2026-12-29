import { signal } from '@preact/signals';
import { bridge, hasBridge } from './bridge.ts';

export const copyNotice = signal<'copied' | 'failed' | null>(null);
let latest = 0;
let timer: ReturnType<typeof setTimeout> | undefined;
let reset: (() => void) | undefined;

export function writeText(text: string): Promise<void> {
  return hasBridge() ? bridge().copyText(text) : navigator.clipboard.writeText(text);
}

// Only the most recent request owns the feedback. Never display clipboard contents
// or IPC errors (which may contain part of the data).
export async function performCopy(write: () => Promise<void>, inline?: (copied: boolean) => void): Promise<void> {
  const request = ++latest;
  let ok = false;
  try {
    await write();
    ok = true;
  } catch {
    // A rejected write must not show a checkmark.
  }
  if (request !== latest) return;
  clearTimeout(timer);
  reset?.();
  reset = undefined;
  if (ok && inline) {
    copyNotice.value = null;
    inline(true);
    reset = () => inline(false);
  } else {
    copyNotice.value = ok ? 'copied' : 'failed';
  }
  timer = setTimeout(() => {
    reset?.();
    reset = undefined;
    copyNotice.value = null;
  }, ok ? 1200 : 2400);
}

// A native menu has already closed when its action runs.
export function copyText(text: string): void {
  void performCopy(() => writeText(text));
}
