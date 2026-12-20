// An anchored popover (ScreenPopover): opens below its anchor, or above when
// there is more room there, stays inside the window, and closes on a click
// outside it or Esc. Its first field (or control) takes focus, as the Swift
// popover is made key.
//
//   const btn = useRef<HTMLButtonElement>(null);
//   const [open, setOpen] = useState(false);
//   <Button ref={btn} onClick={() => setOpen(!open)}>…</Button>
//   <Popover anchor={btn.current} open={open} onClose={() => setOpen(false)} width={320}>…</Popover>

import { createPortal, type ComponentChildren, type CSSProperties } from 'preact';
import { useLayoutEffect, useRef } from 'preact/hooks';
import { focusFirst, pushLayer } from './layers.ts';
import { placePopover } from './place.ts';
import { cx } from './controls.tsx';

export interface PopoverProps {
  anchor: Element | null | undefined;
  open: boolean;
  onClose: () => void;
  children: ComponentChildren;
  /** Content width in px (default: its own). */
  width?: number;
  /** The height it would like; decides the side (ScreenPopover `tallest`). Default: its measured height. */
  tallest?: number;
  align?: 'center' | 'start' | 'end';
  class?: string;
  /** Don't move focus into the popover. */
  noFocus?: boolean;
}

export function Popover(p: PopoverProps) {
  if (!p.open || !p.anchor) return null;
  return createPortal(<PopoverBody {...p} />, document.body);
}

function PopoverBody({ anchor, onClose, children, width, tallest, align, class: c, noFocus }: PopoverProps) {
  const ref = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;

  useLayoutEffect(() => {
    const el = ref.current!;
    const place = () => {
      if (!anchor || !anchor.isConnected) return close.current();
      el.style.maxHeight = '';
      const a = anchor.getBoundingClientRect();
      const pos = placePopover(a, { width: el.offsetWidth, height: el.scrollHeight }, { width: window.innerWidth, height: window.innerHeight }, { tallest, align });
      el.style.top = pos.top + 'px';
      el.style.left = pos.left + 'px';
      el.style.maxHeight = pos.maxHeight + 'px';
      el.dataset.side = pos.side;
    };
    place();
    const ro = new ResizeObserver(place);
    ro.observe(el);
    window.addEventListener('resize', place);
    // A press outside closes it; one on the anchor is left to the anchor (which toggles).
    const down = (e: PointerEvent) => {
      const t = e.target as Node;
      if (el.contains(t) || anchor?.contains(t)) return;
      close.current();
    };
    document.addEventListener('pointerdown', down, true);
    const pop = pushLayer({ root: el, onEscape: () => close.current() });
    if (!noFocus) focusFirst(el);
    return () => {
      ro.disconnect();
      window.removeEventListener('resize', place);
      document.removeEventListener('pointerdown', down, true);
      pop();
    };
  }, [anchor]);

  return (
    <div ref={ref} class={cx('k-popover continuous', c)} role="dialog" style={width ? ({ width: width + 'px' } as CSSProperties) : undefined}>
      {children}
    </div>
  );
}
