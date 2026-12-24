// The GitHub references card in the inspector (inspector/slots.ts
// `githubReferences`): the open session's references in an InspectorCard
// titled "Pull Requests", "Issues" or "Issues and PRs" with the count.
// A subagent's inspector shows none: its conversation is not one the network
// process tracks references for (the Swift client lists them for sessions
// only, too).

import type { GitHubReferencesProps as SlotProps } from '../inspector/slots.ts';
import { githubReferences } from '../inspector/slots.ts';
import { InspectorCard } from '../inspector/pieces.tsx';
import { openSession } from '../state/open-session.ts';
import { GitHubReferences } from './references.tsx';

export function GitHubReferenceCard({ server, session, agent }: SlotProps) {
  const ctl = openSession.value;
  if (agent || !ctl || ctl.server !== server || ctl.id !== session) return null;
  return (
    <GitHubReferences
      key={server + '\n' + session}
      session={ctl}
      card={({ title, count, children }) => <InspectorCard section="github" title={title} inlineCount={count}>{children}</InspectorCard>}
    />
  );
}

/** Mounts the card in the inspector (main window). */
export function installGitHubReferences(): void {
  githubReferences.value = GitHubReferenceCard;
}
