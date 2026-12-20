// The open session's controller as a signal (session/session-view.tsx sets
// it), for views beside the session that read its live state without the
// session view: the inspector's lost-connection icon. Null while a subagent,
// a new session or nothing shows.

import { signal } from '@preact/signals';
import type { SessionController } from './session.ts';

export const openSession = signal<SessionController | null>(null);
