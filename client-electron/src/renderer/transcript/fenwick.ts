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
