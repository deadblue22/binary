// Details of the GitHub references the inspector lists (the Swift client's
// Network/GitHubIssueAPI.swift and Stores/GitHubIssueCache.swift), with the
// fetching injected so tests never reach GitHub:
//   - each reference is read from the session's server (`GET /github/issue`,
//     only servers whose info says `githubIssueDetails`), else straight from
//     api.github.com through the main process (src/main/github.ts, which
//     holds the `gh` login; the page never sees a token);
//   - a PR tries `pulls` first; an issue that turns out to be a pull request
//     is read again as one;
//   - at most 4 at a time, 15 s each;
//   - a 5-minute cache, failures included.
// Also the list's order (GitHubReference.visible) and its heading.

import { signal } from '@preact/signals';
import { tr } from '../../shared/i18n.ts';
import { parseIssue, STATUS_RANK, type GitHubIssueDetails } from '../../shared/github-issue.ts';
import type { GitHubReference } from '../../shared/github-refs.ts';

export const LIFETIME_MS = 300_000;
export const CONCURRENCY = 4;
export const TIMEOUT_MS = 15_000;
/** Rows shown until "See all". */
export const PREVIEW_COUNT = 5;

export const referenceId = (r: GitHubReference): string => r.repository.toLowerCase() + '#' + r.number;

/** The page on github.com (by the kind the text gave: issues/ also redirects to a pull request). */
export function referenceUrl(r: GitHubReference): string {
  return `https://github.com/${r.repository}/${r.kind === 'PR' ? 'pull' : 'issues'}/${r.number}`;
}

export interface IssueSource {
  /** The server's `GET /github/issue` JSON; absent when the server can't read issues. Throws on failure. */
  server?: (repository: string, number: string, kind: 'PR' | 'Issue') => Promise<unknown>;
  /** api.github.com through the main process: details or null. */
  direct: (repository: string, number: string, pull: boolean) => Promise<GitHubIssueDetails | null>;
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timed out')), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      },
    );
  });
}

/** One reference's details, or null (GitHubIssueAPI.details). */
export async function issueDetails(ref: GitHubReference, src: IssueSource, timeoutMs = TIMEOUT_MS): Promise<GitHubIssueDetails | null> {
  const read = async (pull: boolean): Promise<GitHubIssueDetails | null> => {
    if (src.server) {
      try {
        const d = parseIssue(await withTimeout(src.server(ref.repository, ref.number, pull ? 'PR' : 'Issue'), timeoutMs));
        if (d) return d;
      } catch {
        // Falls back to api.github.com.
      }
    }
    try {
      return await withTimeout(src.direct(ref.repository, ref.number, pull), timeoutMs);
    } catch {
      return null;
    }
  };
  if (ref.kind === 'PR') {
    const pull = await read(true);
    if (pull) return pull;
  }
  const issue = await read(false);
  // An untyped owner/repo#number can turn out to be a pull request.
  if (ref.kind !== 'PR' && issue?.kind === 'PR' && issue.author !== undefined) return (await read(true)) ?? issue;
  return issue;
}

export type Loader = (refs: GitHubReference[], receive: (id: string, details: GitHubIssueDetails | null) => void) => Promise<void>;

/** Reads `refs`, at most `limit` at a time, handing each result over as it comes (GitHubIssueAPI.load). */
export function issueLoader(src: IssueSource, limit = CONCURRENCY, timeoutMs = TIMEOUT_MS): Loader {
  return async (refs, receive) => {
    let next = 0;
    const worker = async () => {
      while (next < refs.length) {
        const ref = refs[next++];
        receive(referenceId(ref), await issueDetails(ref, src, timeoutMs));
      }
    };
    await Promise.all(Array.from({ length: Math.min(limit, refs.length) }, worker));
  };
}

export interface Lookup {
  details: GitHubIssueDetails | null;
  expiresAt: number;
}

/** Looked-up details by reference id, each kept 5 minutes (GitHubIssueCache). */
export class GitHubIssueCache {
  private readonly lookups = new Map<string, Lookup>();
  private loading = new Set<string>();
  private readonly revision = signal(0);
  private readonly load: Loader;
  private readonly now: () => number;

  constructor(load: Loader, now: () => number = Date.now) {
    this.load = load;
    this.now = now;
  }

  lookup(r: GitHubReference): Lookup | undefined {
    // Subscribe the heading and the list themselves, including when the
    // lookup began in a different session before this view was mounted.
    void this.revision.value;
    return this.lookups.get(referenceId(r));
  }

  details(r: GitHubReference): GitHubIssueDetails | null | undefined {
    return this.lookup(r)?.details;
  }

  /** Looks up the rows not loading and not fresh; forgets expired lookups of rows no longer shown. */
  async refresh(rows: GitHubReference[]): Promise<void> {
    const date = this.now();
    const pending = rows.filter((r) => {
      const id = referenceId(r);
      return !this.loading.has(id) && (this.lookups.get(id)?.expiresAt ?? -Infinity) <= date;
    });
    if (!pending.length) return;
    for (const r of pending) this.loading.add(referenceId(r));
    const visible = new Set(rows.map(referenceId));
    for (const [id, l] of this.lookups) if (l.expiresAt <= date && !visible.has(id) && !this.loading.has(id)) this.lookups.delete(id);
    const receive = (id: string, details: GitHubIssueDetails | null) => {
      this.lookups.set(id, { details, expiresAt: this.now() + LIFETIME_MS });
      this.loading.delete(id);
      this.revision.value = this.revision.peek() + 1;
    };
    try {
      await this.load(pending, receive);
    } catch {
      // A failed batch must not leave its remaining rows marked in flight.
      for (const r of pending) {
        const id = referenceId(r);
        if (this.loading.has(id)) receive(id, null);
      }
    }
  }

  /** How long until the first of the rows' lookups expires (ms). */
  refreshDelay(rows: GitHubReference[]): number {
    let next = Infinity;
    for (const r of rows) {
      const id = referenceId(r);
      if (this.loading.has(id)) continue;
      const l = this.lookups.get(id);
      if (l && l.expiresAt < next) next = l.expiresAt;
    }
    return Math.max(0, next === Infinity ? LIFETIME_MS : next - this.now());
  }
}

type DetailsOf = (r: GitHubReference) => GitHubIssueDetails | null | undefined;

/**
 * The rows to show (GitHubReference.visible): the most recently updated
 * first (ties by id), the first 5 unless expanded, then grouped by status
 * (open, draft, merged, closed, unknown) keeping that order within a status.
 */
export function visibleReferences(rows: GitHubReference[], expanded: boolean, details: DetailsOf): GitHubReference[] {
  const updated = (r: GitHubReference) => details(r)?.updatedAt ?? -Infinity;
  const recent = rows.slice().sort((a, b) => {
    const l = updated(a);
    const r = updated(b);
    if (l === r) {
      const x = referenceId(a);
      const y = referenceId(b);
      return x < y ? -1 : x > y ? 1 : 0;
    }
    return l > r ? -1 : 1;
  });
  const rank = (r: GitHubReference) => {
    const d = details(r);
    return d ? STATUS_RANK[d.status] : Number.MAX_SAFE_INTEGER;
  };
  return recent.slice(0, expanded ? recent.length : PREVIEW_COUNT).sort((a, b) => rank(a) - rank(b));
}

/** "Pull Requests", "Issues" or "Issues and PRs" by the kinds listed. */
export function referencesHeading(rows: GitHubReference[], details: DetailsOf): string {
  const kinds = new Set(rows.map((r) => details(r)?.kind ?? r.kind));
  if (kinds.size === 1 && kinds.has('PR')) return tr('Pull Requests');
  if (kinds.size === 1 && kinds.has('Issue')) return tr('Issues');
  return tr('Issues and PRs');
}
