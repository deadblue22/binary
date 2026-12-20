// GitHub issues and pull requests read straight from api.github.com (the
// Swift client's GitHubIssueAPI fallback), for servers that cannot read them
// or when they fail. The credential is the Mac's existing github.com login
// (`gh auth token`, run from fixed paths so it works when launched from the
// Finder); it stays in this process, is used only for requests to the fixed
// API host, and never reaches the page. The page gets parsed details or null.

import { execFile } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { parseIssue, validReference, type GitHubIssueDetails } from '../shared/github-issue.ts';

export const GH_PATHS = ['/opt/homebrew/bin/gh', '/usr/local/bin/gh', '/opt/local/bin/gh'];
export const TIMEOUT_MS = 15_000;
const TOKEN_TTL_MS = 60_000;

export interface GitHubDeps {
  fetch?: typeof fetch;
  /** The token, or null without a login (default: `gh auth token`). */
  credential?: () => Promise<string | null>;
  /** Whether a path is an executable file (default: fs.accessSync X_OK). */
  executable?: (path: string) => boolean;
  now?: () => number;
}

function isExecutable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** `gh auth token --hostname github.com` from the first gh found at the fixed paths. */
export function ghToken(executable: (p: string) => boolean = isExecutable): Promise<string | null> {
  const path = GH_PATHS.find(executable);
  if (!path) return Promise.resolve(null);
  return new Promise((resolve) => {
    const child = execFile(path, ['auth', 'token', '--hostname', 'github.com'], { timeout: TIMEOUT_MS, shell: false }, (err, stdout) => {
      if (err) return resolve(null);
      const t = String(stdout).trim();
      resolve(t || null);
    });
    child.stdin?.end();
  });
}

export class GitHubDirect {
  private readonly fetch: typeof fetch;
  private readonly credential: () => Promise<string | null>;
  private readonly now: () => number;
  private token: { value: Promise<string | null>; at: number } | null = null;

  constructor(deps: GitHubDeps = {}) {
    this.fetch = deps.fetch ?? fetch;
    const exe = deps.executable ?? isExecutable;
    this.credential = deps.credential ?? (() => ghToken(exe));
    this.now = deps.now ?? Date.now;
  }

  private tokenNow(): Promise<string | null> {
    const t = this.now();
    if (!this.token || t - this.token.at > TOKEN_TTL_MS) this.token = { value: this.credential().catch(() => null), at: t };
    return this.token.value;
  }

  /** The issue (`pull` false) or pull request, or null (invalid reference, no answer, not 200, not an issue). */
  async issue(repository: string, number: string, pull: boolean): Promise<GitHubIssueDetails | null> {
    if (!validReference(repository, number)) return null;
    const token = await this.tokenNow();
    const url = `https://api.github.com/repos/${repository}/${pull ? 'pulls' : 'issues'}/${number}`;
    const headers: Record<string, string> = { Accept: 'application/vnd.github+json' };
    if (token) headers.Authorization = 'Bearer ' + token;
    try {
      const res = await this.fetch(url, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (res.status !== 200) return null;
      return parseIssue(await res.json());
    } catch {
      return null;
    }
  }
}

/** Installs `github:issue` (repository, number, pull) -> details | null. */
export function installGitHubIpc(ipc: { handle(channel: string, fn: (e: unknown, ...a: unknown[]) => unknown): void }, direct = new GitHubDirect()): void {
  ipc.handle('github:issue', (_e, repository, number, pull) =>
    direct.issue(String(repository ?? ''), String(number ?? ''), pull === true));
}
