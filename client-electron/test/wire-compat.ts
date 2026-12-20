// Compile-time check (npm run check:wire): the wire types in
// src/shared/wire.ts against the server's own types. Needs the server's
// dependencies installed (cd ../server && npm ci) for its imports to resolve.
// Nothing here runs.

import type { Summary as S, SubagentInfo as Sub, McpServer as MS, TakeoverResult as TR, LayoutUpdate as LU, CreateRequest as CR } from '../../server/src/manager.js';
import type { GitInfo as GI } from '../../server/src/git.js';
import type { AgentUpgradeState as AU } from '../../server/src/agent-upgrade.js';
import type { Command as C } from '../../server/src/commands.js';
import type { SearchResult as SR, SearchSnippet as SS } from '../../server/src/search.js';
import type { Entry as E, Block as B } from '../../server/src/normalize.js';
import type { PermissionRequest as P, PartialBlock as PB, Decision as D, BackgroundTask as BT, ImageInput as II, SettingsUpdate as SU } from '../../server/src/session.js';
import type { Layout as L } from '../../server/src/store.js';
import type { PlanUsage as PU } from '../../server/src/session.js';
import type { readTaskOutput } from '../../server/src/bgtasks.js';
import type { Text } from '../../server/src/i18n.js';
import type * as W from '../src/shared/wire.ts';

/** What JSON.stringify makes of a server value: Text rendered to a string. */
type Rendered<T> = T extends Text
  ? string
  : T extends (infer U)[]
    ? Rendered<U>[]
    : T extends object
      ? { [K in keyof T]: Rendered<T[K]> }
      : T;

/** The server's value fits the client's type, and both name the same fields. */
type Fits<Server, Client> = [Rendered<Server>] extends [Client]
  ? [Exclude<keyof Server, keyof Client>, Exclude<keyof Client, keyof Server>] extends [never, never]
    ? true
    : { missingOrExtra: [Exclude<keyof Server, keyof Client>, Exclude<keyof Client, keyof Server>] }
  : { notAssignable: Rendered<Server> };

const ok = <T extends true>(): T => true as T;

ok<Fits<S, W.Summary>>();
ok<Fits<E, W.Entry>>();
ok<Fits<B, W.Block>>();
ok<Fits<PB, W.PartialBlock>>();
ok<Fits<BT, W.BackgroundTask>>();
ok<Fits<L, W.Layout>>();
ok<Fits<Sub, W.SubagentInfo>>();
ok<Fits<SR, W.SearchResult>>();
ok<Fits<SS, W.SearchSnippet>>();
ok<[W.LayoutUpdate] extends [LU] ? true : false>();
// Requests the client sends must be what the server reads.
ok<[W.Decision] extends [D] ? true : false>();
ok<[D] extends [W.Decision] ? true : false>();
ok<Fits<II, W.WireImage>>();
// PermissionRequest.suggestions are the SDK's PermissionUpdate objects, kept opaque here.
ok<Fits<Omit<P, 'suggestions'>, Omit<W.PermissionRequest, 'suggestions'>>>();
ok<Fits<C, W.SlashCommand>>();
ok<Fits<MS, W.McpServer>>();
ok<Fits<TR, Omit<W.TakeoverResult, 'session'>>>();
ok<[W.SettingsUpdate] extends [SU] ? true : false>();
ok<[SU] extends [W.SettingsUpdate] ? true : false>();
// New-session and agents requests (renderer/new-session/).
ok<Fits<GI, W.GitInfo>>();
ok<Fits<AU, W.AgentUpgrade>>();
ok<Fits<Omit<CR, 'images'>, Omit<W.CreateSessionRequest, 'images'>>>();
ok<[W.CreateSessionRequest] extends [CR] ? true : false>();
// Plan usage and task output (renderer/inspector/).
ok<Fits<PU, W.PlanUsage>>();
ok<Fits<NonNullable<Awaited<ReturnType<typeof readTaskOutput>>>, W.TaskOutput>>();
