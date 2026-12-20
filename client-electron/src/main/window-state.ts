// The main window's frame between launches (the system's frame restoration
// for the Swift WindowGroup): window.json in the settings folder holds the
// last normal bounds and whether it was maximized or full screen. A frame
// that no longer fits on any display is dropped, so the window never opens
// off screen. Minimum sizes follow the inspector setting (InspectorLayout:
// 1040×560 with it, 760×560 without).

import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeAtomic } from './files.ts';

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface WindowFrame {
  bounds?: Rect;
  maximized?: boolean;
  fullScreen?: boolean;
}

export const MIN_HEIGHT = 560;

export function minWidth(inspector: boolean): number {
  return inspector ? 1040 : 760;
}

/** The saved frame when at least a 100×60 corner of its title area shows on a display; otherwise none. */
export function usableFrame(saved: unknown, displays: Rect[]): WindowFrame {
  if (!saved || typeof saved !== 'object') return {};
  const f = saved as WindowFrame;
  const b = f.bounds;
  const out: WindowFrame = { maximized: !!f.maximized, fullScreen: !!f.fullScreen };
  if (!b || ![b.x, b.y, b.width, b.height].every((n) => typeof n === 'number' && Number.isFinite(n)) || b.width < 200 || b.height < 200) return out;
  const visible = displays.some((d) => {
    const w = Math.min(b.x + b.width, d.x + d.width) - Math.max(b.x, d.x);
    const top = Math.min(b.y + 60, d.y + d.height) - Math.max(b.y, d.y);
    return w >= 100 && top >= 30;
  });
  if (visible) out.bounds = { x: Math.round(b.x), y: Math.round(b.y), width: Math.round(b.width), height: Math.round(b.height) };
  return out;
}

export function readFrame(dir: string): unknown {
  try {
    return JSON.parse(readFileSync(join(dir, 'window.json'), 'utf8'));
  } catch {
    return undefined;
  }
}

export function writeFrame(dir: string, f: WindowFrame): void {
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeAtomic(join(dir, 'window.json'), JSON.stringify(f, null, 2) + '\n');
  } catch {}
}
