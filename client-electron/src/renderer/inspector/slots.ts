// Mount points in the inspector for other packages.
//
//   githubReferences.value = GitHubReferenceCard;   // the GitHub package's card, second in the session inspector
//                                                   // (after Session) and after the Subagent card in the subagent one
//
// The component gets the session it is shown for; it renders nothing (null)
// when there are no references. `agent` is set in the subagent inspector:
// the references of that subagent's conversation.

import { signal } from '@preact/signals';
import type { ComponentType } from 'preact';

export interface GitHubReferencesProps {
  server: string;
  session: string;
  agent?: string;
}

export const githubReferences = signal<ComponentType<GitHubReferencesProps> | null>(null);
