// Wiring of the inspector package into the window: the sidebar's usage
// footer, the usage store, and the transcript's "View output" hook (a task
// notification opens the task output sheet for the session shown).

import { selection } from '../state/navigation.ts';
import { startUsage } from '../state/usage.ts';
import { usageFooter } from '../sidebar/slots.ts';
import type { Transcript } from '../transcript/transcript.ts';
import { openTaskOutput } from './task-output.tsx';
import { UsageFooter } from './usage.tsx';

/** Once, in the main window, before the network port connects (its first messages carry `/info`'s usage). */
export function installInspector(): void {
  startUsage();
  usageFooter.value = UsageFooter;
}

/** The transcript's hooks this package answers: "View output" of a task notification (the session's task; a subagent's parent's). */
export function installTranscriptHooks(t: Transcript): void {
  t.hooks.viewOutput = (task, title) => {
    const r = selection.peek();
    if (r) openTaskOutput({ server: r.server, session: r.session, task, title });
  };
}
