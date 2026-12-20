// A server's name as the views show it.

import type { ServerState } from '../state/servers.ts';

export const displayName = (s: ServerState) => s.view.name || s.info?.name || s.view.url;
