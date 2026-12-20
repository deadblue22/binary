// Messages between the network process (src/net) and a renderer, over the
// MessagePort the main process hands to both. The renderer never sees a
// server token: it names servers by id and asks the network process to act.
//
// Transcript payloads (snapshot / delta / entries / pages) travel as JSON
// text (`entriesJson`): the renderer's main thread hands the string to the
// transcript worker unparsed, so large histories are never parsed or
// structured-cloned on the UI thread.

import type { Decision, GlobalEvent, PartialBlock, PermissionRequest, SendResult, ServerInfo, Summary } from './wire.ts';

/** A configured server as renderers see it (no token). */
export interface ServerView {
  id: string;
  name: string;
  url: string;
  /** Found from the local binaryd's server.json ("This Mac"). */
  local: boolean;
}

/** A server as the main and network processes keep it. */
export interface ServerConfig extends ServerView {
  token: string;
}

export type ConnStatus = { kind: 'connecting' } | { kind: 'online' } | { kind: 'offline'; message: string };

/** A session stream event, with transcript entries kept as JSON text. */
export type StreamEvent =
  | { type: 'snapshot'; gen: string; hasMore: boolean; session: Summary; partial: PartialBlock | null; permissions: PermissionRequest[]; entriesJson: string; count: number }
  | { type: 'delta'; gen: string; anchor: string; session: Summary; partial: PartialBlock | null; permissions: PermissionRequest[]; entriesJson: string; count: number }
  | { type: 'entries'; gen: string; entriesJson: string; count: number }
  | { type: 'partial'; partial: PartialBlock | null }
  | { type: 'session'; session: Summary }
  | { type: 'permission'; permission: PermissionRequest }
  | { type: 'permissions'; permissions: PermissionRequest[] }
  | { type: 'permission_resolved'; id: string }
  | { type: 'notice'; level: string; text: string }
  /** The stream connected (`connected: true`) or dropped and is retrying. */
  | { type: 'link'; connected: boolean; error?: string; notFound?: boolean };

/** Network process -> renderer. */
export type NetToRenderer =
  | { t: 'servers'; servers: ServerView[] }
  | { t: 'status'; server: string; status: ConnStatus; info?: ServerInfo }
  | { t: 'global'; server: string; ev: GlobalEvent }
  | { t: 'stream'; sub: number; ev: StreamEvent }
  | { t: 'reply'; id: number; ok: true; value: unknown }
  | { t: 'reply'; id: number; ok: false; error: string; status?: number };

/** Calls a renderer can make; each returns a promise of the given type. */
export interface NetCalls {
  /** Opens a session's event stream; events arrive as `stream` messages for the returned sub. */
  openSession(server: string, session: string, tail: number): number;
  closeSession(sub: number): void;
  /** Entries before `before` (a seq), oldest first. */
  entriesPage(server: string, session: string, before: number, limit: number): { gen: string; hasMore: boolean; entriesJson: string; count: number };
  send(server: string, session: string, text: string): SendResult;
  interrupt(server: string, session: string): void;
  stop(server: string, session: string): void;
  respond(server: string, session: string, request: string, decision: Decision): void;
  reconnect(server: string): void;
}

export type NetMethod = keyof NetCalls;

/** Renderer -> network process. */
export type RendererToNet =
  | { t: 'hello' }
  | { t: 'call'; id: number; method: NetMethod; args: unknown[] };

/** Main -> network process (over the utility process's parent port). */
export type MainToNet =
  | { t: 'config'; servers: ServerConfig[]; lang: string }
  /** A renderer's port arrives with this message. */
  | { t: 'port' };
