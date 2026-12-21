import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GLIDE_EASING, GLIDE_MS, STEP_SCALE, wheelNotch, type WheelInput } from '../src/renderer/transcript/glide.ts';

const ev = (o: Partial<WheelInput>): WheelInput => ({ deltaX: 0, deltaY: 0, deltaMode: 0, wheelDeltaY: 0, ctrlKey: false, metaKey: false, shiftKey: false, ...o });

test('the glide is the Swift client\'s: 2.5 × the step, 0.2 s, ease-out', () => {
  assert.equal(STEP_SCALE, 2.5);
  assert.equal(GLIDE_MS, 200);
  assert.equal(GLIDE_EASING, 'ease-out');
});

test('a mouse wheel notch: whole ticks of 120 in wheelDeltaY, the pixel step as Chromium gives it', () => {
  // macOS: 40 px a line, accelerated deltas keep whole ticks.
  assert.equal(wheelNotch(ev({ deltaY: 40, wheelDeltaY: -120 }), 800), 40);
  assert.equal(wheelNotch(ev({ deltaY: -40, wheelDeltaY: 120 }), 800), -40);
  assert.equal(wheelNotch(ev({ deltaY: 164, wheelDeltaY: -240 }), 800), 164);
  assert.equal(wheelNotch(ev({ deltaY: 4, wheelDeltaY: -120 }), 800), 4);
  // Windows (100 px a notch at three lines).
  assert.equal(wheelNotch(ev({ deltaY: 100, wheelDeltaY: -120 }), 800), 100);
  // Lines and pages, as other engines report a wheel.
  assert.equal(wheelNotch(ev({ deltaY: 3, deltaMode: 1 }), 800), 120);
  assert.equal(wheelNotch(ev({ deltaY: -1, deltaMode: 2 }), 800), -800);
});

test('precise devices, sideways and modified turns are left to Chromium', () => {
  // A trackpad (and a Magic Mouse): wheelDeltaY is 3 × the pixel delta.
  assert.equal(wheelNotch(ev({ deltaY: 7, wheelDeltaY: -21 }), 800), null);
  assert.equal(wheelNotch(ev({ deltaY: 18.48, wheelDeltaY: -55 }), 800), null);
  // A gesture's first event that carries no movement yet.
  assert.equal(wheelNotch(ev({ deltaY: 0, wheelDeltaY: 0 }), 800), null);
  // A high-resolution wheel on Windows (a fraction of WHEEL_DELTA per event).
  assert.equal(wheelNotch(ev({ deltaY: 25, wheelDeltaY: -30 }), 800), null);
  // Sideways only, pinch zoom (ctrl), ⌘ and shift (sideways on Windows and Linux).
  assert.equal(wheelNotch(ev({ deltaX: 40 }), 800), null);
  assert.equal(wheelNotch(ev({ deltaY: 40, wheelDeltaY: -120, ctrlKey: true }), 800), null);
  assert.equal(wheelNotch(ev({ deltaY: 40, wheelDeltaY: -120, metaKey: true }), 800), null);
  assert.equal(wheelNotch(ev({ deltaY: 40, wheelDeltaY: -120, shiftKey: true }), 800), null);
});
