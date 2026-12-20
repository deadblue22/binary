// A GitHub issue or pull request as the inspector shows it (the Swift
// client's Network/GitHubIssueAPI.swift GitHubIssueDetails), read from the
// JSON of `GET /github/issue` (binaryd) or of api.github.com, which share the
// field names: title, state, draft, user.login, body, head.ref, base.ref,
// merged_at, updated_at, pull_request.merged_at.

export type GitHubIssueStatus = 'open' | 'draft' | 'merged' | 'closed';

export interface GitHubIssueDetails {
  title: string;
  kind: 'PR' | 'Issue';
  status: GitHubIssueStatus;
  /** updated_at, ms since the epoch. */
  updatedAt: number;
  author?: string;
  head?: string;
  base?: string;
  /** The first 512 characters of the body. */
  body?: string;
}

/** Status order of the list: open, draft, merged, closed (unknown last). */
export const STATUS_RANK: Record<GitHubIssueStatus, number> = { open: 0, draft: 1, merged: 2, closed: 3 };

/** What binaryd accepts for `repository` and `number` (server/src/api.ts). */
export const REPOSITORY_RE = /^[a-z0-9][a-z0-9-]{0,38}\/(?!\.{1,2}$)[a-z0-9_.-]{1,100}$/i;
export const NUMBER_RE = /^[1-9][0-9]{0,9}$/;

export function validReference(repository: string, number: string): boolean {
  return typeof repository === 'string' && typeof number === 'string' && REPOSITORY_RE.test(repository) && NUMBER_RE.test(number);
}

const obj = (v: unknown): Record<string, unknown> | undefined => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

/**
 * The details, or null when the JSON is not an issue (Swift's decoding fails:
 * no title, no parseable updated_at, or a state other than open / closed).
 */
export function parseIssue(json: unknown): GitHubIssueDetails | null {
  const o = obj(json);
  if (!o) return null;
  const title = str(o.title);
  const updated = str(o.updated_at);
  const state = str(o.state);
  if (title === undefined || updated === undefined || (state !== 'open' && state !== 'closed')) return null;
  const updatedAt = Date.parse(updated);
  if (Number.isNaN(updatedAt)) return null;
  const pr = obj(o.pull_request);
  const head = str(obj(o.head)?.ref);
  const base = str(obj(o.base)?.ref);
  const author = str(obj(o.user)?.login);
  const body = str(o.body);
  // An explicit `null` pull_request is an issue; a present object (even empty) is a PR.
  const kind: 'PR' | 'Issue' = pr || obj(o.head) ? 'PR' : 'Issue';
  let status: GitHubIssueStatus;
  if (str(o.merged_at) || str(pr?.merged_at)) status = 'merged';
  else if (state === 'closed') status = 'closed';
  else if (o.draft === true) status = 'draft';
  else status = 'open';
  return {
    title, kind, status, updatedAt,
    ...(author !== undefined && { author }),
    ...(head !== undefined && { head }),
    ...(base !== undefined && { base }),
    ...(body !== undefined && { body: body.slice(0, 512) }),
  };
}
