// Fenwick (binary indexed) tree over row slot heights: O(log n) update,
// prefix sum (a row's offset) and search (the row at an offset).

export class Fenwick {
  constructor(n) {
    this.n = n;
    this.t = new Float64Array(n + 1);
    this.v = new Float64Array(n);
    this.top = 1;
    while (this.top * 2 <= n) this.top *= 2;
  }

  get(i) {
    return this.v[i];
  }

  set(i, value) {
    const d = value - this.v[i];
    if (d === 0) return 0;
    this.v[i] = value;
    for (let k = i + 1; k <= this.n; k += k & -k) this.t[k] += d;
    return d;
  }

  // Sum of slots [0, i).
  prefix(i) {
    let s = 0;
    for (let k = i; k > 0; k -= k & -k) s += this.t[k];
    return s;
  }

  total() {
    return this.prefix(this.n);
  }

  // Index of the slot containing offset y (the last slot if y is past the end).
  find(y) {
    let pos = 0;
    let rem = y;
    for (let step = this.top; step > 0; step >>= 1) {
      const k = pos + step;
      if (k <= this.n && this.t[k] <= rem) {
        pos = k;
        rem -= this.t[k];
      }
    }
    return Math.min(pos, this.n - 1);
  }
}
