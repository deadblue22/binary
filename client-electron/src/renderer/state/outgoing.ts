// Optimistic outgoing messages (the Swift SessionController's outgoing /
// settleOutgoing): a message shows in the transcript from the moment it is
// sent until the server's copy of it arrives. The copy is a new user row
// (not among those shown when it was sent) with the same trimmed text, or,
// since the server may reword it, the oldest message already marked sent
// goes when a new live user row arrives. History can replay old rows with
// new IDs, so it cannot be used for that fallback.
//
// It runs in the transcript worker, which has the rows: settling never
// costs the page's main thread a pass over the transcript.

export interface OutgoingMessage {
  id: string;
  text: string;
  /** The server took it; it shows up once the agent writes it down. */
  sent: boolean;
  /** User rows already shown when it was sent: its copy is a row not among these. */
  before: Set<string>;
}

export class OutgoingSettler {
  list: OutgoingMessage[] = [];
  /** Rows that already were some message's copy: each row settles one message at most. */
  private used = new Set<string>();

  add(id: string, text: string, before: Iterable<string>): void {
    if (!this.list.length) this.used.clear();
    this.list.push({ id, text, sent: false, before: new Set(before) });
  }

  remove(id: string): boolean {
    const n = this.list.length;
    this.list = this.list.filter((m) => m.id !== id);
    return this.list.length !== n;
  }

  /** Marks it sent; the caller settles against the rows shown, which may already hold its copy. */
  markSent(id: string): void {
    const m = this.list.find((x) => x.id === id);
    if (m) m.sent = true;
  }

  /** Drops the messages whose copy is among these user rows (in transcript order). Returns their ids. */
  settle(rows: Iterable<{ id: string; text: string }>, source: 'live' | 'sync' | 'stored' = 'live'): string[] {
    const out: string[] = [];
    if (!this.list.length) return out;
    for (const row of rows) {
      if (this.used.has(row.id)) continue;
      const t = row.text.trim();
      let match = -1;
      let firstSent = -1;
      for (let i = 0; i < this.list.length; i++) {
        const m = this.list[i];
        if (m.before.has(row.id)) continue;
        // Remember history even if the HTTP acknowledgement is still in flight:
        // markSent retries against the rows currently on screen.
        if (source !== 'live') m.before.add(row.id);
        if (source === 'stored') continue;
        if (m.text === t) {
          match = i;
          break;
        }
        if (source === 'live' && firstSent < 0 && m.sent) firstSent = i;
      }
      const i = match >= 0 ? match : firstSent;
      if (i < 0) continue;
      out.push(this.list[i].id);
      this.list.splice(i, 1);
      this.used.add(row.id);
      if (!this.list.length) break;
    }
    return out;
  }
}
