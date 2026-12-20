// GitHub issue and pull request references in a transcript (the Swift
// client's Models/GitHubReferences.swift): full links anywhere, `owner/repo#n`
// short forms in user and assistant text. The transcript cache keeps the
// references of rows it trims (`referenceHistory`), so the inspector can
// still list them; the inspector's own scan uses the same functions.

import type { Entry } from './wire.ts';

export interface GitHubReference {
  repository: string;
  number: string;
  /** "PR", "Issue", or absent when the text did not say. */
  kind?: string;
}

/** References preceding a saved transcript window. A `before` cursor means the earlier prefix is still unscanned. */
export interface GitHubReferenceHistory {
  before?: string | null;
  references: GitHubReference[];
}

// Consumes a Markdown link's label along with its destination so [PR #12](…/pull/12)
// contributes only the qualified reference. Stops before fragments and subpages.
const LINK = String.raw`(?:(?:\[[^\[\]\n]*\]\()?(?<![a-z0-9./@_-])(?:https?://)?github\.com/([a-z0-9-]+/[a-z0-9_.-]+)/(issues|pull)/([1-9][0-9]*)(?![a-z0-9_]))`;
const SHORT = String.raw`(?<![a-z0-9_./#-])(?:(pull[ \t]+request|pr|issue)[ \t]*)?([a-z0-9-]+/[a-z0-9_.-]+)#([1-9][0-9]*)(?![a-z0-9_])`;
const LINKS = new RegExp(LINK, 'gi');
const MENTIONS = new RegExp(LINK + '|' + SHORT, 'gi');

const refId = (r: GitHubReference) => r.repository.toLowerCase() + '#' + r.number;

/** An ordered, deduplicated set: the first appearance wins, a typed mention upgrades an untyped one. */
export class GitHubReferences {
  private byId = new Map<string, GitHubReference>();

  constructor(refs: GitHubReference[] = []) {
    for (const r of refs) this.add(r);
  }

  get values(): GitHubReference[] {
    return [...this.byId.values()];
  }

  get size(): number {
    return this.byId.size;
  }

  add(r: GitHubReference): void {
    const id = refId(r);
    const old = this.byId.get(id);
    if (old && (old.kind || !r.kind)) return;
    // Map keeps the first insertion's position when a key is set again.
    this.byId.set(id, r.kind ? { repository: r.repository, number: r.number, kind: r.kind } : { repository: r.repository, number: r.number });
  }

  merge(other: GitHubReferences | GitHubReference[]): void {
    for (const r of Array.isArray(other) ? other : other.values) this.add(r);
  }

  /** Scans user and assistant entries, in order. */
  append(entries: Iterable<Entry>): void {
    for (const e of entries) {
      if (e.kind !== 'user' && e.kind !== 'assistant') continue;
      for (const b of e.blocks ?? []) {
        if (b.type === 'text' || b.type === 'tool_result') this.scan(b.text ?? '', b.type === 'tool_result');
        else if (b.type === 'tool_use' && b.input !== undefined) this.scanInput(b.input);
      }
    }
  }

  private scan(text: string, linksOnly: boolean): void {
    if (!text) return;
    if (linksOnly && !text.toLowerCase().includes('github.com/')) return;
    const re = linksOnly ? LINKS : MENTIONS;
    re.lastIndex = 0;
    for (let m = re.exec(text); m; m = re.exec(text)) {
      if (m[1] && m[3]) this.add({ repository: m[1], number: m[3], kind: m[2].toLowerCase() === 'pull' ? 'PR' : 'Issue' });
      else if (m[5] && m[6]) this.add({ repository: m[5], number: m[6], ...(m[4] && { kind: m[4].toLowerCase() === 'issue' ? 'Issue' : 'PR' }) });
    }
  }

  private scanInput(v: unknown): void {
    if (typeof v === 'string') this.scan(v, true);
    else if (Array.isArray(v)) for (const x of v) this.scanInput(x);
    else if (v && typeof v === 'object') {
      const o = v as Record<string, unknown>;
      for (const k of Object.keys(o).sort()) this.scanInput(o[k]);
    }
  }
}
