# Binary design

Binary manages Claude Code, Codex and Antigravity CLI sessions on one or more machines. Two clients use it: the Mac client, an Electron app in `client-electron/` (see its README), and the iOS app in `client/`, a SwiftUI app. Both show the session list, conversation log, settings and approval UI. The diagram shows the original Claude Code path.

```
┌───────── macOS · iOS ──────────┐            ┌────────────── macOS / Linux ───────────────┐
│ Binary (Electron · SwiftUI)    │  REST      │ binaryd (TypeScript / Node.js)             │
│  · multiple servers            │ ─────────▶ │  ├─ HTTP API /api/v1 (Bearer token)        │
│  · session list, groups        │            │  ├─ SSE streams (global + per session)     │
│  · conversation (streaming)    │ ◀───────── │  ├─ Manager: list, external state, summary │
│  · composer / approvals / Q&A  │  SSE       │  ├─ Session: query() lifecycle, merged log │
│  · new session (remote dirs)   │            │  └─ Store (~/.binary)                      │
└────────────────────────────────┘            └──────────────┬─────────────────────────────┘
                                                             │ official Claude Agent SDK
                                                             │ query() / listSessions() / getSessionMessages() …
                                                             ▼
                                               Claude Code (official, unmodified, bundled with and matching the SDK)
```

## 1. Key decisions

| Decision | Choice | Rationale |
|---|---|---|
| How Claude is driven | **Only the official TypeScript Agent SDK** (`@anthropic-ai/claude-agent-sdk`); which sessions run elsewhere comes from the records Claude Code keeps in `<config>/sessions` (what `claude agents --json` lists) | Claude is driven only through official public interfaces: no internal protocols, no handling of credentials. Two local files are read directly: the running-session records (read rather than polling `claude agents --json`, which would start a claude process every few seconds) and transcripts for the elsewhere-turn check below. The SDK runs the official, unmodified Claude Code with the user's own login; this is what the official terms call "ordinary, individual usage of Claude Code and the Agent SDK" |
| Server language | TypeScript on Node.js 20+; the only runtime dependency is the Agent SDK | The SDK exists only for Python and TypeScript; TS lines up directly with the SDK's type definitions |
| Claude Code version | By default the `claude` bundled with the SDK and matching its version; `claudePath` can point to your own install | A matching version guarantees the protocol agrees; upgrading = upgrading the npm dependency |
| System prompt | `systemPrompt: { type: 'preset', preset: 'claude_code' }` | The SDK defaults to a minimal prompt, unlike the terminal; the preset makes behavior match `claude` / `claude -p`. `settingSources` stays at its default (load everything), so CLAUDE.md, hooks and plugins match the terminal |
| Where sessions come from | `listSessions()` lists every session on the machine (opened from the terminal, desktop app, IDE or SDK) | An official interface; no scanning of directories ourselves |
| Process lifecycle | session ≠ process: `query({ resume })` on demand when a message is sent, automatic `close()` on idle timeout | Hundreds of past sessions can't all keep a resident process |
| Live push | SSE (one `data: {json}` line per event) | One-way push is enough, actions go through REST; easy to debug with curl |
| Clients | Mac: Electron (`client-electron/`). iOS 17+: native SwiftUI, an XcodeGen project with no dependencies | Both talk to the server only through the HTTP API, and features degrade when the server lacks newer endpoints |

### Native session protocols

Clients send `X-Binary-Agents: 1` to opt in to the expanded `/info` and `/sessions` responses, the multi-agent global event stream and CLI discovery. Without it the server lists Claude sessions only. An omitted `agent` on creation means Claude. Claude UUIDs stay unchanged. Native session IDs are `codex-<thread.id>` or `agy-<sessionId>`. Terminal commands and clipboard actions use the original ID.

`AgentRegistry` discovers each enabled CLI independently over stdio, publishes an `agents` event when capabilities change, and refreshes the session catalog in the background. `PUT /agents/{agent}` with `{"enabled":false}` disables a provider on this server once its work finishes. `POST /agents/{agent}/refresh` repeats the handshake. No service credentials are sent to the client.

`AgentSession` runs a separate JSON-RPC process per active conversation. Codex App Server reads paginated turn history, with earlier pages prepended without changing visible sequence numbers. Antigravity ACP replays history through `session/load`. Replay builds a new snapshot generation with ordered IDs so repeated prompts remain distinct. Readers reconnect by generation and sequence number. Approval IDs are unique to Binary even when two processes reuse a protocol request ID.

Opening imported history grants no write access to that session. For these agents, `POST /sessions/{id}/takeover` records explicit handoff after the original client stops. It sends no signal to external processes. A fork copies history into a separate session with the same working directory. A server restart during a native turn requires handoff before queued messages can resume. Binary never resends the interrupted prompt. A message with `steer: true` uses `turn/steer` or an additional ACP `session/prompt`. The queue advances when the last active prompt resolves.

## 2. Claude Code interfaces

| Purpose | Interface |
|---|---|
| Start / resume a session | `query({ prompt: AsyncIterable<SDKUserMessage>, options })`, with `cwd`, `sessionId` or `resume`, `model`, `effort`, `permissionMode`, `systemPrompt`, `includePartialMessages`, `canUseTool`, `env` set in `options` |
| Control while running | `interrupt()`, `setModel()`, `setPermissionMode()`, `applyFlagSettings({ effortLevel })`, `initializationResult()` (model list), `close()` |
| Permissions and questions | `canUseTool` callback: tool approval, `AskUserQuestion` (`updatedInput.answers`), `ExitPlanMode`; "Always Allow" returns `suggestions` as `updatedPermissions` |
| List and history | `listSessions()`, `getSessionInfo()`, `getSessionMessages()` (rebuilds the conversation chain along parentUuid) |
| Fork a session | `forkSession()` (new id, same history) |
| Effort actually in effect | `PreToolUse` / `Stop` callbacks in `options.hooks`: `effort.level` in the hook input is the level this turn actually used (already downgraded for the model), used to show which level "Default" stands for |
| Subagents | `listSubagents()`, `getSubagentMessages()` |
| Rename and group | `renameSession()`, `tagSession()` (a group is a tag) |
| Sessions running elsewhere | `<config>/sessions/*.json`, the records `claude agents --json` lists (pid, cwd, busy/idle), kept while their process still runs (pid alive with the recorded start time) |
| Session tools for Claude | `createSdkMcpServer()` + `tool()` (in-process MCP), `options.mcpServers`, `options.allowedTools` |

The one exception is the **desktop app's session records**: Claude Code doesn't record parent/child relations between sessions, but the Claude desktop app does, in its own session records (`~/Library/Application Support/Claude/claude-code-sessions/<org>/<account>/local_*.json`). binaryd reads only five fields from these files (`sessionId`, `cliSessionId`, `spawnedFrom.sessionId`, `sshConfig.sshHost`, `permissionMode`), checking every 10 seconds and rereading only changed files, to fill in `parentId`, `sshHost` and the permission mode (desktop sessions are shown and started with the desktop app's mode; once changed in Binary, Binary's is used until the desktop app changes it again). (For sessions the desktop app runs on other machines over SSH, it mirrors the transcript locally, so they appear in the list too.) This isn't a public interface: if the format changes, parent/child relations are simply lost and nothing else is affected; it can be turned off with `desktopLinks: false` in the config.

**Session tools**: every claude process Binary starts carries an in-process MCP server `binary` that provides `get_session` and `set_session_title`, with the same names and parameters as the tools the Claude desktop app gives the sessions it hosts (`session_id` may be `"self"`), so project instructions asking Claude to maintain the session title work in Binary too. Both tools are always loaded (not deferred behind tool search) and are exempt from approval via `allowedTools`; renaming takes the same path as a rename from the client (`renameSession()`), so every client sees it live.

The child process environment is cleared of variables such as `CLAUDECODE` and `CLAUDE_CODE_*` injected by a host Claude session (so that when binaryd is started inside a Claude session, the child doesn't think it's a nested session), and `CLAUDE_AGENT_SDK_CLIENT_APP=binary/<version>` is set to identify the client, as the SDK docs describe.

## 3. Server

### 3.1 Modules

```
server/
  bin/binaryd          launcher script (node dist/src/main.js)
  src/main.ts          entry point; serve / token / sessions / service / version
  src/config.ts        config and token (~/.binary/server.json)
  src/store.ts         Binary's own small persistent state (per-session model, effort, permission mode, pending title and group, parent session; cached model list)
  src/claude.ts        environment cleanup, locating the SDK's bundled claude, running-session records
  src/desktop.ts       parent/child relations from the desktop app's session records (read-only)
  src/git.ts           branch info, creating worktrees, switching branches (calls git directly)
  src/holders.ts       which program holds an external claude process (desktop app, tmux, terminal, IDE)
  src/lister.ts        calls listSessions in a worker thread (it parses the head and tail of every transcript synchronously, which would block requests on the main thread)
  src/recent.ts        "recent directories": worktrees map to their main repo, temp directories and desktop scratch directories are skipped
  src/bgtasks.ts       background tasks of an external session, from its transcript
  src/idle.ts          waiting until a restart interrupts nothing (asks the running server)
  src/restart.ts       what a stop cut off (resume.json) and the note a resumed session gets
  src/tools.ts         get_session / set_session_title for Claude inside sessions
  src/i18n.ts          English and Chinese for human-readable text (activity, errors, markers)
  src/normalize.ts     SDK messages → Entry for client rendering
  src/log.ts           Subscriber, ordered Log deduplicated by uuid
  src/session.ts       a single session: query() lifecycle, canUseTool, streaming fragments, merging with history
  src/manager.ts       session registry, summaries, settings, handoff and queue dispatch
  src/agents.ts        per-server CLI discovery, capabilities and native session catalog
  src/agent-rpc.ts     stdio JSON-RPC transport and per-process request IDs
  src/agent-session.ts native history, streaming, permissions and turn lifecycle
  src/api.ts           REST + SSE + auth
  src/service.ts       launchd / systemd --user
  test/                node:test; fake-claude.mjs is a fake CLI speaking the same protocol
```

### 3.2 Content sources and merging

A session's conversation log (Log) has two sources, deduplicated by uuid:

1. **History**: `getSessionMessages()`, read in full the first time the session is viewed.
2. **Live**: the message stream of our own `query()`, with the lowest latency, plus streaming fragments, permission requests and status. User messages we send get a uuid assigned by the server, and Claude Code writes that same uuid to the transcript, so both sides refer to the same record.

After the process ends, and when viewing sessions running elsewhere, "reconciliation" keeps up with transcript changes:

- Every second, `getSessionInfo()` compares modification time and file size (a few ms); only on a change is `getSessionMessages()` reread, at intervals of at least 3 times the last read time (measured: 160–400ms per read for 94–142MB transcripts, a few ms for small files).
- If all currently displayed user / assistant messages are still in the newly read chain → only the new messages at the end of the chain are appended; otherwise (rewind, compaction rewrite) everything is replaced and a new snapshot is sent. An empty read never replaces.

### 3.3 States

```
            send / create(prompt)
   idle ───────────────────────▶ starting ──initialize ok──▶ running ◀──┐
    ▲  ▲                            │                         │  │      │ user responds
    │  │                       start failed                    │  │ canUseTool
    │  └──── result ───────────── error ◀──── process crashed ──┘  ▼      │
    │                                                          waiting ─┘
    └── idle timeout / stop: close() (live=false, state stays idle)
external: Claude Code's running-session records show it open in a terminal, IDE or the desktop app (not a Binary process)
```

`activity` comes from streaming fragments, tool calls, `task_summary`, `api_retry` and so on; for external sessions it is "Running in {program}" or "Open in {program}".

**Restarts.** binaryd's claude processes are its children and talk to it over pipes, so they end when it does (the conversation itself is in the transcript and resumes with `--resume`). To make a restart cost as little as possible, a stop (SIGTERM/SIGINT) works in steps: binaryd keeps serving, gives running turns up to 30 seconds to end (a turn waiting for approval isn't waited for; a second signal stops waiting), and queues every message that arrives meanwhile (202 with `queued`, as for sessions busy elsewhere). Then it records in `~/.binary/resume.json` (0600) each session that still had a turn running or waiting, non-housekeeping background tasks, or queued messages, and stops the processes. The next binaryd reads and deletes that file after it starts listening: a session whose turn was cut off or whose tasks were stopped first gets a `<binary-restart>` message telling Claude what happened (don't repeat steps that already took effect; which tasks to start again), shown in the conversation as a system line; then its queued messages are sent in order. The services allow for the wait: launchd `ExitTimeOut` 60, systemd `TimeoutStopSec=60` with `KillMode=mixed` (so the stop signal goes to binaryd alone, not to every process in the unit at once; launchd already signals only the job's process). Messages sent while no binaryd is listening still fail, and the client puts them back in the composer. To avoid even that, a planned restart (`binaryd service restart --when-idle`, which `deploy.sh` uses unless given `--now`) first waits, through the running server's own session list, until no session binaryd runs has a turn running or waiting, non-housekeeping background tasks or queued messages, two checks in a row; `deploy.sh` builds the new version beside the running one and switches directories only after that wait, so the server is down only for the restart itself.

### 3.4 Settings changes

For Codex and agy, settings apply to the next turn. Use `agents[].permissionModes` and the model’s `supportedEffortLevels` from `/info`. Session-specific `agentOptions` take precedence. Codex routes `auto-review` to `auto_review` and uses an unrestricted sandbox for `full-access`. ACP Turbo is a process flag. Binary changes the session process when switching between Turbo and review. Server policy `allowBypassPermissions: false` excludes Full access and Turbo.

The following table describes Claude Code.

| Setting | Process alive | No process |
|---|---|---|
| model | `setModel()`, immediate | Stored, used by the next `query({ model })` |
| effort | `applyFlagSettings({ effortLevel })`; `max` and "back to default" restart the query before the next turn | Stored, used by the next `query({ effort })` |
| permissionMode | `setPermissionMode()` | Stored, used by the next `query({ permissionMode })` |
| title | `renameSession()` (written to the transcript) | If the transcript doesn't exist yet, passed to the first start as `query({ title })` |
| tag (group) | `tagSession()` | Stored in Binary first, written automatically once the transcript appears |

### 3.5 API (`/api/v1`, `Authorization: Bearer <token>`)

| Method | Path | Description |
|---|---|---|
| GET | `/info` | Host and Claude defaults. With the agent header, `agents` includes status, version, models, effort levels, permission modes and fork support. |
| PUT | `/agents/{agent}` | `{"enabled":false}` disables the agent for all clients. Returns 409 while work is pending. |
| POST | `/agents/{agent}/refresh` | Repeat discovery and return the agent list. |
| GET | `/sessions` | Session summaries. Native sessions include `agent`, `agentSource` and `requiresHandoff`. A read-only session can be idle. |
| POST | `/sessions` | `{agent?, cwd, prompt?, images?, model?, effort?, permissionMode?, title?, tag?, parentId?, branch?, worktree?, env?}`. Agent IDs are `claude` (default), `codex` and `agy`. A worktree uses the agent’s branch prefix. |
| POST | `/sessions/{id}/takeover` | Confirm handoff for imported Codex or agy history. Claude takeover can interrupt the external process. |
| GET | `/sessions/{id}` | A single summary |
| PATCH | `/sessions/{id}` | `{model?, effort?, permissionMode?, title?, tag?}` |
| GET | `/sessions/{id}/entries?before=&limit=&beforeUuid=` | Page backwards; `beforeUuid` locates by entry uuid (entries in the client cache come from an older log, so their seq no longer matches) |
| POST | `/sessions/{id}/messages` | `{text, images?, steer?}`. Returns 409 if handoff is required or the folder is unavailable. A queued message returns 202 with `queued` set to its ID. Use `steer: true` only for a running Codex or agy turn. |
| DELETE | `/sessions/{id}/queue/{qid}` | Cancel a message that is still queued |
| GET | `/sessions/{id}/file?path=` | A file mentioned in a message (relative paths resolve against the session directory), with the matching Content-Type, up to 50MB; the client loads it in a web view through a custom URL scheme, and relative resources in HTML go through the same endpoint |
| GET | `/commands?session=` or `?cwd=` | Slash commands and skills for the message box (`name`, `description`, `argumentHint?`, `aliases?`, `builtin?`): a live session's list as its process reports it (replaced on `commands_changed`); otherwise a short-lived process started in the session's folder (or `cwd`, for a session not created yet) answers at initialize, cached per folder for a minute. Terminal-only commands (from init's `terminal_slash_commands`) and internal `__` ones are left out |
| GET | `/usage` | Cached Claude plan usage and reset times. `refresh=1` checks live Claude sessions. Adding `probe=1` permits a temporary non-persistent SDK query on explicit refresh if no live process returns a usable reading. Polling never starts Claude. |
| POST | `/sessions/{id}/fork` | `{title?, text?, images?}` creates a child session with copied history in the same folder. Check `canFork` before calling. |
| GET | `/sessions/{id}/images/{key}` | Original image from a user message (the `image` field of an image block); the server caches at most 48MB per session and returns 404 once evicted |
| POST | `/sessions/{id}/interrupt` | Interrupt the current turn |
| POST | `/sessions/{id}/stop` | Stop the process (the session itself is kept) |
| POST | `/sessions/{id}/permissions/{reqId}` | `{behavior, message?, updatedInput?, remember?}` |
| GET | `/sessions/{id}/subagents` | Subagent list `{id, title, prompt, entries, startedAt, updatedAt}`; `prompt` is the full prompt the subagent received (up to 4000 characters), used to match it exactly to the Task / Agent call in the parent session |
| GET | `/sessions/{id}/subagents/{agentId}/entries` | A subagent's conversation |
| GET | `/fs/dirs?path=&hidden=1` | Remote directory browsing |
| GET | `/fs/recent` | Working directories used by recent sessions, archived ones left out |
| GET | `/fs/git?path=` | Branches of the repository containing the folder (most recently committed first), current branch, whether there are uncommitted changes, existing worktrees |
| POST | `/fs/mkdir` | `{path}` creates a directory |
| GET | `/events` | SSE snapshots and updates for sessions, layout, models and usage. The agent header enables `agents` events and native sessions. |
| GET / PUT | `/layout` | Pinned and archived sessions, the group order and the projects, shared by every client of this server. PUT sets any of `pinned`, `archived`, `groupOrder`, `projects` (objects with a string `id`, kept as sent), each stamped in `at` with when the client changed it (ms, its clock; now when left out); a field older than the stored one is ignored, so a client that was offline can't undo a newer change. Changes go out as a `layout` event |
| GET | `/sessions/{id}/events?since=&gen=&tail=&after=&compress=` | SSE: `snapshot`, `delta`, `entries`, `partial`, `session`, `permission`, `permissions`, `permission_resolved`, `notice`. `since`/`gen` resume the same log; otherwise, if `after` (uuids of the newest few entries in the client cache, newest first) matches, only what follows is sent (`delta`: `{gen, anchor, anchorSeq, entries, session, partial, permissions}`); if it doesn't match, or there are more new entries than `tail`, a `snapshot` of the latest `tail` entries is sent (default 300). With `compress=gzip` and an `Accept-Encoding: gzip` request header, the whole event stream is gzipped and flushed after every write |

`parentId`: given by the client when a session is created "from another session" in Binary; for sessions the Claude desktop app spawned (such as review sessions started by start_session), read from the desktop app's records. Returned only when the parent session is also in the list.

`appliedEffort`: the effort Claude Code actually used on the latest turn (from the hook, saved in Binary's records so it can still be shown after the process exits); when the session is set to "Default", the client uses it to show which level is current. After the effort is changed, it isn't returned until the next turn ends. `lastModel` does the same for the model.

`external`: given as `{busy, background?, holder}` when the session is held by a claude process other than binaryd. `holder` is the program holding it, determined by walking the process's parent chain (`ps`): `desktop` (the Claude desktop app, either locally or a remote process it started over SSH), `tmux`, `terminal`, `ide`, `other`. Claude Code's record reports busy as long as anything is still running in the process (including background shells left over from a turn that ended long ago, such as a dev server), so the server also checks the transcript: if the last conversation entry is a reply with no pending tool calls and nothing has been written for 30 seconds, the turn counts as finished, `busy: false, background: true`. What still runs is then read from the transcript too, since the process doesn't report it: background shells, monitors and async agents whose tool call started them after the process did, minus those a `<task-notification>` with a status (or a monitor-expired event, or `TaskStop`) has ended, and monitors past their timeout. They go out as `tasks` (without a stop button in the client: only the holding program can stop them), and the activity line names the latest one. The SDK's `getSessionMessages` drops the timestamps and tool results this needs, so this one check reads the JSONL directly. Only when a turn is really running (`busy: true`) are incoming messages queued (`queued` lists the queued messages); otherwise they're sent directly. The desktop app and tmux keep the process open indefinitely, so only `busy` counts as activity (and only it affects `updatedAt`).

**Taking turns between programs**: an open claude process only remembers the version of the conversation it read itself; it can't see turns added elsewhere later, and continuing there forks from the old position (verified). Before each send, Binary checks: if its own process is idle, the transcript has changed since that process last wrote to it, and the last conversation entry wasn't written by it, it restarts the process first (resuming from the transcript) and then sends, so Binary's side never forks. The other program's side can't do this: before continuing in the desktop app or tmux, close and reopen the session there (or quit claude and `--resume`).

`sshHost`: a session the Claude desktop app runs on that host over SSH; only its mirrored transcript exists locally, so it's view-only. `cwdExists`: whether the working directory exists locally (cached per directory for 30 seconds; omitted when cwd is unknown). If either applies, sending a message returns 409, and the client should show the session as read-only.

**System entries in the conversation** (`kind: "system"`, distinguished by `subtype`): `compact_boundary`, `compact_summary`, `interrupted`, `local_command`, `api_error`; for `task_notification` (completion notice of a background task or agent) and `app_event` (notifications the Claude desktop app sends as user messages: `side-sessions-event`, `cross-session-message`, `ci-monitor-event`, `scheduled-task`, with the tag name in the `event` field), the first line of `text` is a summary, followed after a blank line by a Markdown body. Context meant for the model, such as `<system-reminder>` and `<artifact-view-context>`, is stripped from user messages and tool results; when an `app_event` shares a message with text the user wrote, only the user's text is shown.

**Transfer size**: JSON responses over 1KB are compressed when the request has `Accept-Encoding: gzip` (transcripts shrink to about 1/3–1/5). Remote servers often have very low bandwidth (measured about 46KB/s over Tailscale); opening a session used to transfer 300 entries, about 300KB, in 5–7 seconds; now it's 60 entries + gzip, about 15KB, and resuming from the client cache transfers only what's new (about 1KB).

**Language**: activity descriptions, error messages and system markers in the conversation (interrupted, conversation compacted, etc.) follow the `Accept-Language` request header (`zh` / `en`), and SSE events are serialized separately in each subscriber's language; when the header is absent or unrecognized, Chinese is used. Text Claude itself produces (replies, `task_summary`, `post_turn_summary`) is returned as is.

### 3.6 Security

- By default the server only listens on `127.0.0.1:7350`; a token is required even locally. The token is randomly generated on first run and stored in `~/.binary/server.json` (0600).
- Remote access, pick one of three: Tailscale (recommended; `tailscale serve` gives the local port an HTTPS address reachable only inside the tailnet), an SSH tunnel, or HTTPS directly with `--tls-cert/--tls-key`. The token is equivalent to shell access on that machine.
- Binary never reads, stores or forwards Claude's credentials; Claude Code uses its own login.
- `bypassPermissions` can be disabled in the config (`allowBypassPermissions: false`).

## 4. Client

The Mac client is `client-electron/`; its README describes how it is built. This section describes the iOS app.

```
client/
  Sources/Binary/   code the iOS app compiles from here
    App/            DebugHooks (development environment variables the shared code reads)
    Models/         Codable types for the wire protocol, JSONValue, title statuses, GitHub references
    Network/        APIClient (REST), SSE (auto-reconnect, resumes by since/gen; `SSEParser` ends lines at line feeds only, since JSON carries U+2028 and the like unescaped), GitHub issue lookups
    Stores/         ServerStore (server list), ServerConnection, SessionController, organizer, projects, sidebar model, local cache, drafts
    Views/          conversation, tool cards, Markdown, composer, permission and question cards, new session, info panel, file preview, theme
  iOS/              the app: project.yml (XcodeGen) and its own Sources/ (below)
  Resources/        agent icons, the Chinese translations and the Mac icon (shared with client-electron/)
  Package.swift     BinaryShared: the part of Sources/Binary that also builds on a Mac, for `swift test`
  Tests/            tests of BinaryShared
```

- The grouped layout merges pins and named groups across servers. Remaining sessions appear under collapsible server headers, optionally organized by project. Pinned, archived and the group order live on the servers (`/layout`): a client takes a server's copy when it is newer and sends its own when that is; what it kept before it ever synced is merged into the server's rather than dropped. The group order spans servers, so the newest copy is written to all of them.
- When the same session appears on several servers (the desktop app's SSH mirrors), only the copy on the server where it actually runs is shown.
- **SidebarBuilder** applies mirror visibility, search, agent and status filters. Each filter count includes the other selections. A status selection flattens matching sessions within each server, including archived sessions. Clearing it preserves the saved layout.
- **Activity View** persists locally in sidebar.json. The client merges flat rows from all servers and sorts by descending update time, then session ID and server UUID. ActivityPeriod uses local day boundaries and skips empty ranges. Ordinary browsing excludes archived rows. Search and status filters can bring them back.
- **SessionActivity** checks pending requests and handoff state before the displayed turn state. Active subagents and workflows count as running. An idle session with a background shell or monitor shows as background work; a live idle process without background work, as open; an idle session with no process or work, as idle. Whether another program has it open shows in the info sheet. Messages to a session held elsewhere but idle are sent directly (a hint above the message box says to close and reopen it there before continuing over there); while the other side is running a turn, messages are queued until that turn ends; fork is in the send menu.
- Follow-ups come from the title alone (`TitleStatus`): a leading `[…]` or `【…】` of up to 80 characters is a status, done when its first word is in a fixed set: `done`, `stopped` (what CLAUDE.md and innie write), plus `已完成` / `已停止` for older titles (`[done?]`, `[not done]` and `[merged]` stay open). An open status keeps a session in Recent past the 3-day window and keeps it in Show → Follow-up, which builds like Recent minus done-titled sessions. What Recent still leaves out is counted at the end of each server ("N older hidden · Show more", per server, not saved). No server change: titles already reach every client.
- New sessions are project-centric (starred, recent directories, branch, worktree, environment variables; kept on the server they belong to through `/layout` like pins, with the newest list winning and a client's first sync merging its own in, and copied to `projects.json`); the message box takes images and documents from the Photos picker, Files and the clipboard.
- The conversation view merges each `tool_use` with its `tool_result` into an expandable tool card; text and thinking being generated show live. `TranscriptFold` turns runs of two or more succeeded shell commands (`Bash`, `run_command`; a chat rename joins without counting) into one line that opens to its rows; a run is open if any of its rows was opened as part of one, so it stays open as it grows. It is a SwiftUI scroll view that renders the latest rows (`TranscriptWindow`) and adds earlier ones as the reader nears the top; Markdown text runs are a `UITextView`, selectable across paragraphs. Rows keep their views by id from a named first row on (counted from the end, every new row rebuilt all of them). Streaming text is drawn by its own view below the rows, and a text view takes an update as an edit of what changed (`NSTextStorage.update(to:)`), so a growing answer isn't laid out again from its start; its renderings stay out of `MarkdownCache`, which is bounded by the size of the texts it keeps.
- Permission requests appear as cards pinned above the message box; `AskUserQuestion` renders as options, `ExitPlanMode` renders the plan.

### 4.1 iOS app

```
client/iOS/
  project.yml   XcodeGen spec (the .xcodeproj is generated by scripts/build-ios.sh, not checked in)
  Sources/      App (scene, lifecycle, notifications, debug hooks), SessionList, Session,
                Projects (project picker, folder browser, project editor), Settings
```

- The app compiles `client/Sources/Binary` (App, Models, Network, Stores, Views) and its own `Sources/`. The few UIKit types the shared code touches go through `Views/Platform.swift` (`PlatformImage`, `PlatformColor`, `PlatformFont`, `copy`, `openExternal`, dynamic colors, font families). That file also has an AppKit side, the only one left in the shared code, so that the models, stores and helpers listed in `client/Package.swift` build on a Mac and `swift test` covers them; the views build only for iOS.
- Navigation is a stack (list → session → subagent) worked out from the shared `Navigation` selection, so Task cards, the info sheet and notifications open screens the same way; swipe actions and long-press menus act on sessions; the Photos picker and a paste item bring in images.
- The session list gives every session two lines of fixed height, so rows don't move as sessions start and stop: the title, then the server, the project (a worktree shows its repository) and what it is doing, with the time and counts. State is a stripe on the screen's edge instead of a dot; nested sessions and subagents take one line. Pulses run as Core Animation layer animations.
- `SessionListModel` works the list out as flat rows (`ListRow`), one view each inside a stack, which is what lets the `List` build only the rows on screen: a row that is a `switch` or a group of views counts as any number of them, and the list then builds every row on every change (half a second per session event with 1,500 sessions). It recomputes at most five times a second from observed changes, at once for the user's own (search text, filters, folding), and not at all while a session covers the list.
- `ProjectPicker`, `ProjectEditor` and `DirectoryBrowser` live in `iOS/Sources/Projects`; the new-session view in `Sources/Binary/Views` uses them.
- iOS cuts network connections soon after an app leaves the screen. The app keeps them for the short background time iOS grants (notifications for approvals, finished turns and errors still fire then), and on returning to the foreground reopens the server and session streams, which resume from `since`/`gen` or the local cache.
- The transcript stays pinned to its end while the keyboard or an approval card resizes it; on iOS 18 and later only the reader's own scrolling (the scroll phase) leaves the end.
- A tap outside the text being edited puts the keyboard away (`Views/KeyboardDismiss.swift`): a tap recognizer on each app window that never takes the tap, active only while the on-screen keyboard is up. The message box, its controls and the slash command list mark themselves with `.keepsKeyboard(while:)`, so sending or picking a command leaves the keyboard up. Dragging the transcript down also dismisses it.

## 5. Known limitations

- Sessions held by another program: you can't see their output as it streams, answer their permission requests, or interrupt a turn they're running (Claude Code offers no interface for external programs). Binary can keep talking at any time (restarting its own process before sending when needed), but before going back to that program to continue, close and reopen the session there, or it forks from the old position it remembers.
- The history API doesn't provide per-turn effort or cost; the sidebar's last model and preview are available only after the session has been viewed or run by Binary.
- Reconciling large transcripts rereads them in full, throttled by read time, so they update less promptly than incremental reads would.
- Claude Code doesn't record parent/child relations between sessions; `parentId` comes from Binary's own records and the Claude desktop app's session records, and sessions started manually in a terminal have no parent/child relations.
- For a development-signed iOS build with APNs enabled, GET /info advertises pushTopic on configured servers. PUT and DELETE /push register and remove a device token and client-side server UUID. The runtime owning a live session sends approval, completion and error alerts directly to APNs. Other connections rely on local notifications until iOS suspends the app.
