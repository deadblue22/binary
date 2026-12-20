// Fenwick (binary indexed) tree over row slot heights: O(log n) update,
// prefix sum (a row's offset) and search (the row at an offset). Grows by
// doubling; inserting or removing rows rebuilds it in O(n), which happens per
// history page or structural change, never per frame.

export class Fenwick {
  n = 0;
  private cap: number;
  private t: Float64Array;
  private v: Float64Array;
  private top = 1;

  constructor(cap = 64) {
    this.cap = Math.max(1, cap);
    this.t = new Float64Array(this.cap + 1);
    this.v = new Float64Array(this.cap);
    this.setTop();
  }

  private setTop(): void {
    this.top = 1;
    while (this.top * 2 <= this.cap) this.top *= 2;
  }

  get length(): number {
    return this.n;
  }

  get(i: number): number {
    return this.v[i];
  }

  /** Sets slot i; returns the change. */
  set(i: number, value: number): number {
    const d = value - this.v[i];
    if (d === 0) return 0;
    this.v[i] = value;
    for (let k = i + 1; k <= this.cap; k += k & -k) this.t[k] += d;
    return d;
  }

  /** Replaces all slots with `values` in O(n). */
  build(values: ArrayLike<number>): void {
    const n = values.length;
    if (n > this.cap) {
      this.cap = Math.max(n, this.cap * 2);
      this.v = new Float64Array(this.cap);
      this.t = new Float64Array(this.cap + 1);
      this.setTop();
    } else {
      this.v.fill(0);
      this.t.fill(0);
    }
    this.n = n;
    for (let i = 0; i < n; i++) {
      this.v[i] = values[i];
      this.t[i + 1] += values[i];
    }
    for (let k = 1; k <= this.cap; k++) {
      const p = k + (k & -k);
      if (p <= this.cap) this.t[p] += this.t[k];
    }
  }

  /** Appends one slot (amortized O(log n)). */
  push(value: number): void {
    if (this.n >= this.cap) {
      const vals = this.v.slice(0, this.n);
      this.build(Array.from(vals).concat([value]));
      return;
    }
    this.n++;
    this.set(this.n - 1, value);
  }

  /** Sum of slots [0, i). */
  prefix(i: number): number {
    let s = 0;
    for (let k = Math.min(i, this.cap); k > 0; k -= k & -k) s += this.t[k];
    return s;
  }

  total(): number {
    return this.prefix(this.n);
  }

  /** Index of the slot containing offset y (the last slot if y is past the end; 0 if empty). */
  find(y: number): number {
    let pos = 0;
    let rem = y;
    for (let step = this.top; step > 0; step >>= 1) {
      const k = pos + step;
      if (k <= this.cap && this.t[k] <= rem) {
        pos = k;
        rem -= this.t[k];
      }
    }
    return Math.max(0, Math.min(pos, this.n - 1));
  }

  values(): Float64Array {
    return this.v.slice(0, this.n);
  }
}

/**
 * Slots keyed by a position that can grow downwards (older pages) and
 * upwards (live rows) without renumbering: position p lives at index
 * p - base of a Fenwick tree with free room at both ends. Running out of
 * room at either end doubles the tree, so inserting k rows costs O(k log n)
 * amortized; unused slots are 0.
 */
export class SlotTree {
  /** Position of index 0. */
  base = 0;
  private f: Fenwick;
  private cap: number;

  constructor(cap = 256) {
    this.cap = cap;
    this.f = new Fenwick(cap);
    this.f.n = cap;
  }

  /** Empties the tree; positions [lo, hi) are about to be used. */
  reset(lo: number, hi: number): void {
    const room = Math.max(256, (hi - lo) * 2);
    this.cap = hi - lo + 2 * room;
    this.base = lo - room;
    this.f = new Fenwick(this.cap);
    this.f.n = this.cap;
  }

  /** Makes room for positions [lo, hi). Returns true when the tree was rebuilt. */
  ensure(lo: number, hi: number): boolean {
    if (lo >= this.base && hi <= this.base + this.cap) return false;
    const old = this.f.values();
    const oldBase = this.base;
    const usedLo = Math.min(lo, oldBase);
    const usedHi = Math.max(hi, oldBase + this.cap);
    const size = usedHi - usedLo;
    const room = Math.max(256, size);
    // Room on the side that ran out (and some on the other).
    const below = lo < oldBase ? room : Math.max(64, room >> 2);
    const above = hi > oldBase + this.cap ? room : Math.max(64, room >> 2);
    this.base = usedLo - below;
    this.cap = size + below + above;
    const v = new Float64Array(this.cap);
    v.set(old, oldBase - this.base);
    this.f = new Fenwick(this.cap);
    this.f.build(v);
    return true;
  }

  get(p: number): number {
    return this.f.get(p - this.base);
  }

  /** Sets the slot at position p; returns the change. */
  set(p: number, value: number): number {
    return this.f.set(p - this.base, value);
  }

  /** Sum of the slots of positions below p. */
  prefix(p: number): number {
    return this.f.prefix(p - this.base);
  }

  total(): number {
    return this.f.prefix(this.cap);
  }

  /** The position whose slot contains offset y, before clamping to the used range. */
  find(y: number): number {
    return this.f.find(y) + this.base;
  }
}
