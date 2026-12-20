// The state icon of a GitHub reference (GitHubReferenceRow.swift
// GitHubStateIcon): an issue gets an SF Symbol look-alike, a pull request
// the hand-drawn branch glyph, so a PR reads as one even when the status
// colors are hard to tell apart. Drawn in currentColor.

import type { GitHubIssueStatus } from '../../shared/github-issue.ts';
import { icon } from '../ui/icons.ts';

const node = (x: number, y: number) => `<circle cx="${x}" cy="${y}" r="1.7"/>`;

/** The pull request glyph in a 16 × 16 box, per status (the Swift Canvas paths). */
export function pullRequestSvg(status: GitHubIssueStatus, size = 15): string {
  let paths = node(3.5, 3) + node(3.5, 13) + '<path d="M3.5 5L3.5 11"/>' + node(12, 13);
  let extra = '';
  switch (status) {
    case 'merged':
      paths += '<path d="M3.5 5Q4 10 12 11"/>';
      break;
    case 'closed':
      paths += '<path d="M12 11L12 8M10 2L14 6M14 2L10 6"/>';
      break;
    case 'draft':
      extra = '<path d="M12 3L12 10" stroke-width="1.8" stroke-dasharray="1 3" stroke-linecap="round"/>';
      break;
    case 'open':
      paths += '<path d="M12 11L12 6Q12 3.5 9 3.5L7.5 3.5M9.5 1.5L7.5 3.5L9.5 5.5"/>';
      break;
  }
  return `<svg class="gh-pr" width="${size}" height="${size}" viewBox="0 0 16 16" fill="none" stroke="currentColor" aria-hidden="true">` +
    `${extra}<g stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">${paths}</g></svg>`;
}

/** The icon's markup: unknown (no details), issue, or pull request. */
export function stateIconHtml(kind: string | undefined, status: GitHubIssueStatus | undefined, size = 15): string {
  if (!status) return icon('questionmark.circle', { size });
  if (kind !== 'PR') return icon(status === 'closed' ? 'checkmark.circle' : 'circle.circle', { size });
  return pullRequestSvg(status, size);
}
