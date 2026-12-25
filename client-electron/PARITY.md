# Parity checklist for the Electron port

> The native macOS app's Swift sources this checklist cites (`client/Sources/Binary`,
> `client/Resources/Info.plist`, `client/scripts/build-app.sh`, …) were removed on
> 2026-12-21, when this Electron app became Binary.app. Read them at commit `06549ec`
> (`git show 06549ec:client/Sources/Binary/<path>`).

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
- Status of the port (acceptance pass, 2026-12-21), in front of each item: `done`, `diff` (done differently), `partial`, `missing`, `n/a`. Anything not plainly done has a **Port:** note saying how it differs and why.

---

## 0. Decide these first (the docs and the code disagree, or the code looks buggy)

1. `done` **Dead sidebar code.** `SidebarBuilder.merge` (`Stores/SidebarModel.swift:493`) always merges, so these never appear:
   - `done` the per-server "Pinned", groups and "Ungrouped" labels;
   - `done` their drop handlers (`Views/SidebarView.swift:443-477, 858, 924-951`; `SectionLabel` at `SidebarRows.swift:124`).

   README:213 says you can "drag it to Ungrouped to remove it". The working way is the context menu's **Remove from Group**.
2. `done` **Cross-server batch drag looks buggy.** The payload tags every id with the dragged row's server (`SidebarView.swift:610`). The port should carry `{server, session}` for each item.
3. `done` **README is stale on several points.**
   - `done` It describes a "waveform" menu. The code shows `line.3.horizontal.decrease`.
   - `done` Activity View is a clock toggle in the filter bar (`Agents.swift:118`), not under Show and Sort.
   - `done` ⌘F only finds in the conversation; ⌘K is session search.
   - `done` It mentions a "Load earlier messages" button. The code loads older pages automatically near the top.
   - `done` It describes a two-step server-then-project picker. The picker covers one server; the server is a separate menu in the control bar.
   - `done` It says ⌘↩ creates a session in the new-session screen. The code only sends on ↩.
   - `done` DESIGN:209 says a status filter flattens the list. The code keeps the grouped layout (`SidebarModel.swift:357`).
4. `n/a` **NativeTranscript (`BINARY_TRANSCRIPT=native`) is experimental.** Port from `TableTranscript` plus the SwiftUI row views.
   - *Port:* Port is built from TableTranscript + row views (renderer/transcript); no native-transcript mode
5. `diff` **The Dock badge can go stale.** It only updates on per-session state or pending changes, not on a full `sessions` list, on `removed`, or at launch (`App/BinaryApp.swift:184-187`).
   - *Port:* Port fixes it: badge follows full lists, removals and the saved list at launch (main/session-watch.ts)
6. `done` **Smaller inconsistencies:**
   - `done` Links inside Markdown quotes and tables skip the file-link router.
   - `done` An archived child still nests under a parent that isn't archived.
   - `done` Several ⌘↩ buttons are live at once when permission cards stack.
   - `done` In the directory browser, the selection may be lost after New Folder because of a race.

---

## WP-A. App shell, windows, lifecycle, notifications

| # | Behavior | Where | API / persistence | Rules / [mac] |
|---|---|---|---|---|
| `diff` A1 | App stores (servers, navigation, appearance, organizer, projects) are created once per app, not per window. Streams keep running with no window open. | `App/BinaryApp.swift:16-20` | – | – **Port:** Servers/connections/streams live once in the net process (run with no window); organizer, projects, navigation are per-renderer, main window only; lastSelection kept in main |
| `diff` A2 | Main window `WindowGroup("Binary", id:"main")` showing `ContentView` | `BinaryApp.swift:26-41` | – | Minimum size is 1040×560 with the inspector and 760×560 without (`InspectorLayout`, `Views/SessionInspector.swift:440`). There is no default size; frame restoration is the system default. There is no New Window item. **Port:** Min 1040x560 / 760x560 by inspector setting (window-state.ts); default 1280x820 and own frame restore in window.json; no New Window item |
| `diff` A3 | On appear: `appearance.apply()`, `Notifier.attach`, `organizer.sync`, `projects.sync`, `DebugHooks.run` | `BinaryApp.swift:34-40` | – | – **Port:** Appearance owned by main (installed at ready); notifier runs in main from launch; organizer/projects sync in renderer init; debug hooks via BINARY_ELECTRON_E2E driver |
| `diff` A4 | Settings scene (⌘,) | `BinaryApp.swift:43-49` | – | [mac] Choose a separate window or a modal. **Port:** Separate 700x600 non-resizable Settings window (settings-window.ts), Cmd+, brings the same one forward |
| `diff` A5 | Launch sets the `.regular` activation policy and activates the app | `AppDelegate` `BinaryApp.swift:116-134` | – | When `BINARY_SNAPSHOT` is set, it uses the `.accessory` policy (debug only). **Port:** Electron apps are regular by default; window.show() activates; BINARY_ELECTRON_BACKGROUND=1 uses accessory (test analogue of BINARY_SNAPSHOT) |
| `done` A6 | Quit flushes `LocalCache.flushAll()` and `ComposerDrafts.save()` | same | cache, `drafts.json` | Writes that are waiting on a debounce must not be lost. |
| `done` A7 | Closing the last window keeps the app running; clicking the Dock icon reopens a window | system default | – | [mac] Handle `window-all-closed` and `activate`. Add a single-instance lock; macOS gets one from LaunchServices and the code has none. |
| `diff` A8 | No URL schemes, deep links, `onOpenURL` or Services | `client/Resources/Info.plist` | – | Nothing to port. Bundle id `dev.binary.client`, macOS 14 or later. ATS allows arbitrary loads, so plain-HTTP servers must work. **Port:** No URL schemes; bundle id dev.binary.client, the native app's (the Electron app replaced it); no LSMinimumSystemVersion 14 set (Electron default); plain HTTP works (Node fetch, no ATS) |
| `diff` A9 | Notifications: posted only from a `.app` bundle, only when the app is inactive, and only for a session already known (`old != nil`). First match wins: (1) pending went up gives "Needs approval", body `activity ?? title`; (2) was busy, now idle and still live gives "Finished", body `lastSummary ?? preview ?? title`; (3) newly in error gives "Error", body `error ?? title`. | `Notifier` `BinaryApp.swift:136-202` | Triggered by `ServerConnection.upsert` when `state` or `pending` changes (`Stores/ServerConnection.swift:224-232`) | Title is `"<kind> · <session title>"`; subtitle is `"<server> · <project>"`; default sound. The identifier is `"<sessionId>-<kind>"`, so a repeat replaces the earlier one. `userInfo` is `{server, session}`. Clicking activates the app and sets `nav.selection` directly. In the foreground it shows banner and sound. [mac] **Port:** Rules, title/subtitle, id "<session>-<tr(kind)>", click->select ported (notifier.ts, session-watch.ts); posts without a bundle too; non-mac subtitle in body; clicks after relaunch not handled |
| `done` A10 | Dock badge is the sum of `pending` over all connections, or empty when zero | `BinaryApp.swift:184-187` | – | [mac] Use `app.dock.setBadge` and pick equivalents for Windows and Linux. See §0.5. |
| `diff` A11 | Environment variables: `BINARY_CLIENT_DIR` (client data directory), `BINARY_HOME` (where the local binaryd's `server.json` lives), `BINARY_BENCH_SCENARIO` (runs a benchmark app instead) | `Views/Theme.swift:245-264`, `Stores/ServerStore.swift:117`, `BinaryApp.swift:5-12` | – | – **Port:** BINARY_ELECTRON_DIR replaces BINARY_CLIENT_DIR (never shares the Swift folder); BINARY_HOME same; bench is a separate entry (bench/run.mjs) |
| `diff` A12 | Debug hooks exist but are not user features. They are driven by about 35 `BINARY_*` variables for select, snapshot, clicks, keys, attach, send text, effort panel, project picker, scroll bench and so on, plus `Bench/*`. | `App/DebugHooks.swift`, `Bench/` | – | Listed only so they are known. **Port:** Test hooks via BINARY_ELECTRON_E2E driver + window.__binary*, gated by hardening.ts testHooksAllowed (off in packaged app unless E2E/DEBUG) |

## WP-B. Servers, connections, API client, streams

| # | Behavior | Where | API / persistence | Rules |
|---|---|---|---|---|
| `diff` B1 | Server config `{id: UUID, name, url, token}` | `Stores/ServerStore.swift:4-9` | `servers.json` (array, pretty, sorted keys, atomic, mode 0600) | **The token is stored in plaintext.** [mac/Electron] Decide between a 0600 file and `safeStorage`. **Port:** servers.json 0600 atomic, pretty; plaintext token in 0600 file (no safeStorage); extra key `local`; keys not sorted |
| `done` B2 | First launch with no servers: import `$BINARY_HOME/server.json` or `~/.binary/server.json` as "This Mac" | `localServerConfig` `ServerStore.swift:114-131` | reads `{listen?, token, tlsCert?}` | `listen` defaults to `127.0.0.1:7350`. `0.0.0.0:p` and `:p` become `127.0.0.1:p`. The scheme is https if `tlsCert` is non-empty. Self-signed certificates are not trusted by any custom code (ambiguous). The same function backs Welcome "Detect Local Server" and Settings "Import This Mac's binaryd Config". |
| `diff` B3 | Add, update, remove, reorder servers; the list order is the display order | `ServerStore.swift:65-89` | `servers.json` | Update stops the old connection and reconnects. **Port:** add/update/move/remove in servers.ts; NetCore.configure reconnects only when url or token changed (a rename just renames) |
| `done` B4 | URL building and errors | `APIClient.swift:16-60` | – | `baseURL + "api/v1" + path`, so a base path prefix is kept. Query keys are sorted. REST timeout 30 s. A non-2xx response becomes `APIError(body.error ?? status text, status)`. A URL with no scheme sets status `offline("Invalid URL")`. |
| `done` B5 | SSE parser | `APIClient.swift:104-128` | – | Requires HTTP 200; 401 shows "Invalid token". Only `data: ` lines are read; **the event type is the JSON `type` field**. Single-line JSON only. A server close ends with "Connection closed". The idle timeout is 45 s (the server pings every 15 s). Gzip comes from `compress=gzip` plus `Accept-Encoding`. [Electron] `EventSource` can't send headers; the server also accepts `?token=`. Chromium `fetch` decodes gzip, Node `http` does not. |
| `diff` B6 | Connection loop: `GET /info`, then a 300 s usage poll, then `GET /events` | `ServerConnection.start` `:120-154` | – | Status is `connecting`, `online` or `offline(msg)`. Backoff is 1, 2, 4, 8, then 15 s maximum. Retries don't show `.connecting`. The backoff resets after `/info` succeeds. **Port:** /info, 300 s usage poll, /events; backoff 1..15 s silent retries; backoff resets on first event of /events, not on /info (documented) |
| `done` B7 | `reconnect()` | `:175-179` | – | Used by the server header's Reconnect and by a UI language change (`ContentView.reconnectForLanguage` `:96-104`, which also restarts the open session controller). |
| `diff` B8 | Global events. On connect the server sends `sessions`, then `agents`, `layout`, `models`. Live events: `session`, `removed`, `sessions` (full list when there are more than 50 changes or the agent list refreshed), `agents`, `models`, `usage`, `agentUsage`, `layout`. | `ServerConnection.handle` `:189-221`; `server/src/manager.ts:1404-1419, 1565-1577` | – | The server flushes changes every 200 ms. There is no resume: every reconnect sends the full list again. Unknown types are ignored. `upsert` skips a summary that hasn't changed. **Port:** All global types forwarded and replayed to late windows; unknown types forwarded and ignored by renderer; no equal-summary skip (each update costs an O(log n) re-place) |
| `done` B9 | Sidebar list cached at init, so the last list shows while connecting | `:102-111` | `cache/<server>/sessions.json` | – |
| `done` B10 | `displayName` is the config name, else `info.name`, else the URL. `isLocal` means the host is 127.0.0.1, localhost or ::1. | `:116-118, 272-275` | – | `isLocal` controls the Finder and default-app actions. |
| `done` B11 | Mark seen. `MarksSeen` waits 1.5 s after the row or session becomes visible while the app is active and the session is unseen. | `Views/Components.swift:710-718`, `ServerConnection.markSeen` `:248-255` | `POST /sessions/{id}/seen` returns a Summary | Only `seenAt` is applied from the response. The timer restarts when `updatedAt` or `seenAt` changes. |
| `done` B12 | View-only check. `isViewOnly` is true for `sshHost`, `cwdExists == false`, or a folder known missing. `checkFolder` probes once. | `:351-370` | `GET /fs/dirs?path=cwd` | The folder is marked missing only on a 400 or 404 whose message contains ENOENT, "not exist" or "no such file". |
| `done` B13 | Images: memory cache (cost in bytes), then disk, then network. A 404 is remembered for the life of the process. | `:382-402` | `GET /sessions/{id}/images/{key}` (immutable) | – |
| `diff` B14 | Effort fallback when the server gives none: `[low, medium, high, xhigh, max]` | `:475-477` | – | – **Port:** No fallback: [] when no info (no effort button). Matches Swift's actual path (SessionController.effortLevels ?? []); ServerConnection.effortLevels(for:) is dead code |
| `done` B15 | Multiple servers: one `ServerConnection` each. Sessions are addressed by `SessionRef{server, session, agent?}`. | `ServerStore.swift:12-19` | – | Merging happens only in the sidebar (WP-D). |
| `done` B16 | Status codes the client branches on | various | – | 401: invalid token. 404 or 405: feature missing on an older server (subagents, fork, takeover, search returns `[]`). 409 on send: folder missing for Claude. 404 on the session stream: "Session not found". |

## WP-C. Local cache, session stream state machine, offline

| # | Behavior | Where | API / persistence | Rules |
|---|---|---|---|---|
| `done` C1 | Cache root `<clientDir>/cache/<serverUUID>/` | `Stores/LocalCache.swift` | Directories 0700, files 0600 | File names: anything other than `[A-Za-z0-9_-]` becomes `_`. |
| `done` C2 | Transcript cache | `:5-32, 89-96` | `transcripts/<session>.json` holding `CachedTranscript{gen, lastSeq, hasMore, entries[Entry], seqsMatchGen?, referenceHistory?{before?, references[]}}` | Memory keeps 30 transcripts per server (LRU) with 600 entries each; disk keeps 200 entries. Trimming sets `hasMore = true` and folds the GitHub refs of dropped rows into `referenceHistory`. Disk writes are debounced 2 s; `stop()` flushes. Reads touch the mtime, which drives LRU. The cache is saved only once a server `gen` is known. |
| `done` C3 | Session list cache | `:112-121` | `sessions.json` holding `[SessionSummary]` with fractional ISO dates | Debounced 5 s per server. |
| `done` C4 | Image cache | `:133-141` | `images/<session>-<key>` raw bytes | Never stale. |
| `diff` C5 | Size cap and trim | `:219-233` | – | 200 MB total, trimmed to 90% by oldest mtime. Trim runs at most once a minute, first 10 s after launch. Settings shows the size and has Clear Cache (`:146-158`). **Port:** 200 MB, to 90% by mtime, at most once a minute; first trim 10 s after launch but a write before then can trim earlier; Settings size + Clear Cache |
| `done` C6 | Open order: in-memory copy in the first frame, else the disk copy. `refreshing = true` until the server answers. | `Stores/SessionController.swift:99-176` | – | UI: the `SavedCopyHint` capsule shows "Updating…" with a spinner, or "Offline · saved copy". |
| `done` C7 | Session stream `GET /sessions/{id}/events?tail=60&compress=gzip`, plus `gen&since=lastSeq`, or `after=<up to 5 newest user/assistant uuids>` | `SessionController.start` | – | The server answers with `session`+`entries`+`partial`+`permissions` when `gen` matches, else a `delta` if the anchor is found within `tail`, else a `snapshot` (`server/src/session.ts:503-554`). Backoff is 1, 2, 4, 8, then 10 s maximum, reset on every event. 404 shows "Session not found" and stops. If a Codex or Antigravity session fails before its first load: "Could not load history. Check the agent on this server." `connected = false` drives the toolbar `wifi.exclamationmark` icon. |
| `diff` C8 | Event handling: `snapshot` replaces everything. `delta` keeps entries up to the anchor and appends; if the anchor is unknown it replaces and sets `hasMore`. `entries` is dropped when `gen` differs and appends only `seq > lastSeq`. `partial`; `session` (also upserts to the sidebar); `permission` (deduped by id); `permissions` (replaces); `permission_resolved`; `notice{level, text}`. | `handle` `:197-288` | – | Snapshots are decoded off the main thread. `olderBySeq` / `seqsMatchGen` decide whether cached seqs can be used for paging. Ambiguous: an `entries` event with a mismatched `gen` is dropped silently. **Port:** Rules match; a delta whose anchor is known but whose saved rows after it differ is sent as `replace` and rebuilt as a reset (scroll jumps to end, open cards close) instead of truncate+append |
| `done` C9 | Older pages `GET /sessions/{id}/entries?before=<seq>&limit=300`, or `beforeUuid=` when the oldest rows came from a cache of another generation | `loadOlder` `:346-366` | returns `{entries, hasMore, gen}` | A page with a different `gen` is ignored. An empty page sets `hasMore = false`. |
| `done` C10 | Optimistic outgoing rows | `settleOutgoing` `:308-320` | – | An outgoing row is dropped when a new user row (not in its `before` set) has the same trimmed text; otherwise the oldest row already marked sent is dropped. |
| `done` C11 | `TranscriptBuilder.items`: user entry becomes one row (text blocks joined with `\n\n`, plus images). Each assistant block is its own row with id `uuid-i`. A `tool_result` attaches to its `tool_use` by id. An orphan result in a user entry becomes a "Tool result" row; in an assistant entry it is dropped. System and result entries are one row each. | `:580-637` | – | Jump-to-message matches `id == uuid || id.hasPrefix(uuid + "-")`. |

## WP-D. Session list (sidebar)

**Layout**
- `done` Plain columns, not a split view and not vibrancy (`Views/ContentView.swift:13-34`).
- `partial` Sidebar width defaults to 320 and ranges 240–520 (`@AppStorage sidebarWidth`). `showSidebar` toggles with ⌘B (animated, ease-out 0.15 s).
  - *Port:* 320 default, 240-520 clamp, localStorage sidebarWidth/showSidebar, Cmd-B action all done; the toggle is not animated (no 0.15 s ease-out; grid columns switch at once)
- `diff` Detail column minimum 420.
  - *Port:* The sidebar gives way (down to 240) so the detail keeps 420; Swift raises the window minimum instead. With the inspector wider than ~378 at a 1040 window the inspector is cut off.
- `done` `ColumnDivider` (`Views/ColumnDivider.swift`): a 1 pt line with a 9 pt grip, resize cursor, no double-click reset. [mac] cursor.
- `done` Detail precedence: draft, subagent, session, Welcome (no servers), EmptyDetail.
- `done` Sidebar stack from top: top bar, `AgentFilterBar`, list, `UsageFooter`, `NoticeBar` (auto-dismisses after 6 s).
- `diff` The list is an eager stack. The comment warns that a lazy stack re-lays out under the pointer; if virtualizing, keep row identity stable.
  - *Port:* Virtualized: pooled absolutely placed rows rewritten by signature (list-view.ts), only rows in view plus 240px overscan; hover is CSS, so no relayout under the pointer
- `diff` [mac] Scrollbars are forced to slim overlay style.
  - *Port:* kit.css:223 styles a slim 10px webkit scrollbar on every platform; it is not overlay style and takes layout width

**Build rules** (`Stores/SidebarModel.swift`, `SidebarBuilder`)
- `done` **Facet counts:** the agent counts respect the status selection, and the status counts respect the agent selection.
- `done` **Flat mode** (Activity View or a non-empty query): sorted, archived sessions included, no Recent window.
- `done` **Archived filter:** a flat list of archived sessions.
- `done` **Grouped mode** (Recent, Follow-up, All):
  - `done` Archived sessions are hidden unless `pending > 0`.
  - `done` Follow-up drops sessions whose title is done, unless `keepUnseenInFollowUp` is on and the session is unseen.
  - `done` `isRecent` is true for pinned, live, not idle, `pending > 0`, updated within 3 days, or an open `[status]` title. The rest count as "older".
- `done` **Nesting:**
  - `done` A child's parent is `parentId`, or a parent link recovered from a hidden mirror.
  - `done` A child is independent (not nested) if it is pinned, in a different group, or in a different project folder under project grouping.
  - `done` Ancestor walks stop on cycles. Depth is capped at 4 levels.
  - `diff` Children are not filtered by the Recent window or by archive state.
    - *Port:* Recent window not applied to children (as Swift); archived children are hidden (treeOk), porting the intent of section 0.6 rather than Swift's behavior
- `done` **Project folder:** `mainDir ?? cwd`.
  - `done` Paths under `/.claude/worktrees/` or `/.binary/worktrees/` are cut back to the repository root.
  - `done` Scratch folders become "Scratch": `/tmp`, `/private/tmp`, `/var/folders`, `/private/var/folders`, and `…/Claude/scratch-workspaces/`.
  - `done` An empty folder shows "No Folder".
  - `done` Name clashes show `parent/name` (`:33-79, 470-491`).
- `done` **Merge across servers** (`:493-511`):
  - `done` Pinned rows merge.
  - `done` Groups merge **by name**. Order is the saved `groupOrder`, then other groups in use, sorted with `localizedStandardCompare`.
  - `done` A server section holds only rows that are neither grouped nor pinned.
- `done` **Sorts** (`:522-545`):
  - `done` updated: rows updated within 45 s float to the top, ordered by when they *became* recent (`justNowSince` memo) so busy rows don't swap; ties break on id.
  - `done` created: then the updated rule.
  - `done` title: `localizedStandardCompare`.
  - `done` project: by `cwd`.
- `done` **Mirrors** (`MirrorIndex` `:231-288`), only when more than one server is online:
  - `done` A view-only copy listed on another online server is hidden and redirected to the live copy, or to the non-mirror copy for desktop SSH mirrors.
  - `done` The "N copies hidden · Show" row and the `showMirrors` toggle reveal them.
  - `done` Selecting a hidden copy redirects.
- `done` **`visibleOrder`** (`:614-647`) drives arrow keys and ⇧-click ranges.

**Structure**
- `done` Pinned header (fold persisted).
- `done` Merged group headers: folder icon, count, hover "+" to start a session in the group, chevron. An empty group shows the placeholder "Drag sessions here, or use Move to Group in the context menu".
- `done` Per-server header:
  - `done` 7 pt status dot (online green, connecting yellow, offline red) and the offline message.
  - `done` When folded: the count, minus hidden mirrors, and the running count with a pulsing dot.
  - `done` An "N pending" chip that toggles the `[waiting]` status filter and clears the query and agent filter.
  - `done` An ellipsis menu shown on hover.
  - `done` Tooltip: URL, `hostname · os/arch · claude ver · binaryd ver`.
  - `done` ⌥-click folds every other server.
- `done` Project sections are indented below their server. With starred folders, the remaining projects appear in a collapsed "Other Projects" section.
- `done` Ungrouped rows.
- `done` `OlderSessionsLine` ("N older hidden · Show more"), per server, not saved.
- `done` `HiddenMirrorsLine`.
- `done` Server tags on rows only in merged areas, and only when more than one server is visible.

**Session row** (`Views/SidebarRows.swift:348-518`)
- `done` Contents, left to right:
  - `done` indent;
  - `done` disclosure chevron;
  - `diff` `AgentIcon` (18 pt), tinted by session state;
    - *Port:* Glyph drawn at 16px in an 18px box (Swift AgentIcon default 17 in an 18 frame).
  - `done` `StatusChip` for a `[status]` / `【status】` title prefix (TitleStatus, 1–80 chars, cut to 17 + "…" when longer than 18);
  - `done` the title subject;
  - `done` pin, archive and view-only (`network` / `eye`) icons;
  - `done` server tag;
  - `done` status slot, first match: pending `CountBadge` (with children's pending added when collapsed); unseen-done dot; handoff icon (`pause.circle` or `clock.arrow.circlepath`); `StatusDot` when there is no agent icon;
  - `done` `Format.relative(short:)` in monospaced digits.
- `done` Weights: semibold when unseen and done; medium when selected.
- `done` Heights: minimum 30 (nested 26).
- `done` Backgrounds: selection, batch (selection at 0.6), hover.
- `done` A multi-line tooltip.
- `diff` Tree connectors (`TreeMetrics`): titleX 46, step 24, "╰" / "├" in `borderStrong`.
  - *Port:* TITLE_X 46, STEP 24, border-strong lines; the joint is drawn at a fixed 13px midline, so on taller nested rows (larger text sizes) it sits above center

**Other rows**
- `done` `SubagentRow`: `person.2` icon, running dot, context menu "Copy Subagent ID".
- `done` `SnippetRow` (content hits): at most 2 per session, query words in bold, clicking jumps to the message.

`done` **SessionActivity** (`:115-162`), first match wins: `pending > 0` waiting; handoff from Binary interrupted; other handoff history; running or external running; starting; waiting; error; idle with background work background; idle and live liveIdle; idle.

**Search**
- `done` The field placeholder is hidden while an IME composes. Esc clears and blurs. An × clears. ⌘K focuses the field.
- `done` Local match: substring on title, cwd, provider, preview and group; prefix on id or nativeID.
- `done` Content search (`Stores/ContentSearch.swift`):
  - `done` Needs at least 2 characters, or any one non-ASCII character.
  - `done` 250 ms debounce, then `GET /search?q=&limit=200` to the selected server or all online servers in parallel. A 404 or any error gives `[]`.
  - `done` Stale results are dropped.
  - `done` Effectively Claude only.

**Server switcher and sidebar settings**
- `done` Choose All servers or one server. The selection scopes the list, search, counts and new sessions. Existing connections and the open conversation stay intact.
- `done` Sidebar toolbar actions open New Group and Settings → Sidebar.
- `done` Settings → Sidebar controls project grouping, external history, mirrored copies, status tags, agent icons and unseen sessions in Follow-up.
- `done` Settings → Servers controls persistent server visibility. At least one server stays visible.

**Filter bar** (`Agents.swift:70-200`)
- `done` Activity View toggle.
- `done` Quick status chips: running, liveIdle, background, waiting. They toggle independently.
- `diff` The Filter and Sort menu combines Recent / Follow-up / All / Archived, agent, status and sort. Choosing a list or sort exits Activity View.
  - *Port:* Agent picker with counts and 9 status toggles with counts; menu items carry no status symbols (Swift Label systemImage)
- `done` A summary row for non-quick statuses.
- `done` The agent and status filters are not persisted. Changing either clears the batch.

**Activity View**
- `done` Merges every server's rows, sorted by updated, then server UUID.
- `done` Archived rows are excluded unless a query or status filter is on.
- `done` No expansion.
- `done` Grouped into Today, Yesterday, Last 7 days, Last 30 days and Older on the local calendar; empty ranges are skipped.
- `done` Refreshes at day change and on time-zone change. [mac] Replace the `NSCalendarDayChanged` notification with a timer.

**Selection and keyboard**
- `done` ⌘-click toggles a session in the batch, seeding it with the current selection. The open session does not change.
- `done` ⇧-click selects a range over `visibleOrder`.
- `done` A plain click clears the batch.
- `done` Double-click renames, unless ⌘ or ⇧ is held.
- `done` ↑ / ↓ step when the list has focus (no focus ring). ⌥⌘↑ / ⌥⌘↓ step globally (`Navigation.step`). Stepping clamps at both ends; with no selection, ↓ goes to the first row and ↑ to the last.
- `diff` Reveal on external selection: opens the folds, then scrolls after 0.25 s (0.05 s if nothing had to open); nested rows scroll in two steps.
  - *Port:* Same 0.25 s / 0.05 s delays, but one scroll: the row's offset comes from the model even before it is mounted, so nested rows need no second step
- `done` [mac] Modifier keys are read from `NSEvent.modifierFlags`; decide the Ctrl mapping on other platforms.

**Context menus** (`sessionMenu` `:788-855`)
- `done` On a session row, applying to the batch:
  - `done` a disabled "N sessions selected" header;
  - `done` Pin / Unpin (pinning removes archived);
  - `done` Move to Group ▸ (checkmarks, New Group…);
  - `done` Remove from Group;
  - `done` Archive / Unarchive (archiving stops live processes and unpins, **with no confirmation**).
- `done` Multi only: Stop N Processes, Clear Selection.
- `done` Single only:
  - `done` Rename…
  - `done` New Child Session
  - `done` Copy Session ID (nativeID)
  - `done` Copy Resume Command
  - `done` Copy Working Directory
  - `diff` Show in Finder (local servers only) [mac]
    - *Port:* Local servers only; shell.showItemInFolder reveals the folder in its parent instead of opening it (Swift selectFile rootedAt cwd)
  - `done` Take Over and Interrupt (when `external.working`)
  - `done` Stop Process (when live)
- `done` Group header: New Session in Group, Rename Group…, Move Up / Move Down, New Group…, Expand / Collapse, Ungroup.
- `done` Pinned header: Expand / Collapse.
- `done` Server header: Expand / Collapse, Collapse Others and Expand All, Reconnect, New Group…, Hide from Sidebar.
- `done` Project header:
  - `done` New Session in Project
  - `done` Star / Unstar
  - `done` Edit Project… or Save as Project…
  - `done` Copy Path
  - `done` Show in Finder [mac]
  - `done` Expand / Collapse
  - `done` Archive Project's Sessions (no confirmation; shows a notice)
  - `done` Delete Saved Project… (confirmation)

**Prompts** (`NamePrompt` `:977-1020`; [mac] alerts with text fields)
- `done` Rename Session sends `PATCH {title}`.
- `done` New Group.
- `done` Rename Group: PATCHes `{tag}` on every member on every server.
- `diff` Ungroup: PATCHes `{tag: ""}` on every server.
  - *Port:* Stops at the first failing server and keeps the group in the order then; Swift dissolves per server and removes the group from the order regardless
- `done` `setGroup` PATCHes one id at a time and throws "server doesn't support groups" when the echoed tag differs.

**Drag and drop**
- `diff` Payloads are strings: `binary-sessions\n<server>\n<ids>` and `binary-group\n<server>\n<name>`. [Electron] Use custom MIME types; hover-time payload reading is not possible.
  - *Port:* Electron decision: JSON [{server,session}] under application/x-binary-sessions, {name} under application/x-binary-group; hover uses a module-level drag record (fixes 0.2)
- `done` Sessions can be dropped on the Pinned header or a pinned row (pins them), or on a group header, row or placeholder (moves them in and unpins them).
- `done` Group headers reorder each other: dragged down lands after the target, dragged up lands before.
- `done` Drag previews: a capsule with "title" or "N sessions"; a folder label for groups.
- `done` Hover feedback: every row in the target zone tints `selection` at 0.45; the header shows a fill and a 1.5 pt focus border; a group reorder shows a 2.5 pt insertion line.

**Persistence**
- `done` `sidebar.json` keys: `sort`, `filter`, `activityView`, `grouping`, `showMirrors`, `hideExternalHistory`, `showStatusTags`, `showAgentIcons`, `keepUnseenInFollowUp`, `hiddenServers`, `groupOrder`, `groupOrderAt`, `collapsedGroups`, `pinnedCollapsed`, `collapsedProjects` (`"<uuid>|<folder>"`), `openOtherProjects`, and `servers{uuid:{pinned, archived, pinnedAt, archivedAt, groups, collapsed, expanded, sectionCollapsed}}`. Legacy migration: when `groupOrder` is missing, the per-server lists are unioned.
- `done` Layout sync (`SessionOrganizer.swift:217-238, 391-472`):
  - `done` `pinned`, `archived` and `groupOrder` sync through `PUT /layout {field…, at:{field: ms}}` and the `layout` event.
  - `done` A local stamp is `max(now, known + 1)`. A newer value wins. The first sync unions local and remote. `groupOrder` is pushed to every server that holds an older copy.

## WP-E. Transcript container, find, jump

| # | Behavior | Where | Rules |
|---|---|---|---|
| `done` E1 | Row order: loading (when `hasMore`), empty ("No messages yet"), items, outgoing, then partial or activity | `Views/TranscriptView.swift:108-121`, `Views/TableTranscript.swift:17-42` | – |
| `done` E2 | Spacing | `TableTranscript.swift:308-327` | 22 above the first row, 23 below the last. Two consecutive "quiet" rows (tool or thinking) sit 2 apart; otherwise `16 × min(scale, 1.2)`. The content column is `min(width, readingWidth) − 2 × gutter(28)`, at least 100, centered. |
| `done` E3 | Stick to bottom | `TableTranscriptModel.atBottom` `:68-82, 236-243, 389-395` | "At the bottom" means within 40 pt. Any change while at the bottom scrolls to the end, including viewport height changes from the composer or approval cards. The view starts at the end. |
| `diff` E4 | Keep the reader's place | `keepingPlace` `:389-420` | Anchor on the first visible row that was already drawn and isn't changing. This applies to prepends, re-measuring, resizes and open/close. **Port:** Anchor is the row at the top offset (above a toggled row), not specifically a row already drawn and unchanged |
| `diff` E5 | Never show a row at a guessed height | `settleRows`, `measureAhead` `:529-603` | Measure ±160 pt before display. Pre-measure 1.5 screens ahead and 0.5 behind. Estimates are listed in the slice. [Electron] Needs a virtualizer with prepend anchoring. **Port:** Rows mount and are measured in the same frame before paint (overscan 1 viewport); idle pre-measure spans 30000 px both ways, not 1.5/0.5 screens |
| `done` E6 | "Latest" button (bottom-right, arrow.down) when not at the bottom | `TranscriptView.swift:136-146` | – |
| `done` E7 | Auto-load older pages near the top | `TableTranscript.swift:299-303, 513-522` | Triggers within one viewport of the top, never while at the bottom; also loads immediately when everything fits. Page size 300 (C9). |
| `done` E8 | Expand state per row id, kept for the life of the view | `ExpansionStore` `TranscriptView.swift:1209-1247` | Everything starts closed. Opening a line turns it into a card in the same frame, with no flash at a stale height. |
| `done` E9 | Jump to message (`nav.jump`) | `TranscriptView.swift:175-197`, `reveal` `TableTranscript.swift:494-509` | Find the row by uuid or prefix. If it's missing, load older pages (up to 40, polling every 100 ms). Wait 50 ms, center the row, re-center after 150 ms. Flash a `focus` 14% rounded rectangle (inset −6, radius 8): fade in 0.2 s, hold 1.8 s, fade out 0.6 s. Give up silently if not found. |
| `done` E10 | Find bar (⌘F) | `TranscriptView.swift:347-437`, `Stores/TranscriptSearch.swift` | Field "Find in conversation". An options menu with "Include Tools" and "Include Thinking", both off. A spinner. An "i / n" counter. "Loaded messages only" when `hasMore`. Previous ⇧⌘G, Next ⌘G (configurable), close. ↩ goes to the next match; Esc closes and clears. 250 ms debounce, then load **all** older pages until none remain or a page adds nothing. One match per row, newest first, case-insensitive substring. Matched text: user and assistant text; thinking (optional); tool name + `input.pretty` + result (optional); `subtype + "\n" + text` for system rows; result text. Wraps around. The selected match is force-opened and revealed, and stays open afterwards. Highlight: yellow background with black text, orange in the selected row (`SearchHighlight.swift`). Disabled with no selection or on the new-session screen. Also works in subagent views. |
| `diff` E11 | Mouse wheel | `TranscriptScrollView` `:902-973` | Wheel steps glide: 2.5 × line scroll, 0.2 s ease-out; steps during a glide add to its target; trackpads and other precise devices scroll as the system does; a scroll that sets the position ends the glide where it is. Settings → Appearance "Glide mouse wheel scrolling" (`wheelGlide`, on) turns it off. Vertical wheel over a horizontal inner scroller is forwarded to the transcript. [mac] **Port:** Same switch, same default (`renderer/transcript/glide.ts`): a notch (Chromium's `wheelDeltaY` a whole multiple of 120; the page never sees `hasPreciseScrollingDeltas`) moves 2.5 × Chromium's step in 0.2 s ease-out, accumulating, clamped; the offset jumps to the target at once (the virtualizer mounts and anchors there) and the column's transform eases back on the compositor, so a busy main thread does not stall it. Steps differ in length: Chromium's notch is 40 px (glide 100), AppKit's 24 pt (glide 60). Off: no listener, Chromium's own wheel (a 40 px notch animated by Chromium over about 0.17 s). On, the first wheel event of each trackpad gesture waits for the main thread (one frame when idle; the rest of the gesture does not). Keys, the scroll bar and a trackpad during a glide end it where it shows; jumps, find and Latest drop it; anchoring and following the end carry it along (AppKit ends it on those too). Inner sideways scrollers pass vertical notches on; inner vertical ones (tool output boxes) scroll themselves |
| `partial` E12 | Selection | – | Only within one text run. There is no cross-row selection and rows are never "selected". [Electron] decide. Collapsed lines are not selectable. Streaming rows keep a selection while chunks arrive. **Port:** Cross-row selection allowed in DOM order; rows holding anchor/focus stay mounted, but rows between them beyond the keep range are unmounted and silently missing from a copy |
| `partial` E13 | Hover | – | Only in the key window. Collapsed lines respond to the first click even when the window is in the background. [mac] **Port:** Hover gated on window focus (html.inactive); no acceptFirstMouse on the BrowserWindow, so a first click in a background window only activates it |
| `done` E14 | Activity row: `surfaceAlt` capsule with a spinner, or a warning-colored `hand.raised.fill` when waiting for approval; text is `activity ?? status.label` | `TranscriptView.swift:880-901` | – |
| `done` E15 | Partial (streaming) row: `text` renders live markdown. `thinking` shows the pill "Thinking…" plus the last 600 characters (6 lines). Anything else shows "Preparing <name or 'tool call'> (N bytes)" or "…". | `:903-927` | – |

## WP-F. Row kinds and cards, Markdown, Format helpers, file preview, GitHub references

**User message** (`TranscriptView.swift:586-670`)
- `done` Right-aligned bubble with at least 48 pt free on the left.
- `done` Plain text (no markdown), trimmed, selectable.
- `done` Bubble: padding 15×11, `userBubble` fill, `userBubbleBorder` stroke, radius `bubbleRadius`. The bottom-right corner is 5 except in the Primary theme.
- `done` More than 1600 characters: shows a cut text and a ghost "Show all" / "Collapse" button.
- `done` Images go above the bubble in a strip 240 tall (one image) or 150 (several). Each thumbnail is at most 1.6 × the height wide, radius 10, tooltip "Click to enlarge".
- `done` Image failure shows "Image unavailable" (`photo.badge.exclamationmark`).
- `done` Below the bubble: `Format.clock(time)`, or "Sending…" / "Sent" for outgoing messages.

**Image viewer** (`ImageAttachments.swift`)
- `done` At most 1100×780, with the size "W × H".
- `done` Copy (image to the clipboard), "Open in Preview" (writes a temporary PNG), Done (Esc). [mac]

**Assistant and thinking rows**
- `done` Assistant: full-width Markdown with no avatar or time.
- `done` Thinking: `sparkle` icon + "Thinking" + chevron. When open, plain trimmed text, callout size, `textMuted`, with a 2 pt quote bar and a 12 pt indent.

**Collapsed tool line** (`TableTranscript.swift:1144-1392`, `ToolCallView.compactLine`)
- `done` Contents: icon at 80% tint, "Title" + two spaces + summary.
- `done` Fonts: the title is caption medium. Path and pattern tools use mono at caption − 0.5.
- `diff` The line truncates in the middle. Summaries over 400 characters become 200 + … + 200.
  - *Port:* Middle truncation approximated with two spans (head ellipsizes, tail up to 48 chars kept)
- Status icon:
  - `done` `checkmark.circle.fill` (success at 85%);
  - `done` `xmark.circle.fill` (danger);
  - `done` a spinner when there is no result and the **session** is busy;
  - `done` `circle.dashed` when there is no result and the session is idle.
- `done` On hover: background `hover` at 60%, radius 6, and the chevron appears.
- `done` **TodoWrite is never collapsed.**

**Open tool card** (`ToolCallView.swift:4-132`)
- `diff` Opening a tool keeps its compact header anchored and reveals details below. TodoWrite keeps its tile and checklist. Clicking tools, Thinking or command groups animates the reveal in place unless reduced motion is enabled.
- `diff` Details use an indented vertical guide.
  - `done` "Open Subagent Conversation" for Task / Agent calls;
  - `done` the input detail;
  - `done` a RESULT or ERROR label with `MonoBox(text + "\n… (truncated)")`, maximum height 320.
- `diff` An error result tints the guide with the danger color.
- `done` Tool cards have no copy buttons.

**Per-tool table** (`ToolInfo` `:186-258`; detail views `ToolInputView` `:282-335`)

| Tool | Icon / tint | Summary | Detail |
|---|---|---|---|
| `done` Bash (also BashOutput, KillShell) | terminal / focus | `description`, else `command` | `$ cmd` MonoBox, max 200 |
| `done` Read | doc.text / running | path (mono) | path line only |
| `done` Write | square.and.pencil / success | path | path + content MonoBox (success tint, max 240) |
| `done` Edit | pencil.line / success | path | path + `DiffView`: a "- " box (danger, omitted when `old_string` is empty) and a "+ " box (success), each max 180. **Not a line-level diff.** |
| `done` MultiEdit | pencil.line / success | path | path + one DiffView per edit |
| `done` NotebookEdit | pencil.line / success | `notebook_path` | JSON |
| `done` Grep / Glob | magnifyingglass / folder.badge.questionmark, running | pattern (mono) | JSON |
| `done` WebFetch / WebSearch | globe / network, external | url / query | JSON |
| `done` Task / Agent | person.2 / external | description | "SUBAGENT: type" + prompt as Markdown |
| `done` TodoWrite | checklist / warning | "N items" | `TodoList`: completed (check, struck through), in_progress (`circle.inset.filled`, shows activeForm), pending |
| `done` Skill | wand.and.stars | skill | JSON |
| `done` AskUserQuestion / ask_question | questionmark.bubble / warning | first question + " (+N)" | `QuestionSummaryView`: header chip, options (square for multi-select, circle for single), answers from `input.answers[questionText]` |
| `done` ExitPlanMode / EnterPlanMode | list.bullet.clipboard / warning | first string value | plan as Markdown |
| `done` `mcp__*` | puzzlepiece.extension | first string value | JSON; the title is the part after the last `__` |
| `done` anything else | wrench.and.screwdriver / textMuted | first string value (keys in alphabetical order) | `MonoBox(input.pretty)`, max 200 |

**Codex and Antigravity tool calls** (`server/src/agent-session.ts:299-513`) need parity decisions:
- Codex:
  - `done` `commandExecution` becomes Bash.
  - `diff` `fileChange` gets the wrench and no diff.
    - *Port:* fileChange: pencil.line/success, first path (+N) summary, per-change path and diff box (max 240)
  - `diff` `webSearch` (lowercase) gets the wrench.
    - *Port:* webSearch: network/external with the query, as WebSearch
  - `done` MCP calls carry the bare name, so no puzzle icon.
  - `done` Subagents become `Agent` with `agent_id`.
- Antigravity:
  - `diff` Raw ACP names, including `run_command`, get the wrench.
    - *Port:* run_command: terminal/focus, summary or CommandLine, "$ cmd" box; other raw ACP names keep the wrench
  - `done` `ask_question` is mapped to AskUserQuestion.
  - `done` `invoke_subagent` becomes Agent.

**Subagent link match** (`ToolCallView.swift:111-173`):
1. `done` By `agent_id` (Codex).
2. `done` By the whitespace-collapsed prompt: equal, or the stored prompt (capped at 4000) is a prefix of the call's prompt.
3. `done` By title: equal to the description, or a prefix in either direction (title trimmed of a trailing "…", call prompt cut to its first 60 characters).

`done` Clicking selects `SessionRef(..., agent:)`.

**System rows** (`SystemRow` `:706-784`)
- `done` `task_notification` uses `TaskNotificationRow`:
  - `done` The text splits at the first `\n\n`, else at the first `\n`, into summary and body.
  - `done` Icon tile: `bell`, or `exclamationmark.octagon` in danger on error, success tint otherwise.
  - `done` The summary is limited to 2 lines without a body, 1 line with one.
  - `done` It toggles only when there is a body, and has a hover effect when closed.
  - `done` "View output" appears when `outputTaskId` is set (opens task output).
- `done` `app_event`: dimmed, icon by event: side-sessions `rectangle.stack`, cross-session `bubble.left.and.text.bubble.right`, ci `checkmark.seal`, scheduled `clock`, otherwise `app.badge`.
- `done` `binary_restart`: dimmed, `arrow.clockwise.circle`.
- `done` `compact_summary`: a capsule button "Conversation summary (continued after compaction)" that expands to Markdown in a card.
- `done` Everything else: a pill (caption, at most 4 lines; clicking the text shows it all).
  - `done` Icons: `compact_boundary` arrow.down.right.and.arrow.up.left; `interrupted` stop.circle; `local_command` terminal (left-aligned); `api_error` exclamationmark.triangle; otherwise info.circle.
  - `done` Error colors: danger text on danger at 10%.

**Result row** (`:853-878`)
- `done` Error with text: `xmark.octagon` + the text in danger.
- `done` Otherwise: hairline, `checkmark.seal` "Turn finished · <duration> · total <cost>", hairline. Nothing is drawn when both values are missing. `numTurns` is not shown.

**Markdown** (`Views/MarkdownView.swift`, `Views/FlowText.swift`)
- `done` Block parser order:
  - `done` fences ```` ``` ```` or `~~~` with a language;
  - `done` blank line;
  - `done` ATX headings 1–6 with a required space (h4–h6 share h4 size; bold in Binary, semibold in Primary);
  - `done` horizontal rule (3 or more `-*_`, checked before lists);
  - `done` blockquote (inline formatting only);
  - `done` pipe table (alignment ignored);
  - `done` lists: indent / 2 gives the level; markers `-*+` and `1-3 digits` with `.` or `)`; task items `[ ]` / `[x]` drawn as ☐ / ☑; continuation lines need 2 spaces or a tab;
  - `done` paragraph, where every newline is a visible line break.
- `done` Not supported: setext headings, syntax highlighting, math, images, HTML, footnotes, indented code. The Mac client also links bare web URLs.
- `done` Inline formatting: bold, italic, strikethrough, links (`link` color), inline code (mono at size − 1, `inlineCode` on `inlineCodeBackground`).
- Code block:
  - `done` Header on `codeHeader`: the `</>` icon, the language or "code", and a Copy button. Copy shows "Copied" for 1.2 s and copies the raw code.
  - `done` Body: horizontal scroll, no wrap.
- `done` Table: header semibold on `tableHeader`; rows alternate `tableRow` / `tableRowAlt`; cell padding 12×7; text wraps when the table is too wide.
- `done` Paragraphs, headings and lists in one message form one selectable run.

**Link routing** (`FlowText.LinkRouter`, `FilePreview.swift:33-58`)
- `diff` A non-`file` scheme opens externally.
  - *Port:* Non-file schemes go out except refused ones (javascript, vbscript, data, blob, app, about, chrome, devtools, binary-file)
- `done` Otherwise the link is a server path: percent-decoded, `#…` dropped, a trailing `:line[:col]` dropped. It opens the in-app file preview.

**Format helpers** (`Views/Format.swift`)
- Relative time:
  - `done` Dates before 2000 give an empty string.
  - `done` Under 45 s: "just now".
  - `done` Then "N min ago", "N h ago", "N d ago" under 7 days, then a localized "MMM d".
  - `diff` The `short` form drops "ago".
    - *Port:* Port's default is the short form; long=true adds "ago" (same strings)
- `done` `relativeFuture`: "in under a minute", "in N min", "in H h M min", "in D d H h".
- `done` `clock`: hour:minute today, otherwise month, day, time.
- `done` `cost`: `$%.4f` under 0.01, else `$%.2f`; nothing for 0 or less.
- `done` `tokens`: `%.1fM` from 1M; integer "k" (rounded down) from 1000.
- `done` `duration`: `%.1fs` under 60 s, else `"<m>m<s>s"` with no hours.
- `diff` `path`: strips `cwd/`, else replaces the **client's** home with `~` (wrong for remote servers; decide).
  - *Port:* Decided: uses the server's home (ServerInfo.home), not the client's
- `done` `model`: Default → "Default"; otherwise the server's displayName matched by value or `resolvedModel`; otherwise the value without `claude-`.
- `done` Effort names: Low, Medium, High, XHigh, Max, Ultra, Persistent.
- `done` `modeName`: the full table is at `Format.swift:154`. Antigravity's `default` shows "Request Review" and `auto` shows "Auto".
- `done` Unrestricted modes: `bypassPermissions`, `full-access`, `turbo`.
- `done` Plan window names: `five_hour` "5 hours", `seven_day` "Week", plus Opus, Sonnet and apps variants.
- `done` Locale: `zh_CN` or `en_US`.

**StatusDot, PulseRing, StatusPill** (`Format.swift:201-389`)
- `done` StatusDot: an 8 pt dot in a 14 pt frame.
- `done` Running, starting and external get a pulse: stroke 1.5, scale 1→2.1, opacity 1→0 over 1.4 s, repeating. [CSS]
- `done` Idle: a hollow ring, green at 45% when live; solid green with background work.
- `done` Tooltip: the state, plus " · background tasks running" or " · process running".

**File preview** (`Views/FilePreview.swift`)
- `done` A sheet, minimum 720×520, ideal 1000×760.
- `diff` A `WKWebView` with the custom scheme `binary-file://cwd/<rel>` or `binary-file://root/<abs>`. Every request, including an HTML page's relative assets, goes to `GET /sessions/{id}/file?path=`.
  - *Port:* Sandboxed iframe (allow-scripts) on binary-file://<grant>-c|-r/<path>; main process serves every request via GET /sessions/{id}/file through the net process
- `n/a` Server rules (`server/src/api.ts:307-328`): `~` and cwd-relative paths; regular files only; 50 MB limit (413); MIME from an extension table.
  - *Port:* Server-side rules (server/src/api.ts), unchanged
- `done` Header: name, path, Close (Esc).
- `done` "Open in Default App" and "Show in Finder" only for local servers.
- `done` Errors: "Couldn't open the file"; "The server isn't connected".
- `diff` Markdown and docx are not rendered; behavior is up to WebKit (ambiguous).
  - *Port:* Plain text for non-HTML text; PDF (Chromium's viewer never loads in the sandboxed frame), Word and other kinds show "Couldn't open the file" (WKWebView renders PDF).
- `done` [mac/Electron] Use `protocol.handle` with a Bearer header.

**GitHub references** (`Models/GitHubReferences.swift`, `Views/GitHubReferenceRow.swift`, `Stores/GitHubIssueCache.swift`, `Network/GitHubIssueAPI.swift`)
- `partial` These appear in the inspector, not inline in the transcript.
  - *Port:* Session inspector only; a subagent's inspector shows none, while Swift SubagentInspector lists the subagent's own references
- `done` Regexes are at `GitHubReferences.swift:50-53`:
  - `done` full links (consuming a `[label](` prefix);
  - `done` `owner/repo#n` with an optional `pr`, `pull request` or `issue` prefix;
  - `done` numbers can't start with 0; bare `#n` does not match.
- `done` Scanned: user and assistant text blocks (links and short forms), `tool_result` blocks (links only), and string values in `tool_use` input (links only, keys sorted).
- `done` Dedup by `lowercase(repo)#n`; first appearance wins; a later typed mention upgrades an untyped one.
- `done` History: `GitHubReferenceHistory` pages back with `beforeUuid`, 300 per page. Statuses: "Checking earlier messages…", "Loaded messages only", and a "Retry loading earlier references" button.
- Fetch:
  - `done` First `GET /github/issue?repository=&number=&kind=`.
  - `done` Fallback: `api.github.com` with the token from `gh auth token --hostname github.com`, run from `/opt/homebrew/bin`, `/usr/local/bin` or `/opt/local/bin` (fixed paths). [mac/Electron] child_process.
  - `done` Kind resolution: PR tries `pulls` first. An issue that is really a PR is re-read as a pull.
  - `done` At most 4 at a time, 15 s timeout. A 5-minute cache, failures included.
  - `done` Status: merged, closed, draft, open.
- `done` List: open → draft → merged → closed → unknown, newest update first within each status. Preview the first 5. Keep positions while scanning, loading or interacting with a row. "See all" / "Show fewer".
- Row:
  - `done` A link to github.com, minimum 26 pt, hover background.
  - `done` A state icon; the PR icon is a hand-drawn branch glyph with 4 variants (SVG needed).
  - `done` `#n` + title, or "Loading…" / "Details unavailable".
  - `done` Status colors: open success, draft muted, merged external, closed danger (PR) or external (issue).
- `done` Hover card after 220 ms:
  - `diff` [mac] A child NSPanel 310 wide, left of the row, flipped if needed.
    - *Port:* Fixed-position portal 310 wide inside the window, left of the row or right when no room; not a child panel
  - `done` Contents: repo#n, a status pill, the title, Branch `head→base` (PR), Author, Updated, and the first 512 characters of the body (4 lines).

## WP-G. Composer, permissions and session controls

**Drafts** (`Stores/ComposerDrafts.swift`)
- `done` Key `"<serverUUID>/<sessionID>"`; the new-session screen uses `"new-session"`.
- `done` Text goes to `drafts.json` (`{key: text}`, mode 0600). The buffer hands text over after 500 ms, and the file is written 800 ms later.
- `done` The draft is flushed when the composer disappears and at quit. Empty text deletes the key.
- `done` Images stay in memory only.

**Editor** (`Views/MessageInput.swift`, `Views/ComposerBuffer.swift`)
- `done` Plain text, undo enabled.
- `done` Height grows from 1 to 12 lines, then scrolls; the caret stays in view.
- `done` Font: Inter in Primary, otherwise the system font.
- `done` Focus is taken 250 ms after appearing. When focused: a 1.5 pt focus border and a stronger shadow.
- `done` No history recall.
- `diff` [mac] NSTextView.
  - *Port:* textarea instead of NSTextView

**Keys**
- `done` ↩ and keypad Enter send.
- `done` ⇧↩ and ⌥↩ insert a newline.
- `done` ↩ during IME composition confirms the candidate.
- `done` ⌘↩ is not intercepted (unverified).
- `done` [Electron] Use `isComposing` and `compositionstart`.

**Placeholder**, first match:
1. `done` Non-Claude: "Message Codex…" or "Message Antigravity…".
2. `done` Held by a program that is mid-turn: "… sent when X finishes".
3. `done` Busy: "Claude is working — keep typing, messages queue up…".
4. `done` Not live: "(resumes the session)".
5. `done` Otherwise "Message Claude…".

`partial` The placeholder is hidden while composing (`ComposingWatcher`, which also detects dictation).
*Port:* hidden via compositionstart/end; no separate dictation detection (relies on Chromium reporting dictation as composition)

**Attachments** (`Views/ImageAttachments.swift`)
- `done` `PendingImage` is sent as `WireImage{mediaType, data(base64), name?}`; `name` is set only for documents.
- `done` At most 20 files. Over the limit, "Up to 20 files per message." appears for paste and picker, but **not for drops**.
- Images:
  - `done` GIF and WebP up to 5 MB pass through untouched.
  - `done` Everything else (including HEIC and TIFF) is redrawn: EXIF orientation applied, long side at most 2000 px, PNG; if the PNG is over 3.5 MB it becomes JPEG at 0.85; if it is still over 5 MB it is dropped.
  - `done` Thumbnail 240 px.
  - `done` **Failures are silent.**
- `done` Documents: PDF; docx; text-like files (UTF-8 only) sent as `text/plain`.
- `done` Ways to attach:
  - `done` "+" picker ([mac] NSOpenPanel with type filters; Electron needs an extension list).
  - `done` ⌘V paste: file URLs first, any text wins next, then **one** image (png, jpeg, gif, webp, tiff). Only active when the composer was the focused field at focus time.
  - `done` Drag onto the whole session view: a dashed overlay "Drop files to attach".
- `done` Strip above the box: 64×64 thumbnails, 88×64 document tiles, an × on each, tooltip `name · size`.
- `n/a` Server limits: 5 MB per image, 32 MB of base64 in total. Codex rejects PDFs.
  - *Port:* server-side limits; client does not pre-check (same as Swift)

**Send** (`ComposerView.submit` `:246-284`)
- `done` `canSend` requires text or an attachment and no send in flight. **Busy does not block sending.**
- `done` Typing exactly `/mcp` in a Claude session opens the MCP list instead of sending.
- `done` Before sending: the text is trimmed, `steer = agent != nil && status == .running`, and the box is cleared optimistically.
- `done` `POST /sessions/{id}/messages {text, images?, steer}` returns 202 `{ok, queued?}`.
  - `done` Queued: the full text and images are kept for Edit, and a chip shows for 5 s until the summary's `queued` list includes it.
  - `done` Failure: the text and images go back in the box, plus a notice. A 409 or ENOENT in a Claude session marks the folder missing, which shows the view-only bar.
- `n/a` Server rules: Codex and Antigravity get 409 `handoffRequired` when not owned and 409 `notLive` for a steer when not running. A message is queued when busy, when the server is closing, or when another program is mid-turn. For Claude with a live process, the message goes into Claude Code's input stream.
  - *Port:* server behavior; client only shows the resulting error or queue

**Queued chips**
- `done` "Waiting for X to finish · <preview>".
- `done` ✏ Edit (only for messages queued from this view) and × both call `DELETE /sessions/{id}/queue/{qid}`. A 404 shows "That message was already sent."

**Stop and fork**
- `done` Stop is a red button shown while busy, ⌘. (configurable). It calls `POST /sessions/{id}/interrupt`.
- `done` When another program holds the session, the menu beside Send has "Fork and Continue Here": `POST /sessions/{id}/fork {text?, images?}`, then the fork is selected. A 404 or 405 shows "needs a newer binaryd".

**Banner above the box**, in priority order:
1. `done` The external-hold hint.
2. `done` External with no hold info: a warning that a second process will diverge.
3. `done` Error: `error` in red, at most 4 lines.

**Slash commands** (`Views/SlashCommands.swift`)
- `done` `GET /commands?session=` (or `?cwd=` on the new-session screen). The list is reloaded when older than 30 s or when the server, session or folder changes.
- `done` Opens only when the whole text is `/name` and the composer is focused.
- `done` Matching tiers: exact name, name prefix, alias prefix, contains.
- `done` Popup: 8 rows, grows upward. Built-in commands get a terminal icon, others a wand. Shows the argument hint and aliases. Footer when needed: "i of N · ↑↓ to choose, ↩ to fill in, ↩ again to send".
- Keys (ignored during IME composition):
  - `done` Esc dismisses for this query.
  - `done` ↑ / ↓ wrap around.
  - `done` Tab inserts `/name `.
  - `done` ↩ sends if the text already equals `/selected`, otherwise inserts. With an argument hint, `/name ` is inserted with a trailing space; without one, `/name`.

**MCP list** (`Views/McpServers.swift`)
- `done` `GET /sessions/{id}/mcp` returns `{live, servers[{name, status, error?, scope?, tools}]}`. While any server is pending, it polls every 2 s.
- `done` Reconnect: `POST /sessions/{id}/mcp/{name}/reconnect`. Whether `name` is URL-encoded is ambiguous.
- `done` Detail texts per status are in the slice ("Connected · N tools · scope", "Failed: …", "Needs sign-in…", and so on).
- `done` Keys: ↑ / ↓; ↩ reconnects only while the box is empty; Esc closes.
- `done` Typing or switching sessions closes it.

**Permission cards** (`Views/PermissionCard.swift`)
- `done` Shown in a scroll area above the composer, maximum height 420 × min(scale, 1.3). Each card has a warning tint, a 4 px left bar and the time.
- `diff` Answer with `POST /sessions/{id}/permissions/{reqId}` and `PermissionDecision{behavior, message?, updatedInput?, remember?}`. The card is removed on success; on error the notice is set.
  - *Port:* removed on success, notice on error; a 409 (already settled elsewhere) removes the card silently instead of a notice
- `done` Tool card:
  - `done` Non-Claude: an agent, server and cwd line.
  - `done` Title "<displayName or toolName> wants permission".
  - `done` The title or description; `ToolInputView`; `decisionReason`; `blockedPath`.
  - `done` Claude: a "Reason (optional, told to Claude)" field, sent only with Deny. **Always Allow** appears only when there are suggestions and sends `remember: true`; its tooltip comes from `Suggestions.describe`. Allow (⌘↩).
  - `done` Codex and Antigravity: "Allow once", or "Allow for this turn" when `toolName == Permissions`. No Always Allow.
- `done` Question card ("Question from <provider>"):
  - `done` Radio or checkbox options and an "Other (type your own)" field.
  - `done` Submit (⌘↩) is enabled only when every question has an answer. It sends `{allow, updatedInput: {...input, answers: {question: "a, b, other"}}}`.
  - `done` Skip sends deny with "The user skipped these questions; continue with your best judgment."
- `done` Plan card (Claude ExitPlanMode only):
  - `done` The plan as Markdown, maximum height 260 × scale, and a feedback field.
  - `done` Keep Planning sends deny with the feedback, or a default text.
  - `done` "Approve and Accept Edits" appears only with suggestions and sends `remember`.
  - `done` "Approve Plan" (⌘↩).

**Session header** (`Views/SessionDetailView.swift`)
- `done` Window title is the session title. Subtitle is "Provider · project · server".
- `diff` [mac] The title menu (`toolbarTitleMenu`):
  - *Port:* a title button opening a native popup menu under the title, not a toolbar title menu
  - `done` Continue in a fork: needs `canFork` (Claude by default; agents from capabilities). Shows a confirmation with the cwd, then `POST fork {}`.
  - `done` Rename… (`PATCH {title}`).
  - `done` Copy Session ID.
  - `done` Copy Resume Command.
  - `done` Copy Working Directory.
  - `done` Take Over and Interrupt: `POST /sessions/{id}/takeover`, which returns `{session, former?}`.
  - `done` Stop Process.
- `done` Toolbar: an offline icon and the inspector toggle (⌥⌘I).
- `done` Body:
  - `done` Transcript, or a loading view.
  - `done` `NoticeBar`.
  - `done` Permission cards.
  - `done` Exactly one bottom bar:
    - `done` `ViewOnlyBar` (SSH or missing folder);
    - `diff` `AgentUnavailableBar` (opens Agent settings);
      - *Port:* "Agent settings" opens the Settings window on the Agents tab instead of a sheet
    - `done` `HandoffBar` ("Resume original", which confirms and then takes over; "Continue in a fork"; "Resuming will send N queued message(s)");
    - `done` otherwise the Composer.

**Controls bar** (`ComposerView.swift:357-492`)
- `done` `ViewThatFits` picks full, compact or icons-only.
- `done` Items: agent icon; permission-mode menu; status button (opens the inspector); cost (full density only); context bar 44 px wide (warning color at 80% or more); model menu; effort button (only when there are levels).
- `done` Permission mode sends `PATCH {permissionMode}` and returns `{session, warnings?}`, shown as a notice. Risky modes show a shield icon.
  - `done` Claude: default, acceptEdits, plan, auto, dontAsk, and bypassPermissions when the server allows it.
  - `done` Codex: on-request, auto-review, untrusted, read-only, and full-access.
  - `done` Antigravity: default, accept-edits, auto, plan, and turbo.
- Model menu:
  - `done` "Default · <lastModel>" first, then the models without `default`, plus the current custom model.
  - `done` "Custom…" for Claude and Codex only; it is a text alert.
  - `done` Sends `PATCH {model}`.
- Effort panel (`Views/EffortControl.swift`):
  - `done` A popover 300 wide: a large colored title (gradient from cool to warm), a model menu, "Back to Default", and a snapping slider that previews while dragging and sends on release. ← / → step it.
  - `done` An extra dropdown when the levels include `persistent`.
  - `done` The footnote varies by agent and state.
  - `done` When the level is Default, the dimmed thumb sits at `appliedEffort`, or in the middle with no fill when unknown.
  - `done` Antigravity has no levels, so there is no button.

**Steps and HUD** (`Views/ModelLadder.swift`, `SessionController.stepEffort/stepModel` `:527-569`)
- `done` Effort: ⌘[ / ⌘] (also ⌘← / ⌘→).
  - `done` Clamped at both ends.
  - `done` From Default it steps from `appliedEffort`; if unknown, up goes to high and down to medium.
  - `done` Debounced 0.3 s, then one PATCH.
- `done` Model: ⌘↑ / ⌘↓ along the ladder.
  - `done` The ladder is the newest of each family: fable (4), opus (3), sonnet (2), haiku (1).
  - `done` Version comparison ignores parts of 100 or more (date suffixes). A bare alias beats a `claude-` id.
  - `done` A custom or older model sits in its family's place. Default is last.
  - `done` The PATCH is sent 1.35 s after the last press, and skipped if the model didn't change.
- `done` HUD: anchored top-right of the composer, ignores clicks.
  - `done` Fades in over 0.12 s, stays 1.3 s after the last press, fades out over 0.25 s.
  - `done` The model HUD lights the current row in its tier color with 4-segment power bars; when both HUDs would show, the model HUD wins.
  - `done` Also works on the new-session screen.

## WP-H. Inspector, subagents, background tasks, usage

**Inspector column** (`Views/SessionInspector.swift:433-473`)
- `done` Width defaults to `280 × min(scale, 1.1)`, range 240–440 (`@AppStorage inspectorWidth`; 0 means default).
- `done` Shown when `appearance.showInspector` is on, no draft is open, and a session is open.
- `diff` The Mac client remembers each section’s fold state across sessions and launches. Session, Usage, Organize and Prompt start folded.
- `done` If the session is gone: "This session is no longer on the server."

`diff` **Mac section order** — Status and activity, Process (when there are tasks or swarm details), Subtasks, GitHub references, Session, Usage, Organize. Collapsed headings can show the branch, context usage, cost or group.

**Session card**
- `done` StatusPill.
- `done` pid (when live).
- `diff` The title bar shows the disconnected icon.
- `done` Activity.
- `done` "Held by" with a holder icon.
- `done` Error.
- `done` Location: "SSH · host", or "Folder no longer exists".
- `diff` Agent and server appear in the title bar. Hover over the subtitle for server details.
- `diff` Worktree appears when it differs from Directory.
- `done` Directory, with Copy and Show in Finder (local servers).
- `done` Branch, hidden when it is `HEAD`.
- `done` ID: 8 characters + "…"; copies the full id.
- `diff` Source: `agentSource ?? entrypoint`.
  - *Port:* Shows the source when no other app holds the session. The wire Summary has no entrypoint field.
- `done` [mac] Long values are selectable scrolling fields.

**Process card**
- `done` Order: non-ambient tasks, then ambient ("housekeeping"), each by start time.
- `done` Icons by task type: shell, subagent, monitor, workflow.
- `done` "View output" for shell tasks; for Antigravity the id must also start with `task-`.
- `done` Stop: Claude only, 35% opacity until hovered. Calls `POST /sessions/{id}/tasks/{task}/stop` and keeps a spinner until the row disappears.
- `diff` Idle details appear on hover over the status.
- `done` Stop Process: `POST stop`, errors swallowed.
- `done` Held-tasks variant (held by another program, not live): no Stop; footer "Running in X; stop them there."

**Organize card**
- `diff` Group menu: the groups, New Group…, Remove. Changes send `PATCH {tag}`.
  - *Port:* Group menu lists groups in use on every server (list.groupsInUse), Swift only this server's conn.groupNames; order/new/remove/PATCH as Swift
- `done` Pinned and Archived toggles, synced through layout.

**Usage card**
- `diff` Cost and context appear when available. Hovering over cost shows "Estimated at list price".
- `done` Messages: 0 shows "—", meaning not counted yet.
- `done` Context bar with warning color at 80% or more.
- `done` Model, effort, permissions, created, updated (`Format`).

**Subtasks card**
- `done` Child sessions (`parentId`), sorted by updated.
- `diff` Subagents retain their running-first order. Adjacent swarm workers in the same state share a status label.
- `done` Show the latest 5, unless there are more than 6 (preview + 1) or the open subagent is older than the preview.
- `done` "Loading subagents…" / "This server can't list subagents".

`diff` **Mac actions** — Organize includes New Child Session…. Rename…, Copy Resume Command and Stop Process remain in the title menu.

`diff` **Subagent inspector:** title in the toolbar only; ID; "Back to Parent Session"; GitHub refs; Usage (messages, last model that isn't `<synthetic>`, first and last times); Prompt (up to 4000 characters).

**Subagent detail** (`Views/SubagentDetailView.swift`, `Stores/SubagentController.swift`)
- `done` A read-only transcript from `GET /sessions/{id}/subagents/{agent}/entries`. No paging.
- `done` Polling, not SSE: every 3 s while the parent is busy, otherwise 15 s.
- `done` Rows are replaced only when the count or the last uuid changes.
- `done` Refresh with ⌘R.
- `diff` The Mac toolbar has a "Back" button beside the subagent title. iOS uses the navigation stack's back button.
- `done` Footer: "Read-only: subagents are driven by their parent session." plus the 3 s note while the parent runs, and "Back to Parent Session".
- `done` 404 shows "Subagent not found" or an older-server message.
- `done` File links and images use the **parent** session id.

**Task output** (`Views/TaskOutputView.swift`)
- `done` `GET /sessions/{id}/tasks/{task}/output` returns `{text, truncated}`: the last 64 KiB, starting on a UTF-8 boundary.
- `done` Refetches every 2 s while the task is listed in `tasks`, then once more after it ends.
- `done` Header "Command output", Copy, Close (Esc).
- `done` "Showing the last 64 KiB" when truncated; "No output yet" when empty.
- `diff` Tails from the bottom. Minimum 600×360.
  - *Port:* Sheet min width 600; the 360 minimum is on the output box, not the whole sheet; tails unless the reader scrolled up
- `diff` Opened from the inspector (a local sheet) or from a transcript notification (`nav.taskOutput`).
  - *Port:* One window-level sheet (TaskOutputHost) for both the inspector and Transcript.hooks.viewOutput, not a local sheet + nav.taskOutput

**Usage** (`Views/UsageViews.swift`)
- `done` Sources: `usage` and `agentUsage` from `/info`; the SSE events `usage` and `agentUsage`; a `GET /usage` poll every 300 s. Refresh sends `?refresh=1&probe=1`.
- `done` Only usage with `available` and windows counts. Order: Claude, Codex, Antigravity.
- `done` Sidebar footer:
  - `done` Server: the pinned server (`@AppStorage usageServer`), else the selected session's server, else the first with usage.
  - `done` A menu with "Follow Selected Session" and the servers.
  - `diff` The Mac footer has one icon per agent. A split ring shows `five_hour` above and `seven_day` below. A single window takes the entire ring. Hover or focus for the server, percentages and reset times. The Mac tooltip adds `{0} used` to distinguish usage from the remaining allowance.
  - `diff` The hover panel shows the agent’s plan, reading time and all usage windows. Refresh updates the displayed server. Tab moves from the ring to Refresh and Escape dismisses the panel. If there are no readings, hover over or focus the server icon to refresh.

## WP-I. New session, projects, directory browser, agents settings

**New session** (`Views/NewSessionView.swift`)
- `done` `nav.newSession(parent:group:template:folder:)` creates a fresh view each time (keyed by `serial`) and clears the selection.
- `done` Starting place, in order:
  1. `done` The parent: its folder, server, agent (forced) and group.
  2. `done` A template: `draft.folder` or the template's cwd.
  3. `done` `projects.lastTarget`.
  4. `done` The first project.
  5. `done` The folder of the most recent session that isn't view-only.
  6. `done` Nothing: placeholder "Choose a project below first…".
- `done` Focus 150 ms after appearing.
- `done` Header:
  - `done` Title: project name, folder name, or "New Session".
  - `done` **AgentPicker** (`Agents.swift:20-66`): three cards. Each subtitle is that agent's model or its status. Clicking an agent that isn't ready opens Agent settings. Switching agents swaps model, effort and mode through `StartConfig.select`. Hidden when there is a parent.
  - `done` A "Child of X" chip with × to drop the parent.
  - `done` "Server offline: msg".
  - `done` A faint "⌥⌘0 New Project" hint.
- `done` Composer: same as WP-G.
  - `done` Drafts use the `new-session` key; text and images both persist.
  - `done` Slash commands for Claude only, with `?cwd=`.
  - `done` `canSend` needs text or images, not already creating, a folder, the server online, and `info.canStart(agent)`.
  - `done` The error shows in red above the box.
- `done` Control bar:
  - `done` Server menu, with hidden servers suffixed "(hidden)". Switching resets the target.
  - `diff` Project button: opens the picker ([mac] NSPopover against the screen's visible frame, tallest 560). Tooltip "Project (⌥⌘1…9 for starred ones)".
    - *Port:* In-window Popover (400 wide, tallest 560) placed against the window, not the screen's visible frame
  - `done` Branch menu (when the folder is a git repo, from `GET /fs/git`): "Start From: Current (x)" plus branches, and "New Worktree for Each Session". It turns warning-colored when it would switch a dirty folder.
  - `done` Group menu.
  - `done` Permission-mode menu. Defaults: Claude uses the server's `defaultPermissionMode`, Codex `on-request`, Antigravity `default`.
  - `done` Model menu.
  - `done` Effort menu; the effort resets when the new model doesn't support it.
  - `done` The step shortcuts and HUD.
- `done` Keys: ⌥⌘1…9 pick starred projects. Numbering spans servers, so this can switch the server. ⌥⌘0 opens a new project.
- `done` Request: `POST /sessions` with `CreateSessionRequest`:
  - `done` `agent`: nil for Claude;
  - `done` `cwd`, `prompt` (trimmed), `model`, `effort`;
  - `done` `permissionMode`: never empty;
  - `done` `title`: "";
  - `done` `parentId?`, `tag?`;
  - `done` `branch?`: omitted when it equals the current branch and there is no worktree;
  - `done` `worktree?`, `env?` (projects only), `images?`.
- `done` Returns 201 with a Summary.
- `n/a` Server validation: 400 for a missing directory, bad effort or mode, a parent with another agent, or a bad env key; 409 for a disabled agent. CLI upgrades allow session creation. Worktree and branch handling are server-side (`manager.ts:1599-1660`).
  - *Port:* Server-side validation; the port shows the server's error above the box
- `done` On success:
  - `done` add the group locally;
  - `done` `projects.remember` (makes these settings the defaults);
  - `done` clear the text and images only if they haven't changed since sending;
  - `done` select the new session.
- `done` `rememberPlace` saves the last place on every target change, except for child sessions.

**Projects** (`Stores/ProjectStore.swift`)
- `done` Fields: `Project{id, name, server, folder, branch?, worktree, env[{key, value}], model, effort, permissionMode, preferredAgent?, agentDefaults?{agent: {model, effort, permissionMode}}, starred, lastUsed?}`.
- `done` The top-level model, effort and mode are Claude's.
- `done` Env key rule: `^[A-Za-z_][A-Za-z0-9_]*$`.
- `done` Ordering: by `lastUsed` descending, then name. Favorites keep array order; starring appends to the end so existing ⌥⌘ numbers stay put.
- `done` Files: `projects.json`, `new-session.json` (`{last, folders{"uuid|folder": StartConfig}, hidden[]}`), `projects-sync.json` (`{uuid: ms}`).
- `done` Sync through `PUT /layout {projects, at:{projects}}`:
  - `done` A newer side wins.
  - `done` The first sync takes the union (matching by id or folder keeps either side's star).
  - `done` Servers without `layout.projects` are never pushed to.
  - `done` Server limits: 1000 projects, 1 MB.

**Project picker** (`Views/ProjectViews.swift:9-332`)
- `partial` 400 wide; the list is at most 440, minimum 120.
  - *Port:* 400 wide, list max 440; the 120 minimum (list shrinking to the room left on screen) is not applied: list min-height 0
- `done` Search over name and folder. While searching, the cursor moves to the first match.
- `done` Sections: Starred, Projects, Recent (`GET /fs/recent` returns `{dirs}`, up to 40; folders already in projects and locally hidden folders are excluded), and "Show N hidden folders".
- `done` Rows: a checkmark on the current target and an ⌥⌘N label. On hover: × remove from Recent, a sliders button for settings, a star.
- `done` Context menus. Keys: ↑ / ↓, ↩, ⌘S star (starring a folder saves it as a project), ⌘E edit, ⌘⌫ remove (only with a cursor), ⌥⌘1…9 (this server only), ⌥⌘0.
- `done` Footer: "Open Folder…" and "New Project…".

**Project editor** (`ProjectViews.swift:416-670`)
- `done` A sheet 580 wide.
- `done` Fields:
  - `done` Name (required).
  - `done` Server (only with more than one server).
  - `done` Folder plus Browse…; a git lookup 250 ms after typing stops.
  - `done` Branch and Worktree, disabled and cleared outside a git repo, with git notes.
  - `done` "New sessions" defaults (`AgentDefaults`, `Agents.swift:404-441`).
  - `done` Environment variables (collapsible; invalid names shown in red block Save).
- `done` Footer: Delete (with a confirmation), Cancel, Save (⌘↩). Esc closes.

**Directory browser** (`Views/DirectoryBrowser.swift`)
- `done` Always browses the **server's** filesystem; there is no NSOpenPanel.
- `done` Sheet 620×480.
- `done` Toolbar: Up (disabled at `/`, where `parent == ""`), Home, a path field (↩ loads), a "Hidden items" checkbox.
- `done` `GET /fs/dirs?path=&hidden=1` returns `{path, parent, home, isGit, entries[{name, path, isGit}]}`: directories only, at most 3000, case-insensitive order.
- `done` Git repositories show an orange shippingbox icon.
- `done` Click selects; double-click opens.
- `diff` "New Folder…": the name can't contain `/`. Calls `POST /fs/mkdir {path}` (201), then reloads. Race noted in §0.
  - *Port:* New folder is selected only after the reloaded listing shows (load serial), fixing the §0.6 race
- `done` "Choose" or "Choose This Folder" (default action), Cancel (Esc).

**Agents settings** (`Agents.swift:202-402`)
- `done` Embedded in Settings, or as a sheet 540×550.
- `done` Server picker.
- `done` One row per agent: icon, "version · status", an update badge in the **system accent color** [decide], and actions:
  - `done` Update: shown whenever `upgrade.supported`; prominent when an update is available. Calls `POST /agents/{a}/upgrade` (202).
  - `done` Refresh (not for Claude): `POST /agents/{a}/refresh`.
  - `done` Enable switch: `PUT /agents/{a} {enabled}`. 409 when busy or upgrading.
- `done` Section header: "Check for updates" (`POST /agents/check-updates`, never with force) or a spinner.
- `done` Row hints:
  - `done` login: "Run `codex login`" or "`agy login --no-browser`".
  - `done` missing: "Install …".
  - `done` unsupported: the server's reason.
  - `done` done: "Updated to X" or "Already up to date".
  - `done` error.
- `done` Log: the last 5 lines of `output`, opened automatically on upgrade.
- `done` Upgrade progress arrives through the global `agents` event (output throttled to 400 ms).
- `done` No Cancel button, although the server has an upgrade-cancel endpoint.
- `done` The Project defaults section edits `AgentDefaults` for a project.
- `done` Status labels: ready Available, missing Not installed, checking Checking…, login Sign in required, disabled Disabled, anything else Unavailable.

## WP-J. Settings window, appearance, theme, i18n, menus and shortcuts

**Settings window** (`Views/SettingsView.swift`)
- `done` A tab view fixed at 700×600: Appearance, Servers, Agents, Shortcuts. It is rebuilt when the language changes.
- `done` **Appearance tab**:
  - `done` Language: en / zh. The default is **en**, with no system-locale detection.
  - `done` Style: Binary (default) or Primary. Each `StyleCard` shows light and dark mini windows, needing the palettes as static values.
  - `done` Mode: System / Light / Dark. [mac] `NSApp.appearance`; in Electron, `nativeTheme.themeSource`.
  - `done` Text Size: 13, 14.5 (default), 16, 18.
  - `done` A caption naming the size keys and the body size, and a font preview.
  - `done` "Glide mouse wheel scrolling" switch with its caption "Mouse wheel steps travel further and ease to a stop. Trackpads are not affected.", after the text size (E11).
  - `done` Footer notes: Primary attribution, and whether Inter and Cascadia Code are installed. [mac] Font detection: decide whether to bundle the fonts.
- `done` **Servers tab**:
  - `done` List 200 wide: status dot, name (dimmed when hidden), a "Show in Sidebar" checkbox (the last visible server can't be hidden), drag to reorder, + and − (removal has **no confirmation**).
  - `done` Editor: Name, Address (initial text `http://`), Token as a secure field.
  - `done` Test Connection calls `GET /info` and shows `name · os/arch · claude ver`; it fills an empty Name.
  - `done` Save is disabled without a host or a token.
  - `done` Cache row: "Local cache · size" and Clear Cache with a destructive confirmation.
  - `done` The empty state offers "Import This Mac's binaryd Config".
- `done` `appearance.json` holds `{fontSize, inspector, language, mode, performanceHUD, style, wheelGlide}` (`wheelGlide` missing reads as on, `performanceHUD` as off).

**Theme** (`Views/Theme.swift`)
- `done` Shape tokens, Binary / Primary:
  - `done` cardRadius 12 / 8
  - `done` controlRadius 8 / 8
  - `done` rowRadius 8 / 6
  - `done` chipRadius pill / 4
  - `done` bubbleRadius 16 / 10
  - `done` tactile false / true
  - `done` gutter 28
  - `done` sendButton 28
- `diff` Corners use continuous (squircle) curves [decide].
  - *Port:* CSS corner-shape: superellipse(1.7) with radius x1.5 on .continuous elements (Electron 45 / Chrome 142 supports it)
- `done` Type scale: `scale = base / 13`; `lineSpacing = round(base × 0.42)`; `monoLineSpacing = round(base × 0.22)`; `readingWidth = 860 × min(scale, 1.25)`.

  | Role | Formula |
  |---|---|
  | `done` body | base |
  | `done` callout | base − 1 |
  | `done` caption | max(10.5, base − 2.5) |
  | `done` small | max(10, base − 3.5) |
  | `done` headline | base + 1, semibold |
  | `done` title | base + 5 |
  | `done` h1 | round(1.55 × base) |
  | `done` h2 | round(1.32 × base) |
  | `done` h3 | round(1.15 × base) |
  | `done` h4 | base + 0.5 |
  | `done` mono | base − 1.5 |
  | `done` monoSmall | max(10.5, base − 2.5) |
  | `done` rowTitle | base − 0.5 |
  | `done` rowMeta | max(10.5, base − 2.5) |

- `done` Fonts: Binary uses SF Pro and SF Mono. Primary uses Inter and Cascadia Code (or Cascadia Mono) when installed, with system fallbacks. [mac]
- `done` Palette tokens, each with light and dark values for both styles (`Theme.swift:393-535`; Binary in hex, Primary in CSS hsl, the full value table is in the theme slice's results):
  - `done` Surfaces: background, sidebar, surface, surfaceAlt, border, borderStrong, hover, selection, selectionText, input.
  - `done` Text: text, textMuted, textFaint, heading.
  - `done` Accent: accent, accentHover, onAccent, focus (the app tint, **not** the system accent).
  - `done` Conversation: userBubble, userBubbleBorder, userText, code, codeHeader, inlineCode, inlineCodeBackground, link, quoteBar, quoteBackground, tableHeader, tableRow, tableRowAlt, listMarker, tag, statusChip.
  - `done` Status: success, warning, danger, running, external.
  - `done` shadow.
- `done` No vibrancy and no materials anywhere.

**Components** (`Views/Components.swift`)
- `done` Themed buttons: primary, secondary, ghost, and a compact size.
  - `done` Primary's tactile style puts a 2 pt darker base underneath and moves down 1 pt when pressed.
  - `done` Disabled at 0.45 opacity; hover animates over 0.1 s.
- `done` Icon button: 26 pt.
- `done` Card: shadow radius 6, y 2 (Binary) or 3, y 1 (Primary).
- `done` FieldChrome and ThemedField: a 1.5 pt focus stroke.
- `done` PlainField: an IME-aware placeholder.
- `diff` FieldAndButtons: falls back to stacked layouts when narrow.
  - *Port:* flex-wrap: buttons wrap under the field, then among themselves; no explicit third (vertical buttons) layout
- `done` Chip, CountBadge (minimum 18×16), IconTile (radius 0.28 × size), Chevron (rotates over 0.15 s), UnseenDot (6 pt, accent), StatusChip, MarksSeen, ScreenPopover, slimScrollers.
- `diff` SF Symbols are used everywhere. [decide] an icon set.
  - *Port:* Own SVG icon set keyed by SF Symbol names (icons.generated.ts)
- `done` Agent icons: monochrome SVG templates in `client/Resources/BinaryAgents.xcassets`, tinted with `currentColor`.

**i18n**
- `done` `tr("English \(x)")` produces the key `"English {0}"`, looked up in `client/Resources/zh-Hans.json` (653 flat entries).
- `done` Fallback is English, per string.
- `done` CJK spacing: when a value is inserted, a space is added between a wide character and an adjacent ASCII letter or digit.
- `done` The language switches at runtime:
  - `done` the theme carries `lang`, so views re-render;
  - `done` menus are rebuilt;
  - `done` `Format.locale` changes;
  - `done` requests send the new `Accept-Language`;
  - `done` **all streams reconnect** (`ContentView.swift:96-104`).
- `diff` Untranslated literals: the "Session" menu title, the "Token" field label, the Binary and Primary labels, agent names.
  - *Port:* Token, Primary and agent names stay literal, but the Session menu title is translated (tr('Session')) unlike Swift's CommandMenu("Session")
- `done` Server text arrives already localized for the request's language.

**Menus** (`App/BinaryApp.swift:55-114`) — [mac] build them with the Electron Menu, rebuilt when shortcuts or the language change.
- `done` File:
  - `done` New Session ⌘N (replaces New).
- `done` View:
  - `done` Bigger Text ⌘+
  - `done` Smaller Text ⌘-
  - `done` Default Text Size ⌘0
  - `done` The size items are disabled at the ends of the range.
  - `done` Show Performance ⌥⌘P (after a separator; checked while on): the performance overlay, `performanceHUD` in `appearance.json` (off when missing). **Port:** `renderer/app/performance-hud.ts` with the main process's readings (`src/main/performance-hud.ts`): FPS / refresh rate, longest frame · dropped, Main (the renderer main thread's CPU share, read with `ps -M`), Memory (every process's physical footprint, one process re-read per update); a 1 px compositor animation keeps frame callbacks running while it shows.
- `done` Session:
  - `done` Find in Conversation… ⌘F (disabled with no selection or on the new-session screen)
  - `done` Search Sessions ⌘K
  - `done` Previous ⌥⌘↑
  - `done` Next ⌥⌘↓
  - `done` Lower Effort ⌘[ and ⌘←
  - `done` Raise Effort ⌘] and ⌘→
  - `done` Previous Model ⌘↑
  - `done` Next Model ⌘↓
  - `done` Each second key is a second menu item.
- `done` Standard menus: app, Edit, Window, Help, Settings ⌘,.

**Configurable shortcuts** (`Stores/Shortcuts.swift:72-134`)

| Action | Default |
|---|---|
| `done` newSession | ⌘N |
| `done` find | ⌘F |
| `done` searchSessions | ⌘K |
| `done` previousSession | ⌥⌘↑ |
| `done` nextSession | ⌥⌘↓ |
| `done` interrupt | ⌘. (only while busy) |
| `done` lowerEffort | ⌘[, ⌘← (2 keys) |
| `done` raiseEffort | ⌘], ⌘→ (2 keys) |
| `done` previousModel | ⌘↑ (2 keys allowed) |
| `done` nextModel | ⌘↓ (2 keys allowed) |
| `done` toggleSidebar | ⌘B |
| `done` sessionInfo | ⌥⌘I |
| `done` biggerText | ⌘+ |
| `done` smallerText | ⌘- |
| `done` defaultTextSize | ⌘0 |
| `done` previousMatch | ⇧⌘G (find bar only) |
| `done` nextMatch | ⌘G (find bar only) |
| `done` refreshSubagent | ⌘R |

- `done` `shortcuts.json` stores only overrides: `{action: ["opt cmd up", …]}`, with modifiers in the order ctrl opt shift cmd. `[]` means Off.
- `done` Reserved chords:
  - `done` ⌘ with q w h m , c v x z a ` s e;
  - `done` ⌥⌘ with 0–9, h, w;
  - `done` ⇧⌘Z;
  - `done` ⌃⌘F.
- `done` Assigning a chord takes it from its current owner. Reset is refused when another action now owns one of the defaults. Restore Defaults resets all.
- `done` "Use ⌘+arrows as shortcuts" removes every ⌘+arrow binding, or restores the default ones that are free.
- `done` Recorder (`Views/ShortcutsSettings.swift`):
  - `done` Captures before menu accelerators. Any next key ends recording; Esc cancels.
  - `done` A chord needs ⌘ or ⌃. Keys are read on the Latin layout. ⌘= is stored as "+".
  - `done` Messages: reserved, invalid, "used by X" with Replace and Cancel, and the ⌘+arrow warning.
  - `done` "Changed: N".
  - `done` Groups: Session, Effort and Model, View, Conversation.

**Fixed keys**
- `done` ⌘↩: permission Allow, question Submit, Approve Plan, project editor Save.
- `done` Esc: closes sheets.
- `done` ↩: the directory browser's default action.
- `done` Project picker keys, the slash and MCP menu keys, composer ↩ and ⇧↩/⌥↩, the find bar's ↩ and Esc, the effort slider's ← and →, and sidebar ↑ / ↓.

`done` **UserDefaults:** `sidebarWidth` (320), `showSidebar` (true), `inspectorWidth` (0), `usageServer` ("").

---

## (1) binaryd endpoints the client uses

| Method and path | Request | Response | Swift type / caller |
|---|---|---|---|
| `done` GET `/info` | – | ServerInfo `{name, hostname, os, arch, version, claudePath, claudeVersion, home, models[ModelInfo], effortLevels, permissionModes, defaultPermissionMode, usage?, agentUsage?, agents?, githubIssueDetails?}` | `ServerInfo`; `ServerConnection.swift:127`, `SettingsView.swift:392` |
| `done` GET `/events` (SSE) | – | global events (below) | `ServerConnection.swift:141` |
| `done` GET `/usage` | `refresh=1&probe=1` when forced | `{usage\|null, agentUsage?}` | local type; `:163` |
| `done` PUT `/agents/{a}` | `{enabled}` | `{agents}`; 409 | `AgentList` |
| `done` POST `/agents/{a}/refresh` | `{}` | `{agents}` | `AgentList` |
| `done` POST `/agents/check-updates` (also `/agents/{a}/check-update`) | `{}` | `{agents[, agent]}` | `AgentList` |
| `done` POST `/agents/{a}/upgrade` | `{}` | 202 `{agents, agent}`; 400 / 409 | `AgentList` |
| `done` PUT `/layout` | `LayoutUpdate{pinned?, archived?, groupOrder?, projects?, at{}}` | `{layout: SharedLayout}` | `ServerConnection.swift:242` |
| `done` POST `/sessions` | `CreateSessionRequest` | 201 SessionSummary | `:450` |
| `done` PATCH `/sessions/{id}` | `SettingsUpdate{model?, effort?, permissionMode?, title?, tag?}` | `{session, warnings?}` | `UpdateResponse` |
| `done` POST `/sessions/{id}/seen` | `{}` | SessionSummary | `:250` |
| `done` POST `/sessions/{id}/stop` | `{}` | `{ok}` | `:279` |
| `done` POST `/sessions/{id}/tasks/{t}/stop` | `{}` | `{ok}`; 404 | `:284` |
| `done` GET `/sessions/{id}/tasks/{t}/output` | – | `{text, truncated}` | `TaskOutput` |
| `done` POST `/sessions/{id}/takeover` | `{}` | `{session, former?{holder, pid, interrupted}}` | `:296` |
| `done` GET `/sessions/{id}/subagents` | – | `{subagents[SubagentInfo{id, title?, entries?, startedAt?, updatedAt?, prompt?, running?}]}` | `SubagentsResponse` |
| `done` GET `/sessions/{id}/subagents/{ag}/entries` | – | `{entries}` | `EntriesResponse` |
| `done` GET `/sessions/{id}/file` | `path` | raw bytes + MIME; 404 / 413 | `APIClient.file` |
| `done` GET `/sessions/{id}/images/{key}` | – | raw bytes, immutable | `Data` |
| `done` GET `/search` | `q, limit=200` | `{results[ContentHit{id, hits, latest?, snippets[{uuid, role, time?, text}]}]}` | `:415` |
| `done` GET `/commands` | `session=` or `cwd=` | `{commands[SlashCommand{name, description, argumentHint?, aliases?, builtin?}]}` | `CommandsResponse` |
| `done` GET `/sessions/{id}/mcp` | – | `{live, servers[McpServer]}`; 409 | `McpResponse` |
| `done` POST `/sessions/{id}/mcp/{name}/reconnect` | `{}` | `{ok}` | – |
| `done` GET `/fs/dirs` | `path, hidden=1` | `DirListing` | `:361, 458` |
| `done` GET `/fs/recent` | – | `{dirs}` | `:463` |
| `done` GET `/fs/git` | `path` | `GitInfo{isRepo, root?, current?, branches?, dirty?, worktrees?}` | `:441` |
| `done` POST `/fs/mkdir` | `{path}` | 201 `{path}` | `:470` |
| `done` GET `/github/issue` | `repository, number, kind` | GitHub subset; 400 / 502 | `GitHubIssueDetails` |
| `done` GET `/sessions/{id}/events` (SSE) | `tail=60&compress=gzip` + `gen&since`, or `after` | per-session events | `SessionController.swift:122` |
| `done` GET `/sessions/{id}/entries` | `before` or `beforeUuid`, `limit=300` | `{entries, hasMore, gen}` | `EntriesPage` |
| `done` POST `/sessions/{id}/messages` | `{text, images?, steer}` | 202 `{ok, queued?}`; 400 / 409 / 502 | `:398` |
| `done` DELETE `/sessions/{id}/queue/{qid}` | – | `{ok}`; 404 when already sent | `:415` |
| `done` POST `/sessions/{id}/fork` | `{text?, images?}` | 201 SessionSummary | `:432` |
| `done` POST `/sessions/{id}/interrupt` | `{}` | `{ok}`; 409 | `:447` |
| `done` POST `/sessions/{id}/permissions/{req}` | `PermissionDecision` | `{ok}`; 400 / 409 | `:573` |

- `done` Server routes the client never calls: `GET /sessions`, `GET /sessions/{id}`, `GET /layout`, `POST /agents/{a}/upgrade/cancel`, `/healthz`.
- `done` Errors always come back as `{error: "<localized>"}`.

**Global events:**

| type | payload | Swift type |
|---|---|---|
| `done` `sessions` | `{sessions}` | `SessionsEvent` |
| `done` `session` | `{session}` | `SessionEvent` |
| `done` `removed` | `{id}` | `RemovedEvent` |
| `done` `agents` | `{agents[AgentInfo]}` | `AgentList` |
| `done` `models` | `{models}` | local type |
| `done` `usage` | `{usage}` | local type |
| `done` `agentUsage` | `{agent, usage}` | local type |
| `done` `layout` | `{layout}` | local type |

**Session events:**

| type | payload | Swift type |
|---|---|---|
| `done` `snapshot` | `{gen, entries, hasMore, session, partial, permissions}` | `SnapshotEvent` |
| `done` `delta` | `{gen, anchor, anchorSeq, entries, session, partial, permissions}` | `DeltaEvent` |
| `done` `entries` | `{gen, entries}` | `EntriesEvent` |
| `done` `partial` | `{partial\|null}` (`Partial{messageId, index, type, name?, text?, size}`) | `PartialEvent` |
| `done` `session` | `{session}` | `SessionEvent` |
| `done` `permission` | `{permission}` (`PermissionRequest{id, toolName, displayName?, title?, description?, input, suggestions?, blockedPath?, decisionReason?, toolUseId?, createdAt}`) | `PermissionEvent` |
| `done` `permissions` | `{permissions}` | `PermissionsEvent` |
| `done` `permission_resolved` | `{id}` | `PermissionResolvedEvent` |
| `done` `notice` | `{level, text}` | `NoticeEvent` |

**Core types** (`Models/Wire.swift`)
- `done` `SessionSummary`, `:75-160`, fields:
  - `diff` `id, title, cwd, project, gitBranch?, entrypoint?`
    - *Port:* entrypoint omitted (server does not send it); Source row reads agentSource only
  - `diff` `createdAt, updatedAt, state, live, pid?, activity?, lastSummary?, preview?`
    - *Port:* pid omitted from Summary (server does not send it); inspector pidText ready if it appears
  - `done` `model?, effort?, permissionMode, lastModel?, appliedEffort?, context?{percent, tokens, max}`
  - `done` `tasks?[BackgroundTask], closesAt?, pending, costUsd?, messages, managed, error?`
  - `done` `tag?, parentId?, subagentCount?, worktree?, sshHost?, cwdExists?, mainDir?, seenAt?`
  - `done` `external?{busy, background?, holder}, queued?[{id, text?, images?, at?}]`
  - `done` `agent?, agentSource?, requiresHandoff?, agentOptions?`
- `done` Derived on `SessionSummary`: `status`, `shownState`, `statusText`, `nativeID`, `resumeCommand`, `isUnseen`, `busyTasks`, `agentTasks`.
- `done` `Entry` / `Block`: see C11 and E1.
- `diff` `WireDate`: ISO with or without fractions; fractions are trimmed to milliseconds. **An unparseable date decodes as 1970.**
  - *Port:* Dates kept as strings; Date.parse(...) || 0 gives 1970 in sorting; isUnseen with an unparseable date is false rather than 1970-based
- `done` `JSONValue.pretty`: sorted keys.

## (2) Local files

`diff` Base directory `$BINARY_CLIENT_DIR`, else `~/Library/Application Support/Binary/`. Writes are atomic.
*Port:* BINARY_ELECTRON_DIR, else ~/Library/Application Support/Binary, the native app's folder, taken over at first launch (src/main/migrate.ts: the native data renamed to "Binary (macOS app backup YYYY-MM-DD)", "Binary Electron" moved in, marker client.json); writes atomic

| File | Shape | Notes |
|---|---|---|
| `diff` `servers.json` (0600) | `[{id, name, url, token}]` | – **Port:** 0600, adds `local` key |
| `done` `appearance.json` | `{fontSize, inspector, language, mode, performanceHUD, style, wheelGlide}` | – |
| `done` `shortcuts.json` | `{action: [chord text]}` | overrides only |
| `done` `sidebar.json` | see WP-D persistence | – |
| `done` `drafts.json` (0600) | `{"<server>/<session>" \| "new-session": text}` | – |
| `done` `projects.json` | `[Project]` | ISO dates |
| `done` `new-session.json` | `{last?, folders{"uuid\|folder": StartConfig}, hidden[]}` | – |
| `done` `projects-sync.json` | `{uuid: ms}` | – |
| `done` `cache/<server>/sessions.json` (0600) | `[SessionSummary]` | directory 0700 |
| `done` `cache/<server>/transcripts/<session>.json` (0600) | `CachedTranscript` | – |
| `done` `cache/<server>/images/<session>-<key>` (0600) | raw bytes | – |

Also:
- `diff` UserDefaults: `sidebarWidth`, `showSidebar`, `inspectorWidth`, `usageServer`.
  - *Port:* Kept in each page's localStorage (sidebarWidth, showSidebar, inspectorWidth, usageServer)
- `done` Read-only: `$BINARY_HOME/server.json` (or `~/.binary/server.json`).
- `done` External command: `gh auth token`.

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
