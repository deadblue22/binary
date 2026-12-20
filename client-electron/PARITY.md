# Parity checklist for the Electron port

What the macOS client (`client/Sources/Binary`) does that a user can see or rely
on, read from its code on 2026-12-21. The Electron port in this folder is done
when every item here is either implemented or listed with a decision not to.
Section 0 lists places where the Swift code is dead or looks wrong; port the
intent, not the bug.

## Checklist

Conventions:
- Swift paths are relative to `client/Sources/Binary/`.
- Server paths start with `server/`.
- Every API path has the prefix `/api/v1`.
- Every request sends these headers: `Authorization: Bearer <token>`, `X-Binary-Agents: 1`, `Accept-Language` (`zh-CN,zh;q=0.9,en;q=0.5` in Chinese, otherwise `en`), and `Content-Type: application/json` when there is a body (`Network/APIClient.swift:38-50`).
- **[mac]** marks a macOS-specific behavior that needs a decision in Electron.

---

## 0. Decide these first (the docs and the code disagree, or the code looks buggy)

1. **Dead sidebar code.** `SidebarBuilder.merge` (`Stores/SidebarModel.swift:493`) always merges, so these never appear:
   - the per-server "Pinned", groups and "Ungrouped" labels;
   - their drop handlers (`Views/SidebarView.swift:443-477, 858, 924-951`; `SectionLabel` at `SidebarRows.swift:124`).

   README:213 says you can "drag it to Ungrouped to remove it". The working way is the context menu's **Remove from Group**.
2. **Cross-server batch drag looks buggy.** The payload tags every id with the dragged row's server (`SidebarView.swift:610`). The port should carry `{server, session}` for each item.
3. **README is stale on several points.**
   - It describes a "waveform" menu. The code shows `line.3.horizontal.decrease`.
   - Activity View is a clock toggle in the filter bar (`Agents.swift:118`), not under Show and Sort.
   - ⌘F only finds in the conversation; ⌘K is session search.
   - It mentions a "Load earlier messages" button. The code loads older pages automatically near the top.
   - It describes a two-step server-then-project picker. The picker covers one server; the server is a separate menu in the control bar.
   - It says ⌘↩ creates a session in the new-session screen. The code only sends on ↩.
   - DESIGN:209 says a status filter flattens the list. The code keeps the grouped layout (`SidebarModel.swift:357`).
4. **NativeTranscript (`BINARY_TRANSCRIPT=native`) is experimental.** Port from `TableTranscript` plus the SwiftUI row views.
5. **The Dock badge can go stale.** It only updates on per-session state or pending changes, not on a full `sessions` list, on `removed`, or at launch (`App/BinaryApp.swift:184-187`).
6. **Smaller inconsistencies:**
   - Links inside Markdown quotes and tables skip the file-link router.
   - An archived child still nests under a parent that isn't archived.
   - Several ⌘↩ buttons are live at once when permission cards stack.
   - In the directory browser, the selection may be lost after New Folder because of a race.

---

## WP-A. App shell, windows, lifecycle, notifications

| # | Behavior | Where | API / persistence | Rules / [mac] |
|---|---|---|---|---|
| A1 | App stores (servers, navigation, appearance, organizer, projects) are created once per app, not per window. Streams keep running with no window open. | `App/BinaryApp.swift:16-20` | – | – |
| A2 | Main window `WindowGroup("Binary", id:"main")` showing `ContentView` | `BinaryApp.swift:26-41` | – | Minimum size is 1040×560 with the inspector and 760×560 without (`InspectorLayout`, `Views/SessionInspector.swift:440`). There is no default size; frame restoration is the system default. There is no New Window item. |
| A3 | On appear: `appearance.apply()`, `Notifier.attach`, `organizer.sync`, `projects.sync`, `DebugHooks.run` | `BinaryApp.swift:34-40` | – | – |
| A4 | Settings scene (⌘,) | `BinaryApp.swift:43-49` | – | [mac] Choose a separate window or a modal. |
| A5 | Launch sets the `.regular` activation policy and activates the app | `AppDelegate` `BinaryApp.swift:116-134` | – | When `BINARY_SNAPSHOT` is set, it uses the `.accessory` policy (debug only). |
| A6 | Quit flushes `LocalCache.flushAll()` and `ComposerDrafts.save()` | same | cache, `drafts.json` | Writes that are waiting on a debounce must not be lost. |
| A7 | Closing the last window keeps the app running; clicking the Dock icon reopens a window | system default | – | [mac] Handle `window-all-closed` and `activate`. Add a single-instance lock; macOS gets one from LaunchServices and the code has none. |
| A8 | No URL schemes, deep links, `onOpenURL` or Services | `client/Resources/Info.plist` | – | Nothing to port. Bundle id `dev.binary.client`, macOS 14 or later. ATS allows arbitrary loads, so plain-HTTP servers must work. |
| A9 | Notifications: posted only from a `.app` bundle, only when the app is inactive, and only for a session already known (`old != nil`). First match wins: (1) pending went up gives "Needs approval", body `activity ?? title`; (2) was busy, now idle and still live gives "Finished", body `lastSummary ?? preview ?? title`; (3) newly in error gives "Error", body `error ?? title`. | `Notifier` `BinaryApp.swift:136-202` | Triggered by `ServerConnection.upsert` when `state` or `pending` changes (`Stores/ServerConnection.swift:224-232`) | Title is `"<kind> · <session title>"`; subtitle is `"<server> · <project>"`; default sound. The identifier is `"<sessionId>-<kind>"`, so a repeat replaces the earlier one. `userInfo` is `{server, session}`. Clicking activates the app and sets `nav.selection` directly. In the foreground it shows banner and sound. [mac] |
| A10 | Dock badge is the sum of `pending` over all connections, or empty when zero | `BinaryApp.swift:184-187` | – | [mac] Use `app.dock.setBadge` and pick equivalents for Windows and Linux. See §0.5. |
| A11 | Environment variables: `BINARY_CLIENT_DIR` (client data directory), `BINARY_HOME` (where the local binaryd's `server.json` lives), `BINARY_BENCH_SCENARIO` (runs a benchmark app instead) | `Views/Theme.swift:245-264`, `Stores/ServerStore.swift:117`, `BinaryApp.swift:5-12` | – | – |
| A12 | Debug hooks exist but are not user features. They are driven by about 35 `BINARY_*` variables for select, snapshot, clicks, keys, attach, send text, effort panel, project picker, scroll bench and so on, plus `Bench/*`. | `App/DebugHooks.swift`, `Bench/` | – | Listed only so they are known. |

## WP-B. Servers, connections, API client, streams

| # | Behavior | Where | API / persistence | Rules |
|---|---|---|---|---|
| B1 | Server config `{id: UUID, name, url, token}` | `Stores/ServerStore.swift:4-9` | `servers.json` (array, pretty, sorted keys, atomic, mode 0600) | **The token is stored in plaintext.** [mac/Electron] Decide between a 0600 file and `safeStorage`. |
| B2 | First launch with no servers: import `$BINARY_HOME/server.json` or `~/.binary/server.json` as "This Mac" | `localServerConfig` `ServerStore.swift:114-131` | reads `{listen?, token, tlsCert?}` | `listen` defaults to `127.0.0.1:7350`. `0.0.0.0:p` and `:p` become `127.0.0.1:p`. The scheme is https if `tlsCert` is non-empty. Self-signed certificates are not trusted by any custom code (ambiguous). The same function backs Welcome "Detect Local Server" and Settings "Import This Mac's binaryd Config". |
| B3 | Add, update, remove, reorder servers; the list order is the display order | `ServerStore.swift:65-89` | `servers.json` | Update stops the old connection and reconnects. |
| B4 | URL building and errors | `APIClient.swift:16-60` | – | `baseURL + "api/v1" + path`, so a base path prefix is kept. Query keys are sorted. REST timeout 30 s. A non-2xx response becomes `APIError(body.error ?? status text, status)`. A URL with no scheme sets status `offline("Invalid URL")`. |
| B5 | SSE parser | `APIClient.swift:104-128` | – | Requires HTTP 200; 401 shows "Invalid token". Only `data: ` lines are read; **the event type is the JSON `type` field**. Single-line JSON only. A server close ends with "Connection closed". The idle timeout is 45 s (the server pings every 15 s). Gzip comes from `compress=gzip` plus `Accept-Encoding`. [Electron] `EventSource` can't send headers; the server also accepts `?token=`. Chromium `fetch` decodes gzip, Node `http` does not. |
| B6 | Connection loop: `GET /info`, then a 300 s usage poll, then `GET /events` | `ServerConnection.start` `:120-154` | – | Status is `connecting`, `online` or `offline(msg)`. Backoff is 1, 2, 4, 8, then 15 s maximum. Retries don't show `.connecting`. The backoff resets after `/info` succeeds. |
| B7 | `reconnect()` | `:175-179` | – | Used by the server header's Reconnect and by a UI language change (`ContentView.reconnectForLanguage` `:96-104`, which also restarts the open session controller). |
| B8 | Global events. On connect the server sends `sessions`, then `agents`, `layout`, `models`. Live events: `session`, `removed`, `sessions` (full list when there are more than 50 changes or the agent list refreshed), `agents`, `models`, `usage`, `agentUsage`, `layout`. | `ServerConnection.handle` `:189-221`; `server/src/manager.ts:1404-1419, 1565-1577` | – | The server flushes changes every 200 ms. There is no resume: every reconnect sends the full list again. Unknown types are ignored. `upsert` skips a summary that hasn't changed. |
| B9 | Sidebar list cached at init, so the last list shows while connecting | `:102-111` | `cache/<server>/sessions.json` | – |
| B10 | `displayName` is the config name, else `info.name`, else the URL. `isLocal` means the host is 127.0.0.1, localhost or ::1. | `:116-118, 272-275` | – | `isLocal` controls the Finder and default-app actions. |
| B11 | Mark seen. `MarksSeen` waits 1.5 s after the row or session becomes visible while the app is active and the session is unseen. | `Views/Components.swift:710-718`, `ServerConnection.markSeen` `:248-255` | `POST /sessions/{id}/seen` returns a Summary | Only `seenAt` is applied from the response. The timer restarts when `updatedAt` or `seenAt` changes. |
| B12 | View-only check. `isViewOnly` is true for `sshHost`, `cwdExists == false`, or a folder known missing. `checkFolder` probes once. | `:351-370` | `GET /fs/dirs?path=cwd` | The folder is marked missing only on a 400 or 404 whose message contains ENOENT, "not exist" or "no such file". |
| B13 | Images: memory cache (cost in bytes), then disk, then network. A 404 is remembered for the life of the process. | `:382-402` | `GET /sessions/{id}/images/{key}` (immutable) | – |
| B14 | Effort fallback when the server gives none: `[low, medium, high, xhigh, max]` | `:475-477` | – | – |
| B15 | Multiple servers: one `ServerConnection` each. Sessions are addressed by `SessionRef{server, session, agent?}`. | `ServerStore.swift:12-19` | – | Merging happens only in the sidebar (WP-D). |
| B16 | Status codes the client branches on | various | – | 401: invalid token. 404 or 405: feature missing on an older server (subagents, fork, takeover, search returns `[]`). 409 on send: folder missing for Claude. 404 on the session stream: "Session not found". |

## WP-C. Local cache, session stream state machine, offline

| # | Behavior | Where | API / persistence | Rules |
|---|---|---|---|---|
| C1 | Cache root `<clientDir>/cache/<serverUUID>/` | `Stores/LocalCache.swift` | Directories 0700, files 0600 | File names: anything other than `[A-Za-z0-9_-]` becomes `_`. |
| C2 | Transcript cache | `:5-32, 89-96` | `transcripts/<session>.json` holding `CachedTranscript{gen, lastSeq, hasMore, entries[Entry], seqsMatchGen?, referenceHistory?{before?, references[]}}` | Memory keeps 30 transcripts per server (LRU) with 600 entries each; disk keeps 200 entries. Trimming sets `hasMore = true` and folds the GitHub refs of dropped rows into `referenceHistory`. Disk writes are debounced 2 s; `stop()` flushes. Reads touch the mtime, which drives LRU. The cache is saved only once a server `gen` is known. |
| C3 | Session list cache | `:112-121` | `sessions.json` holding `[SessionSummary]` with fractional ISO dates | Debounced 5 s per server. |
| C4 | Image cache | `:133-141` | `images/<session>-<key>` raw bytes | Never stale. |
| C5 | Size cap and trim | `:219-233` | – | 200 MB total, trimmed to 90% by oldest mtime. Trim runs at most once a minute, first 10 s after launch. Settings shows the size and has Clear Cache (`:146-158`). |
| C6 | Open order: in-memory copy in the first frame, else the disk copy. `refreshing = true` until the server answers. | `Stores/SessionController.swift:99-176` | – | UI: the `SavedCopyHint` capsule shows "Updating…" with a spinner, or "Offline · saved copy". |
| C7 | Session stream `GET /sessions/{id}/events?tail=60&compress=gzip`, plus `gen&since=lastSeq`, or `after=<up to 5 newest user/assistant uuids>` | `SessionController.start` | – | The server answers with `session`+`entries`+`partial`+`permissions` when `gen` matches, else a `delta` if the anchor is found within `tail`, else a `snapshot` (`server/src/session.ts:503-554`). Backoff is 1, 2, 4, 8, then 10 s maximum, reset on every event. 404 shows "Session not found" and stops. If a Codex or Antigravity session fails before its first load: "Could not load history. Check the agent on this server." `connected = false` drives the toolbar `wifi.exclamationmark` icon. |
| C8 | Event handling: `snapshot` replaces everything. `delta` keeps entries up to the anchor and appends; if the anchor is unknown it replaces and sets `hasMore`. `entries` is dropped when `gen` differs and appends only `seq > lastSeq`. `partial`; `session` (also upserts to the sidebar); `permission` (deduped by id); `permissions` (replaces); `permission_resolved`; `notice{level, text}`. | `handle` `:197-288` | – | Snapshots are decoded off the main thread. `olderBySeq` / `seqsMatchGen` decide whether cached seqs can be used for paging. Ambiguous: an `entries` event with a mismatched `gen` is dropped silently. |
| C9 | Older pages `GET /sessions/{id}/entries?before=<seq>&limit=300`, or `beforeUuid=` when the oldest rows came from a cache of another generation | `loadOlder` `:346-366` | returns `{entries, hasMore, gen}` | A page with a different `gen` is ignored. An empty page sets `hasMore = false`. |
| C10 | Optimistic outgoing rows | `settleOutgoing` `:308-320` | – | An outgoing row is dropped when a new user row (not in its `before` set) has the same trimmed text; otherwise the oldest row already marked sent is dropped. |
| C11 | `TranscriptBuilder.items`: user entry becomes one row (text blocks joined with `\n\n`, plus images). Each assistant block is its own row with id `uuid-i`. A `tool_result` attaches to its `tool_use` by id. An orphan result in a user entry becomes a "Tool result" row; in an assistant entry it is dropped. System and result entries are one row each. | `:580-637` | – | Jump-to-message matches `id == uuid || id.hasPrefix(uuid + "-")`. |

## WP-D. Session list (sidebar)

**Layout**
- Plain columns, not a split view and not vibrancy (`Views/ContentView.swift:13-34`).
- Sidebar width defaults to 320 and ranges 240–520 (`@AppStorage sidebarWidth`). `showSidebar` toggles with ⌘B (animated, ease-out 0.15 s).
- Detail column minimum 420.
- `ColumnDivider` (`Views/ColumnDivider.swift`): a 1 pt line with a 9 pt grip, resize cursor, no double-click reset. [mac] cursor.
- Detail precedence: draft, subagent, session, Welcome (no servers), EmptyDetail.
- Sidebar stack from top: top bar, `AgentFilterBar`, list, `UsageFooter`, `NoticeBar` (auto-dismisses after 6 s).
- The list is an eager stack. The comment warns that a lazy stack re-lays out under the pointer; if virtualizing, keep row identity stable.
- [mac] Scrollbars are forced to slim overlay style.

**Build rules** (`Stores/SidebarModel.swift`, `SidebarBuilder`)
- **Facet counts:** the agent counts respect the status selection, and the status counts respect the agent selection.
- **Flat mode** (Activity View or a non-empty query): sorted, archived sessions included, no Recent window.
- **Archived filter:** a flat list of archived sessions.
- **Grouped mode** (Recent, Follow-up, All):
  - Archived sessions are hidden unless `pending > 0`.
  - Follow-up drops sessions whose title is done, unless `keepUnseenInFollowUp` is on and the session is unseen.
  - `isRecent` is true for pinned, live, not idle, `pending > 0`, updated within 3 days, or an open `[status]` title. The rest count as "older".
- **Nesting:**
  - A child's parent is `parentId`, or a parent link recovered from a hidden mirror.
  - A child is independent (not nested) if it is pinned, in a different group, or in a different project folder under project grouping.
  - Ancestor walks stop on cycles. Depth is capped at 4 levels.
  - Children are not filtered by the Recent window or by archive state.
- **Project folder:** `mainDir ?? cwd`.
  - Paths under `/.claude/worktrees/` or `/.binary/worktrees/` are cut back to the repository root.
  - Scratch folders become "Scratch": `/tmp`, `/private/tmp`, `/var/folders`, `/private/var/folders`, and `…/Claude/scratch-workspaces/`.
  - An empty folder shows "No Folder".
  - Name clashes show `parent/name` (`:33-79, 470-491`).
- **Merge across servers** (`:493-511`):
  - Pinned rows merge.
  - Groups merge **by name**. Order is the saved `groupOrder`, then other groups in use, sorted with `localizedStandardCompare`.
  - A server section holds only rows that are neither grouped nor pinned.
- **Sorts** (`:522-545`):
  - updated: rows updated within 45 s float to the top, ordered by when they *became* recent (`justNowSince` memo) so busy rows don't swap; ties break on id.
  - created: then the updated rule.
  - title: `localizedStandardCompare`.
  - project: by `cwd`.
- **Mirrors** (`MirrorIndex` `:231-288`), only when more than one server is online:
  - A view-only copy listed on another online server is hidden and redirected to the live copy, or to the non-mirror copy for desktop SSH mirrors.
  - The "N copies hidden · Show" row and the `showMirrors` toggle reveal them.
  - Selecting a hidden copy redirects.
- **`visibleOrder`** (`:614-647`) drives arrow keys and ⇧-click ranges.

**Structure**
- Pinned header (fold persisted).
- Merged group headers: folder icon, count, hover "+" to start a session in the group, chevron. An empty group shows the placeholder "Drag sessions here, or use Move to Group in the context menu".
- Per-server header:
  - 7 pt status dot (online green, connecting yellow, offline red) and the offline message.
  - When folded: the count, minus hidden mirrors, and the running count with a pulsing dot.
  - An "N pending" chip that toggles the `[waiting]` status filter and clears the query and agent filter.
  - An ellipsis menu shown on hover.
  - Tooltip: URL, `hostname · os/arch · claude ver · binaryd ver`.
  - ⌥-click folds every other server.
- Project sections and an "Other Projects" fold (closed by default).
- Ungrouped rows.
- `OlderSessionsLine` ("N older hidden · Show more"), per server, not saved.
- `HiddenMirrorsLine`.
- Server tags on rows only in merged areas, and only when more than one server is visible.

**Session row** (`Views/SidebarRows.swift:348-518`)
- Contents, left to right:
  - indent;
  - disclosure chevron;
  - `AgentIcon` (18 pt), tinted by state when `statusOnAgentIcon` is on;
  - `StatusChip` for a `[status]` / `【status】` title prefix (TitleStatus, 1–80 chars, cut to 17 + "…" when longer than 18);
  - the title subject;
  - pin, archive and view-only (`network` / `eye`) icons;
  - server tag;
  - status slot, first match: pending `CountBadge` (with children's pending added when collapsed); unseen-done dot; handoff icon (`pause.circle` or `clock.arrow.circlepath`); `StatusDot`;
  - `Format.relative(short:)` in monospaced digits.
- Weights: semibold when unseen and done; medium when selected.
- Heights: minimum 30 (nested 26).
- Backgrounds: selection, batch (selection at 0.6), hover.
- A multi-line tooltip.
- Tree connectors (`TreeMetrics`): titleX 46, step 24, "╰" / "├" in `borderStrong`.

**Other rows**
- `SubagentRow`: `person.2` icon, running dot, context menu "Copy Subagent ID".
- `SnippetRow` (content hits): at most 2 per session, query words in bold, clicking jumps to the message.

**SessionActivity** (`:115-162`), first match wins: `pending > 0` waiting; handoff from Binary interrupted; other handoff history; running or external running; starting; waiting; error; idle with background work background; idle and live liveIdle; idle.

**Search**
- The field placeholder is hidden while an IME composes. Esc clears and blurs. An × clears. ⌘K focuses the field.
- Local match: substring on title, cwd, provider, preview and group; prefix on id or nativeID.
- Content search (`Stores/ContentSearch.swift`):
  - Needs at least 2 characters, or any one non-ASCII character.
  - 250 ms debounce, then `GET /search?q=&limit=200` to every online server in parallel. A 404 or any error gives `[]`.
  - Stale results are dropped.
  - Effectively Claude only.

**Show menu** (`SidebarView.swift:190-228`)
- Show: Recent / Follow-up / All / Archived.
- Show Copies from Other Servers.
- Servers in Sidebar: one toggle per server; the last visible server can't be hidden.
- Hide External History.
- Show Status Tags.
- Show Agent Icons.
- Show Status on Agent Icons.
- Keep Unseen Done Sessions in Follow-up.
- Ungrouped Sessions by Project.
- Sort: Recent Activity / Created / Title / Project Folder.
- New Group….
- Agent settings….
- The icon fills when the filter, sort, grouping or hide-external setting is not the default.
- Choosing Show, Sort or grouping turns Activity View off.

**Filter bar** (`Agents.swift:70-200`)
- Activity View toggle.
- Quick status chips: running, liveIdle, background, waiting. They toggle independently.
- Menu: an Agent picker with counts, and "Filter by status" toggles for 9 states.
- A summary row for non-quick statuses.
- The agent and status filters are not persisted. Changing either clears the batch.

**Activity View**
- Merges every server's rows, sorted by updated, then server UUID.
- Archived rows are excluded unless a query or status filter is on.
- No expansion.
- Grouped into Today, Yesterday, Last 7 days, Last 30 days and Older on the local calendar; empty ranges are skipped.
- Refreshes at day change and on time-zone change. [mac] Replace the `NSCalendarDayChanged` notification with a timer.

**Selection and keyboard**
- ⌘-click toggles a session in the batch, seeding it with the current selection. The open session does not change.
- ⇧-click selects a range over `visibleOrder`.
- A plain click clears the batch.
- Double-click renames, unless ⌘ or ⇧ is held.
- ↑ / ↓ step when the list has focus (no focus ring). ⌥⌘↑ / ⌥⌘↓ step globally (`Navigation.step`). Stepping clamps at both ends; with no selection, ↓ goes to the first row and ↑ to the last.
- Reveal on external selection: opens the folds, then scrolls after 0.25 s (0.05 s if nothing had to open); nested rows scroll in two steps.
- [mac] Modifier keys are read from `NSEvent.modifierFlags`; decide the Ctrl mapping on other platforms.

**Context menus** (`sessionMenu` `:788-855`)
- On a session row, applying to the batch:
  - a disabled "N sessions selected" header;
  - Pin / Unpin (pinning removes archived);
  - Move to Group ▸ (checkmarks, New Group…);
  - Remove from Group;
  - Archive / Unarchive (archiving stops live processes and unpins, **with no confirmation**).
- Multi only: Stop N Processes, Clear Selection.
- Single only:
  - Rename…
  - New Child Session
  - Copy Session ID (nativeID)
  - Copy Resume Command
  - Copy Working Directory
  - Show in Finder (local servers only) [mac]
  - Take Over and Interrupt (when `external.working`)
  - Stop Process (when live)
- Group header: New Session in Group, Rename Group…, Move Up / Move Down, New Group…, Expand / Collapse, Ungroup.
- Pinned header: Expand / Collapse.
- Server header: Expand / Collapse, Collapse Others and Expand All, Reconnect, New Group…, Hide from Sidebar.
- Project header:
  - New Session in Project
  - Star / Unstar
  - Edit Project… or Save as Project…
  - Copy Path
  - Show in Finder [mac]
  - Expand / Collapse
  - Archive Project's Sessions (no confirmation; shows a notice)
  - Delete Saved Project… (confirmation)

**Prompts** (`NamePrompt` `:977-1020`; [mac] alerts with text fields)
- Rename Session sends `PATCH {title}`.
- New Group.
- Rename Group: PATCHes `{tag}` on every member on every server.
- Ungroup: PATCHes `{tag: ""}` on every server.
- `setGroup` PATCHes one id at a time and throws "server doesn't support groups" when the echoed tag differs.

**Drag and drop**
- Payloads are strings: `binary-sessions\n<server>\n<ids>` and `binary-group\n<server>\n<name>`. [Electron] Use custom MIME types; hover-time payload reading is not possible.
- Sessions can be dropped on the Pinned header or a pinned row (pins them), or on a group header, row or placeholder (moves them in and unpins them).
- Group headers reorder each other: dragged down lands after the target, dragged up lands before.
- Drag previews: a capsule with "title" or "N sessions"; a folder label for groups.
- Hover feedback: every row in the target zone tints `selection` at 0.45; the header shows a fill and a 1.5 pt focus border; a group reorder shows a 2.5 pt insertion line.

**Persistence**
- `sidebar.json` keys: `sort`, `filter`, `activityView`, `grouping`, `showMirrors`, `hideExternalHistory`, `showStatusTags`, `showAgentIcons`, `statusOnAgentIcon`, `keepUnseenInFollowUp`, `hiddenServers`, `groupOrder`, `groupOrderAt`, `collapsedGroups`, `pinnedCollapsed`, `collapsedProjects` (`"<uuid>|<folder>"`), `openOtherProjects`, and `servers{uuid:{pinned, archived, pinnedAt, archivedAt, groups, collapsed, expanded, sectionCollapsed}}`. Legacy migration: when `groupOrder` is missing, the per-server lists are unioned.
- Layout sync (`SessionOrganizer.swift:217-238, 391-472`):
  - `pinned`, `archived` and `groupOrder` sync through `PUT /layout {field…, at:{field: ms}}` and the `layout` event.
  - A local stamp is `max(now, known + 1)`. A newer value wins. The first sync unions local and remote. `groupOrder` is pushed to every server that holds an older copy.

## WP-E. Transcript container, find, jump

| # | Behavior | Where | Rules |
|---|---|---|---|
| E1 | Row order: loading (when `hasMore`), empty ("No messages yet"), items, outgoing, then partial or activity | `Views/TranscriptView.swift:108-121`, `Views/TableTranscript.swift:17-42` | – |
| E2 | Spacing | `TableTranscript.swift:308-327` | 22 above the first row, 23 below the last. Two consecutive "quiet" rows (tool or thinking) sit 2 apart; otherwise `16 × min(scale, 1.2)`. The content column is `min(width, readingWidth) − 2 × gutter(28)`, at least 100, centered. |
| E3 | Stick to bottom | `TableTranscriptModel.atBottom` `:68-82, 236-243, 389-395` | "At the bottom" means within 40 pt. Any change while at the bottom scrolls to the end, including viewport height changes from the composer or approval cards. The view starts at the end. |
| E4 | Keep the reader's place | `keepingPlace` `:389-420` | Anchor on the first visible row that was already drawn and isn't changing. This applies to prepends, re-measuring, resizes and open/close. |
| E5 | Never show a row at a guessed height | `settleRows`, `measureAhead` `:529-603` | Measure ±160 pt before display. Pre-measure 1.5 screens ahead and 0.5 behind. Estimates are listed in the slice. [Electron] Needs a virtualizer with prepend anchoring. |
| E6 | "Latest" button (bottom-right, arrow.down) when not at the bottom | `TranscriptView.swift:136-146` | – |
| E7 | Auto-load older pages near the top | `TableTranscript.swift:299-303, 513-522` | Triggers within one viewport of the top, never while at the bottom; also loads immediately when everything fits. Page size 300 (C9). |
| E8 | Expand state per row id, kept for the life of the view | `ExpansionStore` `TranscriptView.swift:1209-1247` | Everything starts closed. Opening a line turns it into a card in the same frame, with no flash at a stale height. |
| E9 | Jump to message (`nav.jump`) | `TranscriptView.swift:175-197`, `reveal` `TableTranscript.swift:494-509` | Find the row by uuid or prefix. If it's missing, load older pages (up to 40, polling every 100 ms). Wait 50 ms, center the row, re-center after 150 ms. Flash a `focus` 14% rounded rectangle (inset −6, radius 8): fade in 0.2 s, hold 1.8 s, fade out 0.6 s. Give up silently if not found. |
| E10 | Find bar (⌘F) | `TranscriptView.swift:347-437`, `Stores/TranscriptSearch.swift` | Field "Find in conversation". An options menu with "Include Tools" and "Include Thinking", both off. A spinner. An "i / n" counter. "Loaded messages only" when `hasMore`. Previous ⇧⌘G, Next ⌘G (configurable), close. ↩ goes to the next match; Esc closes and clears. 250 ms debounce, then load **all** older pages until none remain or a page adds nothing. One match per row, newest first, case-insensitive substring. Matched text: user and assistant text; thinking (optional); tool name + `input.pretty` + result (optional); `subtype + "\n" + text` for system rows; result text. Wraps around. The selected match is force-opened and revealed, and stays open afterwards. Highlight: yellow background with black text, orange in the selected row (`SearchHighlight.swift`). Disabled with no selection or on the new-session screen. Also works in subagent views. |
| E11 | Mouse wheel | `TranscriptScrollView` `:902-973` | Wheel steps glide: 2.5 × line scroll, 0.2 s ease-out. Vertical wheel over a horizontal inner scroller is forwarded to the transcript. [mac] |
| E12 | Selection | – | Only within one text run. There is no cross-row selection and rows are never "selected". [Electron] decide. Collapsed lines are not selectable. Streaming rows keep a selection while chunks arrive. |
| E13 | Hover | – | Only in the key window. Collapsed lines respond to the first click even when the window is in the background. [mac] |
| E14 | Activity row: `surfaceAlt` capsule with a spinner, or a warning-colored `hand.raised.fill` when waiting for approval; text is `activity ?? status.label` | `TranscriptView.swift:880-901` | – |
| E15 | Partial (streaming) row: `text` renders live markdown. `thinking` shows the pill "Thinking…" plus the last 600 characters (6 lines). Anything else shows "Preparing <name or 'tool call'> (N bytes)" or "…". | `:903-927` | – |

## WP-F. Row kinds and cards, Markdown, Format helpers, file preview, GitHub references

**User message** (`TranscriptView.swift:586-670`)
- Right-aligned bubble with at least 48 pt free on the left.
- Plain text (no markdown), trimmed, selectable.
- Bubble: padding 15×11, `userBubble` fill, `userBubbleBorder` stroke, radius `bubbleRadius`. The bottom-right corner is 5 except in the Primary theme.
- More than 1600 characters: shows a cut text and a ghost "Show all" / "Collapse" button.
- Images go above the bubble in a strip 240 tall (one image) or 150 (several). Each thumbnail is at most 1.6 × the height wide, radius 10, tooltip "Click to enlarge".
- Image failure shows "Image unavailable" (`photo.badge.exclamationmark`).
- Below the bubble: `Format.clock(time)`, or "Sending…" / "Sent" for outgoing messages.

**Image viewer** (`ImageAttachments.swift`)
- At most 1100×780, with the size "W × H".
- Copy (image to the clipboard), "Open in Preview" (writes a temporary PNG), Done (Esc). [mac]

**Assistant and thinking rows**
- Assistant: full-width Markdown with no avatar or time.
- Thinking: `sparkle` icon + "Thinking" + chevron. When open, plain trimmed text, callout size, `textMuted`, with a 2 pt quote bar and a 12 pt indent.

**Collapsed tool line** (`TableTranscript.swift:1144-1392`, `ToolCallView.compactLine`)
- Contents: icon at 80% tint, "Title" + two spaces + summary.
- Fonts: the title is caption medium. Path and pattern tools use mono at caption − 0.5.
- The line truncates in the middle. Summaries over 400 characters become 200 + … + 200.
- Status icon:
  - `checkmark.circle.fill` (success at 85%);
  - `xmark.circle.fill` (danger);
  - a spinner when there is no result and the **session** is busy;
  - `circle.dashed` when there is no result and the session is idle.
- On hover: background `hover` at 60%, radius 6, and the chevron appears.
- **TodoWrite is never collapsed.**

**Open tool card** (`ToolCallView.swift:4-132`)
- Header: icon tile at 22 × min(scale, 1.25), semibold title, summary, status, chevron.
- Body on `surfaceAlt` at 55%, padding 12:
  - "Open Subagent Conversation" for Task / Agent calls;
  - the input detail;
  - a RESULT or ERROR label with `MonoBox(text + "\n… (truncated)")`, maximum height 320.
- An error result gives the card a danger stroke at 45%.
- Tool cards have no copy buttons.

**Per-tool table** (`ToolInfo` `:186-258`; detail views `ToolInputView` `:282-335`)

| Tool | Icon / tint | Summary | Detail |
|---|---|---|---|
| Bash (also BashOutput, KillShell) | terminal / focus | `description`, else `command` | `$ cmd` MonoBox, max 200 |
| Read | doc.text / running | path (mono) | path line only |
| Write | square.and.pencil / success | path | path + content MonoBox (success tint, max 240) |
| Edit | pencil.line / success | path | path + `DiffView`: a "- " box (danger, omitted when `old_string` is empty) and a "+ " box (success), each max 180. **Not a line-level diff.** |
| MultiEdit | pencil.line / success | path | path + one DiffView per edit |
| NotebookEdit | pencil.line / success | `notebook_path` | JSON |
| Grep / Glob | magnifyingglass / folder.badge.questionmark, running | pattern (mono) | JSON |
| WebFetch / WebSearch | globe / network, external | url / query | JSON |
| Task / Agent | person.2 / external | description | "SUBAGENT: type" + prompt as Markdown |
| TodoWrite | checklist / warning | "N items" | `TodoList`: completed (check, struck through), in_progress (`circle.inset.filled`, shows activeForm), pending |
| Skill | wand.and.stars | skill | JSON |
| AskUserQuestion / ask_question | questionmark.bubble / warning | first question + " (+N)" | `QuestionSummaryView`: header chip, options (square for multi-select, circle for single), answers from `input.answers[questionText]` |
| ExitPlanMode / EnterPlanMode | list.bullet.clipboard / warning | first string value | plan as Markdown |
| `mcp__*` | puzzlepiece.extension | first string value | JSON; the title is the part after the last `__` |
| anything else | wrench.and.screwdriver / textMuted | first string value (keys in alphabetical order) | `MonoBox(input.pretty)`, max 200 |

**Codex and Antigravity tool calls** (`server/src/agent-session.ts:299-513`) need parity decisions:
- Codex:
  - `commandExecution` becomes Bash.
  - `fileChange` gets the wrench and no diff.
  - `webSearch` (lowercase) gets the wrench.
  - MCP calls carry the bare name, so no puzzle icon.
  - Subagents become `Agent` with `agent_id`.
- Antigravity:
  - Raw ACP names, including `run_command`, get the wrench.
  - `ask_question` is mapped to AskUserQuestion.
  - `invoke_subagent` becomes Agent.

**Subagent link match** (`ToolCallView.swift:111-173`):
1. By `agent_id` (Codex).
2. By the whitespace-collapsed prompt: equal, or the stored prompt (capped at 4000) is a prefix of the call's prompt.
3. By title: equal to the description, or a prefix in either direction (title trimmed of a trailing "…", call prompt cut to its first 60 characters).

Clicking selects `SessionRef(..., agent:)`.

**System rows** (`SystemRow` `:706-784`)
- `task_notification` uses `TaskNotificationRow`:
  - The text splits at the first `\n\n`, else at the first `\n`, into summary and body.
  - Icon tile: `bell`, or `exclamationmark.octagon` in danger on error, success tint otherwise.
  - The summary is limited to 2 lines without a body, 1 line with one.
  - It toggles only when there is a body, and has a hover effect when closed.
  - "View output" appears when `outputTaskId` is set (opens task output).
- `app_event`: dimmed, icon by event: side-sessions `rectangle.stack`, cross-session `bubble.left.and.text.bubble.right`, ci `checkmark.seal`, scheduled `clock`, otherwise `app.badge`.
- `binary_restart`: dimmed, `arrow.clockwise.circle`.
- `compact_summary`: a capsule button "Conversation summary (continued after compaction)" that expands to Markdown in a card.
- Everything else: a pill (caption, at most 4 lines; clicking the text shows it all).
  - Icons: `compact_boundary` arrow.down.right.and.arrow.up.left; `interrupted` stop.circle; `local_command` terminal (left-aligned); `api_error` exclamationmark.triangle; otherwise info.circle.
  - Error colors: danger text on danger at 10%.

**Result row** (`:853-878`)
- Error with text: `xmark.octagon` + the text in danger.
- Otherwise: hairline, `checkmark.seal` "Turn finished · <duration> · total <cost>", hairline. Nothing is drawn when both values are missing. `numTurns` is not shown.

**Markdown** (`Views/MarkdownView.swift`, `Views/FlowText.swift`)
- Block parser order:
  - fences ```` ``` ```` or `~~~` with a language;
  - blank line;
  - ATX headings 1–6 with a required space (h4–h6 share h4 size; bold in Binary, semibold in Primary);
  - horizontal rule (3 or more `-*_`, checked before lists);
  - blockquote (inline formatting only);
  - pipe table (alignment ignored);
  - lists: indent / 2 gives the level; markers `-*+` and `1-3 digits` with `.` or `)`; task items `[ ]` / `[x]` drawn as ☐ / ☑; continuation lines need 2 spaces or a tab;
  - paragraph, where every newline is a visible line break.
- Not supported: setext headings, syntax highlighting, math, images, HTML, footnotes, indented code, bare-URL autolinks (`<url>` autolinks are unverified).
- Inline formatting: bold, italic, strikethrough, links (`link` color), inline code (mono at size − 1, `inlineCode` on `inlineCodeBackground`).
- Code block:
  - Header on `codeHeader`: the `</>` icon, the language or "code", and a Copy button. Copy shows "Copied" for 1.2 s and copies the raw code.
  - Body: horizontal scroll, no wrap.
- Table: header semibold on `tableHeader`; rows alternate `tableRow` / `tableRowAlt`; cell padding 12×7; text wraps when the table is too wide.
- Paragraphs, headings and lists in one message form one selectable run.

**Link routing** (`FlowText.LinkRouter`, `FilePreview.swift:33-58`)
- A non-`file` scheme opens externally.
- Otherwise the link is a server path: percent-decoded, `#…` dropped, a trailing `:line[:col]` dropped. It opens the in-app file preview.

**Format helpers** (`Views/Format.swift`)
- Relative time:
  - Dates before 2000 give an empty string.
  - Under 45 s: "just now".
  - Then "N min ago", "N h ago", "N d ago" under 7 days, then a localized "MMM d".
  - The `short` form drops "ago".
- `relativeFuture`: "in under a minute", "in N min", "in H h M min", "in D d H h".
- `clock`: hour:minute today, otherwise month, day, time.
- `cost`: `$%.4f` under 0.01, else `$%.2f`; nothing for 0 or less.
- `tokens`: `%.1fM` from 1M; integer "k" (rounded down) from 1000.
- `duration`: `%.1fs` under 60 s, else `"<m>m<s>s"` with no hours.
- `path`: strips `cwd/`, else replaces the **client's** home with `~` (wrong for remote servers; decide).
- `model`: Default → "Default"; otherwise the server's displayName matched by value or `resolvedModel`; otherwise the value without `claude-`.
- Effort names: Low, Medium, High, XHigh, Max, Ultra, Persistent.
- `modeName`: the full table is at `Format.swift:154`. Antigravity's `default` shows "Request Review" and `auto` shows "Auto".
- Unrestricted modes: `bypassPermissions`, `full-access`, `turbo`.
- Plan window names: `five_hour` "5 hours", `seven_day` "Week", plus Opus, Sonnet and apps variants.
- Locale: `zh_CN` or `en_US`.

**StatusDot, PulseRing, StatusPill** (`Format.swift:201-389`)
- StatusDot: an 8 pt dot in a 14 pt frame.
- Running, starting and external get a pulse: stroke 1.5, scale 1→2.1, opacity 1→0 over 1.4 s, repeating. [CSS]
- Idle: a hollow ring, green at 45% when live; solid green with background work.
- Tooltip: the state, plus " · background tasks running" or " · process running".

**File preview** (`Views/FilePreview.swift`)
- A sheet, minimum 720×520, ideal 1000×760.
- A `WKWebView` with the custom scheme `binary-file://cwd/<rel>` or `binary-file://root/<abs>`. Every request, including an HTML page's relative assets, goes to `GET /sessions/{id}/file?path=`.
- Server rules (`server/src/api.ts:307-328`): `~` and cwd-relative paths; regular files only; 50 MB limit (413); MIME from an extension table.
- Header: name, path, Close (Esc).
- "Open in Default App" and "Show in Finder" only for local servers.
- Errors: "Couldn't open the file"; "The server isn't connected".
- Markdown and docx are not rendered; behavior is up to WebKit (ambiguous).
- [mac/Electron] Use `protocol.handle` with a Bearer header.

**GitHub references** (`Models/GitHubReferences.swift`, `Views/GitHubReferenceRow.swift`, `Stores/GitHubIssueCache.swift`, `Network/GitHubIssueAPI.swift`)
- These appear in the inspector, not inline in the transcript.
- Regexes are at `GitHubReferences.swift:50-53`:
  - full links (consuming a `[label](` prefix);
  - `owner/repo#n` with an optional `pr`, `pull request` or `issue` prefix;
  - numbers can't start with 0; bare `#n` does not match.
- Scanned: user and assistant text blocks (links and short forms), `tool_result` blocks (links only), and string values in `tool_use` input (links only, keys sorted).
- Dedup by `lowercase(repo)#n`; first appearance wins; a later typed mention upgrades an untyped one.
- History: `GitHubReferenceHistory` pages back with `beforeUuid`, 300 per page. Statuses: "Checking earlier messages…", "Loaded messages only", and a "Retry loading earlier references" button.
- Fetch:
  - First `GET /github/issue?repository=&number=&kind=`.
  - Fallback: `api.github.com` with the token from `gh auth token --hostname github.com`, run from `/opt/homebrew/bin`, `/usr/local/bin` or `/opt/local/bin` (fixed paths). [mac/Electron] child_process.
  - Kind resolution: PR tries `pulls` first. An issue that is really a PR is re-read as a pull.
  - At most 4 at a time, 15 s timeout. A 5-minute cache, failures included.
  - Status: merged, closed, draft, open.
- List: the 5 most recently updated, then a stable sort open → draft → merged → closed → unknown. "See all" / "Show fewer".
- Row:
  - A link to github.com, minimum 26 pt, hover background.
  - A state icon; the PR icon is a hand-drawn branch glyph with 4 variants (SVG needed).
  - `#n` + title, or "Loading…" / "Details unavailable".
  - Status colors: open success, draft muted, merged external, closed danger (PR) or external (issue).
- Hover card after 220 ms:
  - [mac] A child NSPanel 310 wide, left of the row, flipped if needed.
  - Contents: repo#n, a status pill, the title, Branch `head→base` (PR), Author, Updated, and the first 512 characters of the body (4 lines).

## WP-G. Composer, permissions and session controls

**Drafts** (`Stores/ComposerDrafts.swift`)
- Key `"<serverUUID>/<sessionID>"`; the new-session screen uses `"new-session"`.
- Text goes to `drafts.json` (`{key: text}`, mode 0600). The buffer hands text over after 500 ms, and the file is written 800 ms later.
- The draft is flushed when the composer disappears and at quit. Empty text deletes the key.
- Images stay in memory only.

**Editor** (`Views/MessageInput.swift`, `Views/ComposerBuffer.swift`)
- Plain text, undo enabled.
- Height grows from 1 to 12 lines, then scrolls; the caret stays in view.
- Font: Inter in Primary, otherwise the system font.
- Focus is taken 250 ms after appearing. When focused: a 1.5 pt focus border and a stronger shadow.
- No history recall.
- [mac] NSTextView.

**Keys**
- ↩ and keypad Enter send.
- ⇧↩ and ⌥↩ insert a newline.
- ↩ during IME composition confirms the candidate.
- ⌘↩ is not intercepted (unverified).
- [Electron] Use `isComposing` and `compositionstart`.

**Placeholder**, first match:
1. Non-Claude: "Message Codex…" or "Message Antigravity…".
2. Held by a program that is mid-turn: "… sent when X finishes".
3. Busy: "Claude is working — keep typing, messages queue up…".
4. Not live: "(resumes the session)".
5. Otherwise "Message Claude…".

The placeholder is hidden while composing (`ComposingWatcher`, which also detects dictation).

**Attachments** (`Views/ImageAttachments.swift`)
- `PendingImage` is sent as `WireImage{mediaType, data(base64), name?}`; `name` is set only for documents.
- At most 20 files. Over the limit, "Up to 20 files per message." appears for paste and picker, but **not for drops**.
- Images:
  - GIF and WebP up to 5 MB pass through untouched.
  - Everything else (including HEIC and TIFF) is redrawn: EXIF orientation applied, long side at most 2000 px, PNG; if the PNG is over 3.5 MB it becomes JPEG at 0.85; if it is still over 5 MB it is dropped.
  - Thumbnail 240 px.
  - **Failures are silent.**
- Documents: PDF; docx; text-like files (UTF-8 only) sent as `text/plain`.
- Ways to attach:
  - "+" picker ([mac] NSOpenPanel with type filters; Electron needs an extension list).
  - ⌘V paste: file URLs first, any text wins next, then **one** image (png, jpeg, gif, webp, tiff). Only active when the composer was the focused field at focus time.
  - Drag onto the whole session view: a dashed overlay "Drop files to attach".
- Strip above the box: 64×64 thumbnails, 88×64 document tiles, an × on each, tooltip `name · size`.
- Server limits: 5 MB per image, 32 MB of base64 in total. Codex rejects PDFs.

**Send** (`ComposerView.submit` `:246-284`)
- `canSend` requires text or an attachment and no send in flight. **Busy does not block sending.**
- Typing exactly `/mcp` in a Claude session opens the MCP list instead of sending.
- Before sending: the text is trimmed, `steer = agent != nil && status == .running`, and the box is cleared optimistically.
- `POST /sessions/{id}/messages {text, images?, steer}` returns 202 `{ok, queued?}`.
  - Queued: the full text and images are kept for Edit, and a chip shows for 5 s until the summary's `queued` list includes it.
  - Failure: the text and images go back in the box, plus a notice. A 409 or ENOENT in a Claude session marks the folder missing, which shows the view-only bar.
- Server rules: Codex and Antigravity get 409 `handoffRequired` when not owned and 409 `notLive` for a steer when not running. A message is queued when busy, when the server is closing, or when another program is mid-turn. For Claude with a live process, the message goes into Claude Code's input stream.

**Queued chips**
- "Waiting for X to finish · <preview>".
- ✏ Edit (only for messages queued from this view) and × both call `DELETE /sessions/{id}/queue/{qid}`. A 404 shows "That message was already sent."

**Stop and fork**
- Stop is a red button shown while busy, ⌘. (configurable). It calls `POST /sessions/{id}/interrupt`.
- When another program holds the session, the menu beside Send has "Fork and Continue Here": `POST /sessions/{id}/fork {text?, images?}`, then the fork is selected. A 404 or 405 shows "needs a newer binaryd".

**Banner above the box**, in priority order:
1. The external-hold hint.
2. External with no hold info: a warning that a second process will diverge.
3. Error: `error` in red, at most 4 lines.

**Slash commands** (`Views/SlashCommands.swift`)
- `GET /commands?session=` (or `?cwd=` on the new-session screen). The list is reloaded when older than 30 s or when the server, session or folder changes.
- Opens only when the whole text is `/name` and the composer is focused.
- Matching tiers: exact name, name prefix, alias prefix, contains.
- Popup: 8 rows, grows upward. Built-in commands get a terminal icon, others a wand. Shows the argument hint and aliases. Footer when needed: "i of N · ↑↓ to choose, ↩ to fill in, ↩ again to send".
- Keys (ignored during IME composition):
  - Esc dismisses for this query.
  - ↑ / ↓ wrap around.
  - Tab inserts `/name `.
  - ↩ sends if the text already equals `/selected`, otherwise inserts. With an argument hint, `/name ` is inserted with a trailing space; without one, `/name`.

**MCP list** (`Views/McpServers.swift`)
- `GET /sessions/{id}/mcp` returns `{live, servers[{name, status, error?, scope?, tools}]}`. While any server is pending, it polls every 2 s.
- Reconnect: `POST /sessions/{id}/mcp/{name}/reconnect`. Whether `name` is URL-encoded is ambiguous.
- Detail texts per status are in the slice ("Connected · N tools · scope", "Failed: …", "Needs sign-in…", and so on).
- Keys: ↑ / ↓; ↩ reconnects only while the box is empty; Esc closes.
- Typing or switching sessions closes it.

**Permission cards** (`Views/PermissionCard.swift`)
- Shown in a scroll area above the composer, maximum height 420 × min(scale, 1.3). Each card has a warning tint, a 4 px left bar and the time.
- Answer with `POST /sessions/{id}/permissions/{reqId}` and `PermissionDecision{behavior, message?, updatedInput?, remember?}`. The card is removed on success; on error the notice is set.
- Tool card:
  - Non-Claude: an agent, server and cwd line.
  - Title "<displayName or toolName> wants permission".
  - The title or description; `ToolInputView`; `decisionReason`; `blockedPath`.
  - Claude: a "Reason (optional, told to Claude)" field, sent only with Deny. **Always Allow** appears only when there are suggestions and sends `remember: true`; its tooltip comes from `Suggestions.describe`. Allow (⌘↩).
  - Codex and Antigravity: "Allow once", or "Allow for this turn" when `toolName == Permissions`. No Always Allow.
- Question card ("Question from <provider>"):
  - Radio or checkbox options and an "Other (type your own)" field.
  - Submit (⌘↩) is enabled only when every question has an answer. It sends `{allow, updatedInput: {...input, answers: {question: "a, b, other"}}}`.
  - Skip sends deny with "The user skipped these questions; continue with your best judgment."
- Plan card (Claude ExitPlanMode only):
  - The plan as Markdown, maximum height 260 × scale, and a feedback field.
  - Keep Planning sends deny with the feedback, or a default text.
  - "Approve and Accept Edits" appears only with suggestions and sends `remember`.
  - "Approve Plan" (⌘↩).

**Session header** (`Views/SessionDetailView.swift`)
- Window title is the session title. Subtitle is "Provider · project · server".
- [mac] The title menu (`toolbarTitleMenu`):
  - Continue in a fork: needs `canFork` (Claude by default; agents from capabilities). Shows a confirmation with the cwd, then `POST fork {}`.
  - Rename… (`PATCH {title}`).
  - Copy Session ID.
  - Copy Resume Command.
  - Copy Working Directory.
  - Take Over and Interrupt: `POST /sessions/{id}/takeover`, which returns `{session, former?}`.
  - Stop Process.
- Toolbar: an offline icon and the inspector toggle (⌥⌘I).
- Body:
  - Transcript, or a loading view.
  - `NoticeBar`.
  - Permission cards.
  - Exactly one bottom bar:
    - `ViewOnlyBar` (SSH or missing folder);
    - `AgentUnavailableBar` (opens Agent settings);
    - `HandoffBar` ("Resume original", which confirms and then takes over; "Continue in a fork"; "Resuming will send N queued message(s)");
    - otherwise the Composer.

**Controls bar** (`ComposerView.swift:357-492`)
- `ViewThatFits` picks full, compact or icons-only.
- Items: agent icon; permission-mode menu; status button (opens the inspector); cost (full density only); context bar 44 px wide (warning color at 80% or more); model menu; effort button (only when there are levels).
- Permission mode sends `PATCH {permissionMode}` and returns `{session, warnings?}`, shown as a notice. Risky modes show a shield icon.
  - Claude: default, acceptEdits, plan, auto, dontAsk, and bypassPermissions when the server allows it.
  - Codex: on-request, auto-review, untrusted, read-only, and full-access.
  - Antigravity: default, accept-edits, auto, plan, and turbo.
- Model menu:
  - "Default · <lastModel>" first, then the models without `default`, plus the current custom model.
  - "Custom…" for Claude and Codex only; it is a text alert.
  - Sends `PATCH {model}`.
- Effort panel (`Views/EffortControl.swift`):
  - A popover 300 wide: a large colored title (gradient from cool to warm), a model menu, "Back to Default", and a snapping slider that previews while dragging and sends on release. ← / → step it.
  - An extra dropdown when the levels include `persistent`.
  - The footnote varies by agent and state.
  - When the level is Default, the dimmed thumb sits at `appliedEffort`, or in the middle with no fill when unknown.
  - Antigravity has no levels, so there is no button.

**Steps and HUD** (`Views/ModelLadder.swift`, `SessionController.stepEffort/stepModel` `:527-569`)
- Effort: ⌘[ / ⌘] (also ⌘← / ⌘→).
  - Clamped at both ends.
  - From Default it steps from `appliedEffort`; if unknown, up goes to high and down to medium.
  - Debounced 0.3 s, then one PATCH.
- Model: ⌘↑ / ⌘↓ along the ladder.
  - The ladder is the newest of each family: fable (4), opus (3), sonnet (2), haiku (1).
  - Version comparison ignores parts of 100 or more (date suffixes). A bare alias beats a `claude-` id.
  - A custom or older model sits in its family's place. Default is last.
  - The PATCH is sent 1.35 s after the last press, and skipped if the model didn't change.
- HUD: anchored top-right of the composer, ignores clicks.
  - Fades in over 0.12 s, stays 1.3 s after the last press, fades out over 0.25 s.
  - The model HUD lights the current row in its tier color with 4-segment power bars; when both HUDs would show, the model HUD wins.
  - Also works on the new-session screen.

## WP-H. Inspector, subagents, background tasks, usage

**Inspector column** (`Views/SessionInspector.swift:433-473`)
- Width defaults to `280 × min(scale, 1.1)`, range 240–440 (`@AppStorage inspectorWidth`; 0 means default).
- Shown when `appearance.showInspector` is on, no draft is open, and a session is open.
- Card fold state is not persisted; Actions starts closed.
- If the session is gone: "This session is no longer on the server."

**Card order:** Session, GitHub references, Process (or held tasks), Organize, Usage, Subtasks, Actions.

**Session card**
- StatusPill.
- pid (when live).
- A disconnected icon.
- Activity.
- "Held by" with a holder icon.
- Error.
- Location: "SSH · host", or "Folder no longer exists".
- Agent.
- Worktree.
- Server, with a tooltip.
- Directory, with Copy and Show in Finder (local servers).
- Branch, hidden when it is `HEAD`.
- ID: 8 characters + "…"; copies the full id.
- Source: `agentSource ?? entrypoint`.
- [mac] Long values are selectable scrolling fields.

**Process card**
- Order: non-ambient tasks, then ambient ("housekeeping"), each by start time.
- Icons by task type: shell, subagent, monitor, workflow.
- "View output" for shell tasks; for Antigravity the id must also start with `task-`.
- Stop: Claude only, 35% opacity until hovered. Calls `POST /sessions/{id}/tasks/{task}/stop` and keeps a spinner until the row disappears.
- Idle text: "Idle: … Closes in X if unused." (from `closesAt`).
- Stop Process: `POST stop`, errors swallowed.
- Held-tasks variant (held by another program, not live): no Stop; footer "Running in X; stop them there."

**Organize card**
- Group menu: the groups, New Group…, Remove. Changes send `PATCH {tag}`.
- Pinned and Archived toggles, synced through layout.

**Usage card**
- Cost: tooltip "Estimated at list price".
- Messages: 0 shows "—", meaning not counted yet.
- Context bar with warning color at 80% or more.
- Model, effort, permissions, created, updated (`Format`).

**Subtasks card**
- Child sessions (`parentId`), sorted by updated.
- Subagents: running first, then newest.
- Show the latest 5, unless there are more than 6 (preview + 1) or the open subagent is older than the preview.
- "Loading subagents…" / "This server can't list subagents".

**Actions card:** Rename…, New Child Session…, Copy Resume Command, Stop Process.

**Subagent inspector:** title; ID; "Back to Parent Session"; GitHub refs; Usage (messages, last model that isn't `<synthetic>`, first and last times); Prompt (up to 4000 characters).

**Subagent detail** (`Views/SubagentDetailView.swift`, `Stores/SubagentController.swift`)
- A read-only transcript from `GET /sessions/{id}/subagents/{agent}/entries`. No paging.
- Polling, not SSE: every 3 s while the parent is busy, otherwise 15 s.
- Rows are replaced only when the count or the last uuid changes.
- Refresh with ⌘R.
- Footer: "Read-only: subagents are driven by their parent session." plus the 3 s note while the parent runs, and "Back to Parent Session".
- 404 shows "Subagent not found" or an older-server message.
- File links and images use the **parent** session id.

**Task output** (`Views/TaskOutputView.swift`)
- `GET /sessions/{id}/tasks/{task}/output` returns `{text, truncated}`: the last 64 KiB, starting on a UTF-8 boundary.
- Refetches every 2 s while the task is listed in `tasks`, then once more after it ends.
- Header "Command output", Copy, Close (Esc).
- "Showing the last 64 KiB" when truncated; "No output yet" when empty.
- Tails from the bottom. Minimum 600×360.
- Opened from the inspector (a local sheet) or from a transcript notification (`nav.taskOutput`).

**Usage** (`Views/UsageViews.swift`)
- Sources: `usage` and `agentUsage` from `/info`; the SSE events `usage` and `agentUsage`; a `GET /usage` poll every 300 s. Refresh sends `?refresh=1&probe=1`.
- Only usage with `available` and windows counts. Order: Claude, Codex, Antigravity.
- Sidebar footer:
  - Server: the pinned server (`@AppStorage usageServer`), else the selected session's server, else the first with usage.
  - A menu with "Follow Selected Session" and the servers.
  - Rows: `seven_day` per agent; `five_hour` only when there is one agent.
  - A chart button that opens the detail popover. With no data: a "Plan usage" button.
- `PlanWindowRow`: label 48 wide, bar, percent (warning color at 80% or more), "resets HH:mm" (or "M/d HH:mm") · "in X".
- `UsageDetail` popover (340 wide): per server, "as of <relative>", Refresh with a spinner, an agent header with the plan, the windows. Empty text: "No plan usage (API key, or not read yet)".

## WP-I. New session, projects, directory browser, agents settings

**New session** (`Views/NewSessionView.swift`)
- `nav.newSession(parent:group:template:folder:)` creates a fresh view each time (keyed by `serial`) and clears the selection.
- Starting place, in order:
  1. The parent: its folder, server, agent (forced) and group.
  2. A template: `draft.folder` or the template's cwd.
  3. `projects.lastTarget`.
  4. The first project.
  5. The folder of the most recent session that isn't view-only.
  6. Nothing: placeholder "Choose a project below first…".
- Focus 150 ms after appearing.
- Header:
  - Title: project name, folder name, or "New Session".
  - **AgentPicker** (`Agents.swift:20-66`): three cards. Each subtitle is that agent's model or its status. Clicking an agent that isn't ready opens Agent settings. Switching agents swaps model, effort and mode through `StartConfig.select`. Hidden when there is a parent.
  - A "Child of X" chip with × to drop the parent.
  - "Server offline: msg".
  - A faint "⌥⌘0 New Project" hint.
- Composer: same as WP-G.
  - Drafts use the `new-session` key; text and images both persist.
  - Slash commands for Claude only, with `?cwd=`.
  - `canSend` needs text or images, not already creating, a folder, the server online, and `info.canStart(agent)`.
  - The error shows in red above the box.
- Control bar:
  - Server menu, with hidden servers suffixed "(hidden)". Switching resets the target.
  - Project button: opens the picker ([mac] NSPopover against the screen's visible frame, tallest 560). Tooltip "Project (⌥⌘1…9 for starred ones)".
  - Branch menu (when the folder is a git repo, from `GET /fs/git`): "Start From: Current (x)" plus branches, and "New Worktree for Each Session". It turns warning-colored when it would switch a dirty folder.
  - Group menu.
  - Permission-mode menu. Defaults: Claude uses the server's `defaultPermissionMode`, Codex `on-request`, Antigravity `default`.
  - Model menu.
  - Effort menu; the effort resets when the new model doesn't support it.
  - The step shortcuts and HUD.
- Keys: ⌥⌘1…9 pick starred projects. Numbering spans servers, so this can switch the server. ⌥⌘0 opens a new project.
- Request: `POST /sessions` with `CreateSessionRequest`:
  - `agent`: nil for Claude;
  - `cwd`, `prompt` (trimmed), `model`, `effort`;
  - `permissionMode`: never empty;
  - `title`: "";
  - `parentId?`, `tag?`;
  - `branch?`: omitted when it equals the current branch and there is no worktree;
  - `worktree?`, `env?` (projects only), `images?`.
- Returns 201 with a Summary.
- Server validation: 400 for a missing directory, bad effort or mode, a parent with another agent, or a bad env key; 409 for a disabled or upgrading agent. Worktree and branch handling are server-side (`manager.ts:1599-1660`).
- On success:
  - add the group locally;
  - `projects.remember` (makes these settings the defaults);
  - clear the text and images only if they haven't changed since sending;
  - select the new session.
- `rememberPlace` saves the last place on every target change, except for child sessions.

**Projects** (`Stores/ProjectStore.swift`)
- Fields: `Project{id, name, server, folder, branch?, worktree, env[{key, value}], model, effort, permissionMode, preferredAgent?, agentDefaults?{agent: {model, effort, permissionMode}}, starred, lastUsed?}`.
- The top-level model, effort and mode are Claude's.
- Env key rule: `^[A-Za-z_][A-Za-z0-9_]*$`.
- Ordering: by `lastUsed` descending, then name. Favorites keep array order; starring appends to the end so existing ⌥⌘ numbers stay put.
- Files: `projects.json`, `new-session.json` (`{last, folders{"uuid|folder": StartConfig}, hidden[]}`), `projects-sync.json` (`{uuid: ms}`).
- Sync through `PUT /layout {projects, at:{projects}}`:
  - A newer side wins.
  - The first sync takes the union (matching by id or folder keeps either side's star).
  - Servers without `layout.projects` are never pushed to.
  - Server limits: 1000 projects, 1 MB.

**Project picker** (`Views/ProjectViews.swift:9-332`)
- 400 wide; the list is at most 440, minimum 120.
- Search over name and folder. While searching, the cursor moves to the first match.
- Sections: Starred, Projects, Recent (`GET /fs/recent` returns `{dirs}`, up to 40; folders already in projects and locally hidden folders are excluded), and "Show N hidden folders".
- Rows: a checkmark on the current target and an ⌥⌘N label. On hover: × remove from Recent, a sliders button for settings, a star.
- Context menus. Keys: ↑ / ↓, ↩, ⌘S star (starring a folder saves it as a project), ⌘E edit, ⌘⌫ remove (only with a cursor), ⌥⌘1…9 (this server only), ⌥⌘0.
- Footer: "Open Folder…" and "New Project…".

**Project editor** (`ProjectViews.swift:416-670`)
- A sheet 580 wide.
- Fields:
  - Name (required).
  - Server (only with more than one server).
  - Folder plus Browse…; a git lookup 250 ms after typing stops.
  - Branch and Worktree, disabled and cleared outside a git repo, with git notes.
  - "New sessions" defaults (`AgentDefaults`, `Agents.swift:404-441`).
  - Environment variables (collapsible; invalid names shown in red block Save).
- Footer: Delete (with a confirmation), Cancel, Save (⌘↩). Esc closes.

**Directory browser** (`Views/DirectoryBrowser.swift`)
- Always browses the **server's** filesystem; there is no NSOpenPanel.
- Sheet 620×480.
- Toolbar: Up (disabled at `/`, where `parent == ""`), Home, a path field (↩ loads), a "Hidden items" checkbox.
- `GET /fs/dirs?path=&hidden=1` returns `{path, parent, home, isGit, entries[{name, path, isGit}]}`: directories only, at most 3000, case-insensitive order.
- Git repositories show an orange shippingbox icon.
- Click selects; double-click opens.
- "New Folder…": the name can't contain `/`. Calls `POST /fs/mkdir {path}` (201), then reloads. Race noted in §0.
- "Choose" or "Choose This Folder" (default action), Cancel (Esc).

**Agents settings** (`Agents.swift:202-402`)
- Embedded in Settings, or as a sheet 540×550.
- Server picker.
- One row per agent: icon, "version · status", an update badge in the **system accent color** [decide], and actions:
  - Update: shown whenever `upgrade.supported`; prominent when an update is available. Calls `POST /agents/{a}/upgrade` (202).
  - Refresh (not for Claude): `POST /agents/{a}/refresh`.
  - Enable switch: `PUT /agents/{a} {enabled}`. 409 when busy or upgrading.
- Section header: "Check for updates" (`POST /agents/check-updates`, never with force) or a spinner.
- Row hints:
  - login: "Run `codex login`" or "`agy login --no-browser`".
  - missing: "Install …".
  - unsupported: the server's reason.
  - done: "Updated to X" or "Already up to date".
  - error.
- Log: the last 5 lines of `output`, opened automatically on upgrade.
- Upgrade progress arrives through the global `agents` event (output throttled to 400 ms).
- No Cancel button, although the server has an upgrade-cancel endpoint.
- The Project defaults section edits `AgentDefaults` for a project.
- Status labels: ready Available, missing Not installed, checking Checking…, login Sign in required, disabled Disabled, anything else Unavailable.

## WP-J. Settings window, appearance, theme, i18n, menus and shortcuts

**Settings window** (`Views/SettingsView.swift`)
- A tab view fixed at 700×600: Appearance, Servers, Agents, Shortcuts. It is rebuilt when the language changes.
- **Appearance tab**:
  - Language: en / zh. The default is **en**, with no system-locale detection.
  - Style: Binary (default) or Primary. Each `StyleCard` shows light and dark mini windows, needing the palettes as static values.
  - Mode: System / Light / Dark. [mac] `NSApp.appearance`; in Electron, `nativeTheme.themeSource`.
  - Text Size: 13, 14.5 (default), 16, 18.
  - A caption naming the size keys and the body size, and a font preview.
  - Footer notes: Primary attribution, and whether Inter and Cascadia Code are installed. [mac] Font detection: decide whether to bundle the fonts.
- **Servers tab**:
  - List 200 wide: status dot, name (dimmed when hidden), a "Show in Sidebar" checkbox (the last visible server can't be hidden), drag to reorder, + and − (removal has **no confirmation**).
  - Editor: Name, Address (initial text `http://`), Token as a secure field.
  - Test Connection calls `GET /info` and shows `name · os/arch · claude ver`; it fills an empty Name.
  - Save is disabled without a host or a token.
  - Cache row: "Local cache · size" and Clear Cache with a destructive confirmation.
  - The empty state offers "Import This Mac's binaryd Config".
- `appearance.json` holds `{fontSize, inspector, language, mode, style}`.

**Theme** (`Views/Theme.swift`)
- Shape tokens, Binary / Primary:
  - cardRadius 12 / 8
  - controlRadius 8 / 8
  - rowRadius 8 / 6
  - chipRadius pill / 4
  - bubbleRadius 16 / 10
  - tactile false / true
  - gutter 28
  - sendButton 28
- Corners use continuous (squircle) curves [decide].
- Type scale: `scale = base / 13`; `lineSpacing = round(base × 0.42)`; `monoLineSpacing = round(base × 0.22)`; `readingWidth = 860 × min(scale, 1.25)`.

  | Role | Formula |
  |---|---|
  | body | base |
  | callout | base − 1 |
  | caption | max(10.5, base − 2.5) |
  | small | max(10, base − 3.5) |
  | headline | base + 1, semibold |
  | title | base + 5 |
  | h1 | round(1.55 × base) |
  | h2 | round(1.32 × base) |
  | h3 | round(1.15 × base) |
  | h4 | base + 0.5 |
  | mono | base − 1.5 |
  | monoSmall | max(10.5, base − 2.5) |
  | rowTitle | base − 0.5 |
  | rowMeta | max(10.5, base − 2.5) |

- Fonts: Binary uses SF Pro and SF Mono. Primary uses Inter and Cascadia Code (or Cascadia Mono) when installed, with system fallbacks. [mac]
- Palette tokens, each with light and dark values for both styles (`Theme.swift:393-535`; Binary in hex, Primary in CSS hsl, the full value table is in the theme slice's results):
  - Surfaces: background, sidebar, surface, surfaceAlt, border, borderStrong, hover, selection, selectionText, input.
  - Text: text, textMuted, textFaint, heading.
  - Accent: accent, accentHover, onAccent, focus (the app tint, **not** the system accent).
  - Conversation: userBubble, userBubbleBorder, userText, code, codeHeader, inlineCode, inlineCodeBackground, link, quoteBar, quoteBackground, tableHeader, tableRow, tableRowAlt, listMarker, tag, statusChip.
  - Status: success, warning, danger, running, external.
  - shadow.
- No vibrancy and no materials anywhere.

**Components** (`Views/Components.swift`)
- Themed buttons: primary, secondary, ghost, and a compact size.
  - Primary's tactile style puts a 2 pt darker base underneath and moves down 1 pt when pressed.
  - Disabled at 0.45 opacity; hover animates over 0.1 s.
- Icon button: 26 pt.
- Card: shadow radius 6, y 2 (Binary) or 3, y 1 (Primary).
- FieldChrome and ThemedField: a 1.5 pt focus stroke.
- PlainField: an IME-aware placeholder.
- FieldAndButtons: falls back to stacked layouts when narrow.
- Chip, CountBadge (minimum 18×16), IconTile (radius 0.28 × size), Chevron (rotates over 0.15 s), UnseenDot (6 pt, accent), StatusChip, MarksSeen, ScreenPopover, slimScrollers.
- SF Symbols are used everywhere. [decide] an icon set.
- Agent icons: monochrome SVG templates in `client/Resources/BinaryAgents.xcassets`, tinted with `currentColor`.

**i18n**
- `tr("English \(x)")` produces the key `"English {0}"`, looked up in `client/Resources/zh-Hans.json` (653 flat entries).
- Fallback is English, per string.
- CJK spacing: when a value is inserted, a space is added between a wide character and an adjacent ASCII letter or digit.
- The language switches at runtime:
  - the theme carries `lang`, so views re-render;
  - menus are rebuilt;
  - `Format.locale` changes;
  - requests send the new `Accept-Language`;
  - **all streams reconnect** (`ContentView.swift:96-104`).
- Untranslated literals: the "Session" menu title, the "Token" field label, the Binary and Primary labels, agent names.
- Server text arrives already localized for the request's language.

**Menus** (`App/BinaryApp.swift:55-114`) — [mac] build them with the Electron Menu, rebuilt when shortcuts or the language change.
- File:
  - New Session ⌘N (replaces New).
- View:
  - Bigger Text ⌘+
  - Smaller Text ⌘-
  - Default Text Size ⌘0
  - The size items are disabled at the ends of the range.
- Session:
  - Find in Conversation… ⌘F (disabled with no selection or on the new-session screen)
  - Search Sessions ⌘K
  - Previous ⌥⌘↑
  - Next ⌥⌘↓
  - Lower Effort ⌘[ and ⌘←
  - Raise Effort ⌘] and ⌘→
  - Previous Model ⌘↑
  - Next Model ⌘↓
  - Each second key is a second menu item.
- Standard menus: app, Edit, Window, Help, Settings ⌘,.

**Configurable shortcuts** (`Stores/Shortcuts.swift:72-134`)

| Action | Default |
|---|---|
| newSession | ⌘N |
| find | ⌘F |
| searchSessions | ⌘K |
| previousSession | ⌥⌘↑ |
| nextSession | ⌥⌘↓ |
| interrupt | ⌘. (only while busy) |
| lowerEffort | ⌘[, ⌘← (2 keys) |
| raiseEffort | ⌘], ⌘→ (2 keys) |
| previousModel | ⌘↑ (2 keys allowed) |
| nextModel | ⌘↓ (2 keys allowed) |
| toggleSidebar | ⌘B |
| sessionInfo | ⌥⌘I |
| biggerText | ⌘+ |
| smallerText | ⌘- |
| defaultTextSize | ⌘0 |
| previousMatch | ⇧⌘G (find bar only) |
| nextMatch | ⌘G (find bar only) |
| refreshSubagent | ⌘R |

- `shortcuts.json` stores only overrides: `{action: ["opt cmd up", …]}`, with modifiers in the order ctrl opt shift cmd. `[]` means Off.
- Reserved chords:
  - ⌘ with q w h m , c v x z a ` s e;
  - ⌥⌘ with 0–9, h, w;
  - ⇧⌘Z;
  - ⌃⌘F.
- Assigning a chord takes it from its current owner. Reset is refused when another action now owns one of the defaults. Restore Defaults resets all.
- "Use ⌘+arrows as shortcuts" removes every ⌘+arrow binding, or restores the default ones that are free.
- Recorder (`Views/ShortcutsSettings.swift`):
  - Captures before menu accelerators. Any next key ends recording; Esc cancels.
  - A chord needs ⌘ or ⌃. Keys are read on the Latin layout. ⌘= is stored as "+".
  - Messages: reserved, invalid, "used by X" with Replace and Cancel, and the ⌘+arrow warning.
  - "Changed: N".
  - Groups: Session, Effort and Model, View, Conversation.

**Fixed keys**
- ⌘↩: permission Allow, question Submit, Approve Plan, project editor Save.
- Esc: closes sheets.
- ↩: the directory browser's default action.
- Project picker keys, the slash and MCP menu keys, composer ↩ and ⇧↩/⌥↩, the find bar's ↩ and Esc, the effort slider's ← and →, and sidebar ↑ / ↓.

**UserDefaults:** `sidebarWidth` (320), `showSidebar` (true), `inspectorWidth` (0), `usageServer` ("").

---

## (1) binaryd endpoints the client uses

| Method and path | Request | Response | Swift type / caller |
|---|---|---|---|
| GET `/info` | – | ServerInfo `{name, hostname, os, arch, version, claudePath, claudeVersion, home, models[ModelInfo], effortLevels, permissionModes, defaultPermissionMode, usage?, agentUsage?, agents?, githubIssueDetails?}` | `ServerInfo`; `ServerConnection.swift:127`, `SettingsView.swift:392` |
| GET `/events` (SSE) | – | global events (below) | `ServerConnection.swift:141` |
| GET `/usage` | `refresh=1&probe=1` when forced | `{usage\|null, agentUsage?}` | local type; `:163` |
| PUT `/agents/{a}` | `{enabled}` | `{agents}`; 409 | `AgentList` |
| POST `/agents/{a}/refresh` | `{}` | `{agents}` | `AgentList` |
| POST `/agents/check-updates` (also `/agents/{a}/check-update`) | `{}` | `{agents[, agent]}` | `AgentList` |
| POST `/agents/{a}/upgrade` | `{}` | 202 `{agents, agent}`; 400 / 409 | `AgentList` |
| PUT `/layout` | `LayoutUpdate{pinned?, archived?, groupOrder?, projects?, at{}}` | `{layout: SharedLayout}` | `ServerConnection.swift:242` |
| POST `/sessions` | `CreateSessionRequest` | 201 SessionSummary | `:450` |
| PATCH `/sessions/{id}` | `SettingsUpdate{model?, effort?, permissionMode?, title?, tag?}` | `{session, warnings?}` | `UpdateResponse` |
| POST `/sessions/{id}/seen` | `{}` | SessionSummary | `:250` |
| POST `/sessions/{id}/stop` | `{}` | `{ok}` | `:279` |
| POST `/sessions/{id}/tasks/{t}/stop` | `{}` | `{ok}`; 404 | `:284` |
| GET `/sessions/{id}/tasks/{t}/output` | – | `{text, truncated}` | `TaskOutput` |
| POST `/sessions/{id}/takeover` | `{}` | `{session, former?{holder, pid, interrupted}}` | `:296` |
| GET `/sessions/{id}/subagents` | – | `{subagents[SubagentInfo{id, title?, entries?, startedAt?, updatedAt?, prompt?, running?}]}` | `SubagentsResponse` |
| GET `/sessions/{id}/subagents/{ag}/entries` | – | `{entries}` | `EntriesResponse` |
| GET `/sessions/{id}/file` | `path` | raw bytes + MIME; 404 / 413 | `APIClient.file` |
| GET `/sessions/{id}/images/{key}` | – | raw bytes, immutable | `Data` |
| GET `/search` | `q, limit=200` | `{results[ContentHit{id, hits, latest?, snippets[{uuid, role, time?, text}]}]}` | `:415` |
| GET `/commands` | `session=` or `cwd=` | `{commands[SlashCommand{name, description, argumentHint?, aliases?, builtin?}]}` | `CommandsResponse` |
| GET `/sessions/{id}/mcp` | – | `{live, servers[McpServer]}`; 409 | `McpResponse` |
| POST `/sessions/{id}/mcp/{name}/reconnect` | `{}` | `{ok}` | – |
| GET `/fs/dirs` | `path, hidden=1` | `DirListing` | `:361, 458` |
| GET `/fs/recent` | – | `{dirs}` | `:463` |
| GET `/fs/git` | `path` | `GitInfo{isRepo, root?, current?, branches?, dirty?, worktrees?}` | `:441` |
| POST `/fs/mkdir` | `{path}` | 201 `{path}` | `:470` |
| GET `/github/issue` | `repository, number, kind` | GitHub subset; 400 / 502 | `GitHubIssueDetails` |
| GET `/sessions/{id}/events` (SSE) | `tail=60&compress=gzip` + `gen&since`, or `after` | per-session events | `SessionController.swift:122` |
| GET `/sessions/{id}/entries` | `before` or `beforeUuid`, `limit=300` | `{entries, hasMore, gen}` | `EntriesPage` |
| POST `/sessions/{id}/messages` | `{text, images?, steer}` | 202 `{ok, queued?}`; 400 / 409 / 502 | `:398` |
| DELETE `/sessions/{id}/queue/{qid}` | – | `{ok}`; 404 when already sent | `:415` |
| POST `/sessions/{id}/fork` | `{text?, images?}` | 201 SessionSummary | `:432` |
| POST `/sessions/{id}/interrupt` | `{}` | `{ok}`; 409 | `:447` |
| POST `/sessions/{id}/permissions/{req}` | `PermissionDecision` | `{ok}`; 400 / 409 | `:573` |

- Server routes the client never calls: `GET /sessions`, `GET /sessions/{id}`, `GET /layout`, `POST /agents/{a}/upgrade/cancel`, `/healthz`.
- Errors always come back as `{error: "<localized>"}`.

**Global events:**

| type | payload | Swift type |
|---|---|---|
| `sessions` | `{sessions}` | `SessionsEvent` |
| `session` | `{session}` | `SessionEvent` |
| `removed` | `{id}` | `RemovedEvent` |
| `agents` | `{agents[AgentInfo]}` | `AgentList` |
| `models` | `{models}` | local type |
| `usage` | `{usage}` | local type |
| `agentUsage` | `{agent, usage}` | local type |
| `layout` | `{layout}` | local type |

**Session events:**

| type | payload | Swift type |
|---|---|---|
| `snapshot` | `{gen, entries, hasMore, session, partial, permissions}` | `SnapshotEvent` |
| `delta` | `{gen, anchor, anchorSeq, entries, session, partial, permissions}` | `DeltaEvent` |
| `entries` | `{gen, entries}` | `EntriesEvent` |
| `partial` | `{partial\|null}` (`Partial{messageId, index, type, name?, text?, size}`) | `PartialEvent` |
| `session` | `{session}` | `SessionEvent` |
| `permission` | `{permission}` (`PermissionRequest{id, toolName, displayName?, title?, description?, input, suggestions?, blockedPath?, decisionReason?, toolUseId?, createdAt}`) | `PermissionEvent` |
| `permissions` | `{permissions}` | `PermissionsEvent` |
| `permission_resolved` | `{id}` | `PermissionResolvedEvent` |
| `notice` | `{level, text}` | `NoticeEvent` |

**Core types** (`Models/Wire.swift`)
- `SessionSummary`, `:75-160`, fields:
  - `id, title, cwd, project, gitBranch?, entrypoint?`
  - `createdAt, updatedAt, state, live, pid?, activity?, lastSummary?, preview?`
  - `model?, effort?, permissionMode, lastModel?, appliedEffort?, context?{percent, tokens, max}`
  - `tasks?[BackgroundTask], closesAt?, pending, costUsd?, messages, managed, error?`
  - `tag?, parentId?, subagentCount?, worktree?, sshHost?, cwdExists?, mainDir?, seenAt?`
  - `external?{busy, background?, holder}, queued?[{id, text?, images?, at?}]`
  - `agent?, agentSource?, requiresHandoff?, agentOptions?`
- Derived on `SessionSummary`: `status`, `shownState`, `statusText`, `nativeID`, `resumeCommand`, `isUnseen`, `busyTasks`, `agentTasks`.
- `Entry` / `Block`: see C11 and E1.
- `WireDate`: ISO with or without fractions; fractions are trimmed to milliseconds. **An unparseable date decodes as 1970.**
- `JSONValue.pretty`: sorted keys.

## (2) Local files

Base directory `$BINARY_CLIENT_DIR`, else `~/Library/Application Support/Binary/`. Writes are atomic.

| File | Shape | Notes |
|---|---|---|
| `servers.json` (0600) | `[{id, name, url, token}]` | – |
| `appearance.json` | `{fontSize, inspector, language, mode, style}` | – |
| `shortcuts.json` | `{action: [chord text]}` | overrides only |
| `sidebar.json` | see WP-D persistence | – |
| `drafts.json` (0600) | `{"<server>/<session>" \| "new-session": text}` | – |
| `projects.json` | `[Project]` | ISO dates |
| `new-session.json` | `{last?, folders{"uuid\|folder": StartConfig}, hidden[]}` | – |
| `projects-sync.json` | `{uuid: ms}` | – |
| `cache/<server>/sessions.json` (0600) | `[SessionSummary]` | directory 0700 |
| `cache/<server>/transcripts/<session>.json` (0600) | `CachedTranscript` | – |
| `cache/<server>/images/<session>-<key>` (0600) | raw bytes | – |

Also:
- UserDefaults: `sidebarWidth`, `showSidebar`, `inspectorWidth`, `usageServer`.
- Read-only: `$BINARY_HOME/server.json` (or `~/.binary/server.json`).
- External command: `gh auth token`.

## (3) Suggested work packages

**Skeleton (prerequisite for everything below).** Window shell and columns; the API client (headers, errors, SSE with a 45 s idle timeout and gzip); ServerStore and ServerConnection (B1–B16); the Navigation store; a plain session list; a basic transcript (rows from TranscriptBuilder, stick to bottom); a basic composer (send only); the theme as CSS variables; `tr()`; the client-dir file helpers.

| WP | Scope | Depends on |
|---|---|---|
| **1. Theme, components, i18n, settings window** | WP-J except menus and shortcuts: tokens for both styles, mode and size, fonts, components, icon set, agent SVGs, zh-Hans loading and the spacing rule, language switch with reconnect, the Appearance and Servers tabs (cache row as a stub) | skeleton |
| **2. Menus, shortcuts, notifications, lifecycle** | WP-A, the menus and the ShortcutStore, recorder and Shortcuts tab from WP-J, Dock badge, single instance, closing the last window | skeleton; step and find actions only fire events that WP 5, 6 and 7 consume |
| **3. Sidebar** | all of WP-D, including layout sync for pins, archive and group order, plus mirrors | skeleton; uses Format and StatusDot from WP 5 (a shared helpers file, so build those first or stub them) |
| **4. Cache, resume, offline** | all of WP-C: LocalCache, snapshot/delta/entries, paging, saved-copy hint, reconnect | skeleton |
| **5. Transcript engine and rows** | WP-E plus the row kinds from WP-F (user, thinking, partial, activity, system, task notification, result), the image viewer, and shared Format, StatusDot and PulseRing | skeleton; WP 4 for paging (can stub) |
| **6. Tool cards, Markdown, file preview, GitHub** | the rest of WP-F: the per-tool table, diff, TodoList, question summary, subagent link, Markdown parser and renderer, link routing, the file-preview protocol, GitHub detection, fetch and hover card | WP 5 (row host) |
| **7. Composer, controls, permissions** | all of WP-G: drafts, attachments, slash and MCP, send/queue/steer/fork, banners and bars, permission, question and plan cards, header title menu, mode, model and effort, ladder HUD | skeleton; WP 2 for the step and interrupt shortcuts (can stub) |
| **8. Inspector, subagents, tasks, usage** | all of WP-H | WP 5 (subagent transcript reuses the engine); WP 6 for the GitHub card |
| **9. New session, projects, agents** | all of WP-I: new-session screen, ProjectStore and its sync, picker, editor, directory browser, AgentPicker and AgentSettings | WP 7 (reuses the composer input, attachments and controls); WP 1 for the Settings Agents tab slot |

Packages 1–4 can start in parallel right after the skeleton. 5 can start then too, and 6 follows 5. 7 runs in parallel with 5 and 6. 8 needs 5. 9 needs 7.

The shared helpers in `Format.swift`, `Components.swift` and the icon map should land first, inside WP 1 or WP 5, to avoid duplicate work.
