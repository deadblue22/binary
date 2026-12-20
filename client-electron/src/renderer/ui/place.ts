// Where an anchored popover goes (ScreenPopover's rule, measured against the
// window): below its anchor when `tallest` fits there or there is at least as
// much room below as above, else above; its height is capped at the room on
// that side; horizontally it centers on the anchor (or aligns to an edge)
// and stays inside the window.

export interface Rect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface Placement {
  top: number;
  left: number;
  /** The most the content may be tall on the chosen side. */
  maxHeight: number;
  side: 'below' | 'above';
}

export function placePopover(
  anchor: Rect,
  content: { width: number; height: number },
  viewport: { width: number; height: number },
  opts: { gap?: number; margin?: number; tallest?: number; align?: 'center' | 'start' | 'end' } = {},
): Placement {
  const gap = opts.gap ?? 6;
  const margin = opts.margin ?? 8;
  const roomBelow = viewport.height - (anchor.top + anchor.height) - gap - margin;
  const roomAbove = anchor.top - gap - margin;
  const tallest = opts.tallest ?? content.height;
  const below = roomBelow >= tallest || roomBelow >= roomAbove;
  const maxHeight = Math.max(0, below ? roomBelow : roomAbove);
  const h = Math.min(content.height, maxHeight);
  const top = below ? anchor.top + anchor.height + gap : anchor.top - gap - h;
  const align = opts.align ?? 'center';
  let left = align === 'start' ? anchor.left : align === 'end' ? anchor.left + anchor.width - content.width : anchor.left + anchor.width / 2 - content.width / 2;
  left = Math.max(margin, Math.min(left, viewport.width - margin - content.width));
  return { top: Math.round(top), left: Math.round(Math.max(margin, left)), maxHeight: Math.floor(maxHeight), side: below ? 'below' : 'above' };
}
