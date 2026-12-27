# Binary for macOS (Electron)

Binary.app, the macOS client, built with Electron. It began as a port of the
native SwiftUI client and replaced it (same name, same bundle id
`dev.binary.client`, same settings folder). It talks to binaryd over its HTTP
API and event streams. Long transcripts and the session list are
virtualized, so no frame and no update does work in proportion to the total
number of rows. "The Swift client" below (and in source comments) means the
former native app, whose behavior PARITY.md records; its sources were removed
on 2026-12-21 and can be read at commit `06549ec`.

## Architecture

```
main process (src/main)          network utility process (src/net)        renderer (src/renderer, sandboxed)
  settings folder, servers.json    one ServerConnection per server           Preact + signals for the UI around
  (tokens, 0600), This Mac  ──────▶  GET /info, SSE /events (reconnect)  ◀──▶  the two hot views, which are plain
  discovery, client file IPC        session streams (gen/since resume)  port   classes: session list, transcript
  window, app:// protocol           REST calls; holds every token              transcript worker: entries -> rows
```

- **Tokens** live only in the main process (in `servers.json`) and the
  network process. The page never sees one. Its CSP allows no network
  access, and it addresses servers by id. A token passes through the page
  only once, when a user types it into Add Server.
- **Networking** runs in a `utilityProcess`. Each renderer gets one end of a
  `MessageChannel` straight to it, so traffic never goes through the main
  process. The protocol is typed in `src/shared/protocol.ts`. The network
  process parses every event to track `gen` and `lastSeq`, then forwards
  transcript entries as JSON text (`entriesJson`). The renderer's main thread
  hands that text to the transcript worker unparsed.
- **Wire types** are in `src/shared/wire.ts`. They are written out rather
  than imported, so this package builds without the server's dependencies.
  `npm run check:wire` type-checks them against the server's own sources
  (`test/wire-compat.ts`; needs `cd ../server && npm ci`). A changed or
  missing field on either side fails that check.
- **State.** `state/session-list.ts` is an incremental model. Each session is
  a node that knows its root list (a sorted array: Pinned, a group, a project
  folder, a server's ungrouped rows, a flat list, the Activity View timeline),
  its nesting parent, and what it adds to its ancestors' counters (pending,
  running, children). A session update re-classifies that node, moves it with
  a binary search and a splice, and walks up its ancestors; its descendants
  are visited only when what they depend on changed (the parent's group,
  folder or visibility); mirrors are re-decided for that session id only.
  Facet counts and header sums are kept as running totals. Time-driven moves
  ("just now" ending, the 3-day Recent window closing) come from a timer
  heap, one session at a time. Rows are never materialized: display blocks
  (a header, a slice of a root list with the rows expanded under some roots,
  footer lines) know their row counts and heights, so a frame costs the
  blocks plus the rows in view. A new query, filter, sort or grouping
  rebuilds. `state/sidebar-organizer.ts` holds `sidebar.json` (options,
  folds, pinned / archived per server, the group order) and syncs pinned,
  archived and the group order with the servers (`PUT /layout`, the `layout`
  event: newer stamp wins, the first sync is a union). `state/session.ts`
  is one open session's controller. Chrome-level state uses
  `@preact/signals`, so a summary update re-renders only the header and the
  composer that read it.
- **Transcript** (`renderer/transcript/`) is built from the benchmark
  prototype's renderer:
  - Its own virtualizer (`transcript.ts`), with heights in a Fenwick tree
    and one read/write pass per frame. Items are keyed by a position that
    never changes (a page of history counts down from the first row), in a
    tree with room at both ends (`fenwick.ts` `SlotTree`), so a page costs
    O(log n) per new row and renumbers nothing.
  - Rows are anchored across history pages, measurements, resizes and open /
    close; following the end (within 40 pt) keeps it in view through
    viewport changes. Heights are measured while idle, before a row shows.
  - Mouse wheel glide (`glide.ts`, Settings → Appearance "Glide mouse wheel
    scrolling", `wheelGlide`, on by default; PARITY E11): a plain wheel's
    notch moves 2.5 × Chromium's step (40 px on macOS, so 100) and eases out
    over 0.2 s; notches during a glide add to its target. A notch is told
    from a trackpad by Chromium's `wheelDeltaY` (whole multiples of 120 for a
    wheel, 3 × the pixel delta for precise devices); the page cannot see
    `hasPreciseScrollingDeltas`, and Electron's `input-event` does not carry
    it. The notch scrolls to the target at once through the virtualizer
    (`Transcript.wheelTo`: a user scroll that also mounts the rows between
    where the view shows and the target), and the column's transform, a Web
    Animation, eases from where it showed to none on the compositor: a busy
    main thread does not stall it, and anchoring, older pages and following
    the end move offset and drawing together. Measuring ahead looks in the
    glide's direction first. Trackpads, keys, the scroll bar, find and jumps
    are Chromium's and the virtualizer's as before; any of them ends a glide.
    The listener is not passive, so the first event of a trackpad gesture
    waits for the main thread (Chromium keeps the rest of an uncancelled
    sequence off it); with the setting off nothing is installed.
  - Markdown is parsed once, in the worker (`markdown.ts`): a port of the
    Swift client's line parser for blocks (so the same text gives the same
    blocks), markdown-it for inline styles. Streaming re-parses only the open
    end (`stableCut`: the last block, or the last two while the last line can
    still change what the one before holds).
  - `items.ts` maps entries to rows as the Swift `TranscriptBuilder` does,
    pairing tool results with their calls. It does this incrementally, with
    append, prepend, in-place update and remove operations, and answers find.
  - Row DOM: `rows.ts`; around it `pane.ts` (find bar, "Latest"),
    `find.ts` / `find-view.tsx`, `images.ts` / `image-viewer.tsx`,
    `source.ts` (the shared worker, `TranscriptSource`, `EntriesSource` for a
    read-only transcript without paging).
  - Plug-in points for later packages: `tools/registry.ts`
    `registerToolInput(name, render)` for a tool card's input; `markdown.ts`
    for the Markdown renderer (rows, streaming, notification and card bodies
    all go through it); `Transcript.hooks` for link clicks, "View output" and
    subagent links.
  - Tool cards (`tools/registry.ts`, `tool-info.ts`): every tool of the Swift
    `ToolInputView`, the Codex and Antigravity names (decisions in
    `tool-info.ts`), Swift's pretty JSON (`"key" : value`, sorted keys). A
    card's body is built when its row opens.
  - Links (`tools/links.ts`, `shared/file-links.ts`): `installLinkHook(t, ctx)`
    routes a transcript's links (paragraphs, lists, quotes, tables; in a
    subagent's conversation against its session): any scheme
    but `file` goes to the system (`bridge().openExternal`, script and data
    URLs refused), the rest is a server path (percent-decoded, `#…` and
    `:line[:col]` dropped) for the file preview.
  - File preview (`tools/file-preview.tsx`, `src/main/file-preview.ts`): a
    sheet with a sandboxed `<iframe>` (`allow-scripts` only: an opaque
    origin, no access to the app or `window.binary`) on
    `binary-file://<grant>-c/<path>` (`-r` for absolute paths). The main
    process answers every request of that frame, the page's relative assets
    included, with `GET /sessions/{id}/file?path=` through the network
    process (`MainToNet` `file`), adds a CSP that allows nothing but its own
    scheme, and cancels the frame's requests to http(s) and ws(s). A grant
    names one session and lives while the sheet is open. Text that isn't
    HTML (Markdown, CSV) shows as plain text; kinds Chromium only downloads
    (a Word file is `application/octet-stream`) and PDF (Chromium's viewer
    is a plugin, which a sandboxed frame never loads) show "Couldn't open
    the file". "Open in Default App" / "Show in Finder" for servers on this
    machine (by host, as the sidebar decides) take the grant, not a path.
  - Subagent links (`tools/subagents.ts`, rules in `tools/subagent-match.ts`):
    `subagentFor(list, input)` matches a Task / Agent call to the session's
    subagents (`state/subagents.ts` `subagentsOf`) by `agent_id`, the
    prompt, then the title; `installSubagentHooks(t, ctx)` wires a
    transcript's `hasSubagent` / `openSubagent` (`openSubagent` of
    `state/subagents.ts`) and rebuilds the open cards
    (`Transcript.refreshOpen`) when that session's list changes.
  - Code blocks: Copy is one delegated listener (`tools/copy-code.ts`,
    installed by `main.tsx`).
- **Settings folder.** `~/Library/Application Support/Binary/`, or
  `BINARY_ELECTRON_DIR`. Set as Electron's `userData` before anything opens
  a file (Chromium's profile data lives there too). At first launch
  `src/main/migrate.ts` takes it over: a folder without this app's marker
  (`client.json`, `{"app":"electron",…}`) is the native app's and is renamed
  to `Binary (macOS app backup YYYY-MM-DD)`; then `Binary Electron` (this
  app's folder under its old name) gets the marker and is renamed to
  `Binary`; else a new folder. One atomic rename per step, the state re-read
  after each, so a crash or a second launch never loses either folder. While
  the native Binary or Binary Electron runs (`ps`), nothing moves and the app
  asks to quit them (from a temporary folder, then relaunches). With
  `BINARY_ELECTRON_DIR`, nothing is migrated. The local binaryd is found
  through `$BINARY_HOME/server.json` (default `~/.binary`).
- **Appearance and language** are owned by the main process
  (`src/main/appearance.ts`, `appearance.json`): Mode sets
  `nativeTheme.themeSource`, so pages, menus and dialogs agree; Language
  switches the main process's strings and the network process's
  `Accept-Language`, and every connection and open session stream reconnects.
  Each window mirrors it (`state/appearance.ts`) and rebuilds its whole UI on a
  language switch (the root is keyed on `lang`).
- **Settings** is a window of its own (`src/main/settings-window.ts`, 700×600,
  not resizable), like the Swift Settings scene: it stays beside the main
  window while a change shows there, outlives a closed main window, and ⌘,
  (menus package: call `openSettings(tab?)`) brings the same one forward. It
  loads the same page with `?view=settings` and has its own network port.
  Windows hear each other's client-file writes (`bridge.onFileChanged`).
- **App shell** (`src/main/`): one instance per settings folder (a second
  launch brings the first forward); on macOS closing the last window keeps
  the app running and the Dock icon reopens it on the same session
  (Windows and Linux quit, having no Dock to come back from). The main
  window's frame is saved in `window.json`; its minimum size is 1040×560
  with the inspector setting on, 760×560 off. Quitting asks every window to
  write what it holds (`onFlush`, `renderer/app/lifecycle.ts`), runs main
  process hooks (`onQuit`, `src/main/lifecycle.ts`), then flushes the cache.
- **Notifications and the badge** (`session-watch.ts`, `notifier.ts`): the
  main process holds its own port to the network process, so they work with
  no window open. A session update costs one comparison and moves that
  server's pending count; a full list recounts that server only. Badge:
  the Dock label on macOS, `app.setBadgeCount` on Linux, a taskbar overlay
  dot ("N pending") on Windows.
- **Performance overlay** (View → Show Performance, ⌥⌘P, `performanceHUD`
  in `appearance.json`; `renderer/app/performance-hud.ts`,
  `src/main/performance-hud.ts`, arithmetic in `shared/performance.ts`): four
  lines 10 px inside the transcript's top right corner (below the find bar
  while it shows; the same corner of the detail with no session), ignoring
  the pointer, over the new-session, welcome, empty and loading views too;
  values are `–` for the first second. FPS: `requestAnimationFrame`
  callbacks in the last second (measured back from the newest frame, so a
  frame about a second old counts in the second before) / the refresh rate
  of the window's display; Frame: the longest interval and the
  dropped frames (bench/SPEC.md) of that second, warning / danger colors;
  Main: the renderer main thread's CPU time over the last second (`ps -M` on
  macOS, `/proc` on Linux, none on Windows; the benchmark's `mainBusyMs`
  quantity; no debugger: the production app has none, and the end-to-end
  drivers and the benchmark own the page's one CDP client); Memory: the
  physical footprint of every process `app.getAppMetrics()` lists, each read
  with `footprint` (one process per update, so a process is re-read every few
  seconds: `footprint` costs some 60 ms of CPU per process). While it shows, a
  1 px compositor animation keeps frame callbacks coming on every refresh, as
  the benchmark's keepalive does; per frame the page stores one timestamp,
  twice a second it updates four text nodes in a box measured once (the value
  column as wide as `00.0 ms · 00 dropped`) and then fixed in size and fully
  contained (not anchor-positioned: an anchored box lays out its containing block
  again). Off, nothing of it runs. Labels are not translated.
- **Menus and shortcuts** (`menu-template.ts`, `menu.ts`, `shortcuts.ts`,
  `renderer/app/shortcuts.ts`): the main process owns `shortcuts.json`
  (changes only, the Swift format) and builds the application menu,
  rebuilt on a shortcut or language change, its items enabled in place as
  the main window's actions register. The page reads the configurable keys
  itself (Latin layout via `KeyboardEvent.code` when the typed character
  isn't Latin, nothing while an input method composes, a key whose action
  can't run is left to the field); menu accelerators are display-only on
  Windows and Linux, and on macOS a press the menu also sees runs once
  (`RunDeduper`). Other windows forward keys to the main window. On Windows
  and Linux, ⌘ in `shortcuts.json` is Ctrl and ⌃ is the Windows / Super key.

## The packaged app

```bash
make app                                        # from the repository root: dist/Binary.app
OUT=/tmp/be UNIVERSAL=1 node scripts/package-mac.mjs   # elsewhere, arm64 + x86_64
```

`scripts/package-mac.mjs` assembles the bundle from the Electron in
`node_modules`, with no packaging dependency:

- `build.mjs --production` (no benchmark, no source maps, the page and its
  workers minified) and a `package.json` without `devDependencies` go into
  `Contents/Resources/app.asar` (`scripts/asar.mjs`), whose header hash is in
  `Info.plist` (`ElectronAsarIntegrity`).
- `Electron.app` is copied with its executable and four helpers renamed
  (`Binary`, `Binary Helper (Renderer)`, …), bundle ids `dev.binary.client`
  (the native app's, so notification and local network permissions and the
  Dock position carry over) and `dev.binary.client.helper.*`, the version
  from `package.json`, the local-network usage string and none of the
  camera, microphone or Bluetooth ones.
- The icon is `build/icon.icns` (the Binary icon; `build/icon.png` is its
  512 px rendering).
- Left out: Electron's default app and icon, Chromium locales other than
  English and Chinese, the benchmark, source maps, `node_modules`. Electron's
  licenses are in `Contents/Resources`. About 250 MB on disk, nearly all of it
  Electron Framework. binaryd is not bundled (the native build copied a
  `dist/binaryd` nothing produced or used; the server runs from `server/`).
- Fuses (`scripts/fuses.mjs`): `ELECTRON_RUN_AS_NODE`, `NODE_OPTIONS` and
  `--inspect` / SIGUSR1 are off; the app loads only from the checked
  `app.asar`; `file://` has no extra privileges.
- Signed ad hoc with the hardened runtime (`scripts/entitlements.plist`: JIT
  and Electron's own frameworks only; no debugger attachment, no `DYLD_*`).
- No test code (`src/build-flags.d.ts`, `src/main/hardening.ts`): the
  production build sets `__BINARY_TEST_BUILD__` to false, so the end-to-end
  driver loader (`BINARY_ELECTRON_E2E`), the `window.__binary…` hooks, the
  test-only folders (`BINARY_ELECTRON_IMPORT_DIR`, `BINARY_ELECTRON_APP_DATA`)
  and devtools are removed as dead code, and nothing at run time can turn
  them on; `--remote-debugging-port` / `-pipe` end the app. The archive is
  checked before signing (`scripts/app-archive.mjs`, also
  `test/production-bundle.test.ts`) and the build fails if any of it is
  there. No auto-update, telemetry or crash reporting.
- The test bundle, for the end-to-end runs against a packaged app:
  `PACKAGE_TEST=1 OUT=<folder> npm run package` builds "Binary Test.app"
  (bundle id `dev.binary.client.test`, default settings folder "Binary
  Test") with the hooks and the loader. It needs `OUT` and refuses the
  repository's `dist/`.
- `NAME="Binary pr-12" BUNDLE_ID=dev.binary.client.try.pr-12` builds a copy
  under another name and id, to run beside the installed app
  (`scripts/try-branch.sh`); another name needs another id.

On first run with no settings to take over it finds "This Mac" from
`~/.binary/server.json`. While a backup of the native app's folder exists,
Settings → Servers → "Import Servers from the macOS App Backup…" (also in
the − / + bar's ⋯ menu; neither shows without a backup) reads the newest
backup's `servers.json` at that moment only, lists names and addresses (the
page never sees a token), and adds the servers not already here (same id or
same address) with the native ids (`src/main/import.ts`). `make update`
rebuilds the app when `client-electron/` changed and reopens it if it was
running from `dist/`.

**Log**: `<settings folder>/logs/binary.log`, rotated at 1 MB with
three old files kept; Help → Show Log in Finder (`src/main/log.ts`). It has
the start line, what the first launch's migration did, main-process
warnings and errors, uncaught exceptions,
crashed or hung renderers and helpers, the network process's output with
each server going online or offline (name, host and the reason), and the
pages' console errors (first line, 300 characters). Saved tokens, `Bearer …`
and `bin_…` are replaced by `[token]`; no message text, transcript or file
content is logged; over 200 lines a minute are only counted. (A folder moved
from `Binary Electron` keeps its old `binary-electron.log` files beside the
new log.)

## Run against a sandbox (never the real servers)

```bash
cd server && npm ci && npm run build && cd ..          # binaryd, for the sandbox
node bench/fixtures/generate.mjs mixed-5k               # a long synthetic transcript
cd client-electron && npm ci && npm run build
node test/e2e/sandbox.mjs --port 7399                   # prints BINARY_HOME=… and the token
BINARY_HOME=<printed> BINARY_ELECTRON_DIR=/tmp/be-client npm start
```

The sandbox has its own home, port, `HOME`, `CLAUDE_CONFIG_DIR` and
`CLAUDE_CODE_TMPDIR`. It holds 1,500 generated sessions plus the fixture as a
real transcript, a session with a subagent (its transcript under
`subagents/`) and a task notification whose output file exists, and runs
the server tests' fake Claude Code (`server/test/fake-claude.mjs`):
- prompts containing "permission" ask for approval;
- prompts containing "slow" run long enough to be interrupted;
- prompts containing "background" start background tasks (a shell task and a watcher).

Add `BINARY_ELECTRON_BACKGROUND=1` to open the window without taking focus.

## Test

```bash
npm run typecheck && npm test          # unit tests (node:test, TypeScript run directly)
npm run check:wire                     # wire types against the server's
                                       # (npm test includes test/real-server.test.ts: a sandbox binaryd on a free port; needs the server built)
npm run e2e                            # sandbox binaryd + the app (test/e2e/drive.cjs), offline and back (cache.cjs), the composer twice (composer.cjs: drafts survive), the app shell (shell.cjs),
                                       # the session list with a second sandbox on port+10 (sidebar.cjs, twice: folds kept across a restart),
                                       # new sessions, projects, the directory browser and Agent settings (newsession.cjs, with 1,000 projects and 3,000 folders timed),
                                       # the inspector, subagents, task output and plan usage (inspector.cjs),
                                       # every tool card, Markdown Copy, file links and the isolated file preview (tools.cjs),
                                       # the mouse wheel glide measured on and off beside Chromium's wheel and a trackpad gesture (glide.cjs; E2E_GLIDE_OUT=<file> keeps the numbers),
                                       # the performance overlay: ⌥⌘P, its lines and place, the pointer through it, its cost, off from the menu (perf.cjs; E2E_PERF_OUT=<file>),
                                       # the first launch's migration on made-up native and Binary Electron folders under a temporary Application Support (migrate.cjs)
E2E_PORT=7402 E2E_ONLY=shell node test/e2e/run.mjs                                 # the shell run alone, on another port
PACKAGE_TEST=1 OUT=$PWD/out npm run package && E2E_APP="$PWD/out/Binary Test.app" E2E_PORT=7430 node test/e2e/run.mjs   # every run against the packaged test bundle
                                       # (import.cjs: Import Servers from the macOS App Backup… with a made-up backup folder and a second sandbox)
BINARY_HOME=$(mktemp -d) BINARY_ELECTRON_DIR=$(mktemp -d) BINARY_ELECTRON_BACKGROUND=1 \
  BINARY_ELECTRON_E2E=$PWD/test/e2e/sidebar-perf.cjs node_modules/.bin/electron .   # list under load (usage footer shown): grouped, by project, status filter, changing search
node ../bench/run.mjs --stack electron-app                                         # transcript benchmark
BENCH_INSPECTOR=1 node ../bench/run.mjs --stack electron-app --out /tmp/b.json    # the same, with the real inspector column beside it (summary updated every second)
BENCH_WHEEL_GLIDE=0 node ../bench/run.mjs --stack electron-app                     # the same without the wheel glide's listener and layer (on by default, as in the app)
BENCH_PERFORMANCE_HUD=1 node ../bench/run.mjs --stack electron-app                 # the same with the performance overlay shown; each segment's extra.performanceHud has what it showed
```

## What exists

- Servers:
  - "This Mac" is discovered on first run.
  - Add Server takes a URL and token and tests the connection.
  - The first launch takes over the native app's and Binary Electron's settings (`src/main/migrate.ts`).
  - Import Servers from the macOS App Backup… adds the native app's servers, with their ids.
  - Several servers can connect at once, each showing a status dot, an
    offline message and Reconnect.
- Session list (PARITY WP-D):
  - The server picker scopes the list, search, status counts and new sessions to
    one server or all visible servers. Switching keeps the current chat open.
  - Filter and Sort combines Recent, Follow-up, All, Archived, agent and
    status filters, and four sorts. The quick status buttons and Activity
    View by day are available alongside it.
  - Settings → Sidebar controls project grouping, row icons, status tags,
    Follow-up and history visibility. Settings → Servers controls which
    servers appear in the picker. Projects sit under their server. When a
    server has starred projects, the rest fold into Other Projects.
  - Search: local matches at once, content matches (`GET /search`) after
    250 ms with snippets that open the session at the message.
  - ⌘/⇧-click batches, double-click rename, ↑/↓ in the list, reveal on a
    selection made elsewhere; context menus and prompts for every action;
    drag sessions onto Pinned or a group, drag groups to reorder.
  - Mount points: `sidebar/slots.ts` `usageFooter` (under the list);
    `state/sidebar-projects.ts` `provideSidebarProjects()` (saved and
    starred projects; until provided, project sections are named by folder
    and Star / Edit / Delete are left out of the menus).
- Session view:
  - The transcript shows every row kind of the Swift client: user bubbles
    (long-text cut, images and the viewer), assistant Markdown, thinking,
    collapsed tool lines and cards, notifications, app events, pills, the
    compaction summary, results, activity and streaming rows.
  - History pages load automatically near the top.
  - Live entries and streaming partials appear as they arrive.
  - The view sticks to the bottom; "Latest" brings it back.
  - Find in the conversation (⌘F, ⌘G, ⇧⌘G) and jump to a message (`jumpTo`).
  - Permission cards: tool (Allow / Always Allow / Deny with a reason; Allow once or for this turn for Codex and Antigravity), question and plan cards; ⌘↩ answers the first card.
  - Header: window title, "Provider · project · server", the title menu (fork, rename, copy id / resume command / folder, take over, stop), the offline icon, the inspector toggle.
  - Exactly one bottom bar: view-only, agent unavailable, handoff, or the composer.
- Composer (`renderer/composer/`):
  - Drafts in `drafts.json` (0600; 0.5 s then 0.8 s, flushed through `app/lifecycle.ts` `onFlush`), attachments per session in memory.
  - Text field grows 1–12 lines (`field-sizing`), IME-safe keys, placeholder rules, slash commands and `/mcp`, queued chips with Edit, stop, Fork and Continue Here, banners.
  - Attachments by "+", paste (Finder files, then text, then one image) and a drop anywhere on the view; images decoded, resized and re-encoded in `image-worker.js` (HEIC and TIFF through the main process's decoders).
  - Controls bar (full / compact / icons), mode and model menus, context, cost, the effort popover; steps (`interrupt`, `lowerEffort`, `raiseEffort`, `previousModel`, `nextModel` actions) and their HUD.
  - Reusable for the new-session screen: `MessageBox` and `AttachmentStrip` (`input.tsx`) with a `ComposerBuffer` and `Attachments`, `ControlsBar` (`controls.tsx`) over a `ControlsModel`, `SettingSteps` and `StepHud` (`steps.ts`) over a `StepSource`, `StepHudView` (`effort.tsx`); the draft key `new-session` (`drafts.ts`).
- Cache, resume, offline (`src/net/cache.ts`, `src/net/transcript-state.ts`):
  - The network process keeps the cache under `cache/<server>/` (0700 / 0600):
    transcripts (30 per server in memory with 600 entries, 200 on disk,
    written 2 s after the last change, on close and at quit), each server's
    session list (shown while connecting), images; 200 MB, least recently
    used first.
  - Opening a session shows the saved copy at once (`refreshing`, with
    "Updating…" or "Offline · saved copy"), then resumes with `after`
    anchors, or `gen` and `since` on reconnects; older pages by `before` or
    `beforeUuid`.
  - Sent messages show at once ("Sending…", "Sent") until the server's copy
    arrives (`state/outgoing.ts`, settled in the transcript worker).
  - Images: `<img src={imageUrl(server, session, key)}>`
    (`shared/protocol.ts`); the main process serves `app://app/image/…` from
    the network process's cache, so the page needs no network access.
  - For other views: `markSeen`, `isViewOnly` / `checkFolder`,
    `setLanguage`, `cacheSize` / `clearCache` in `state/servers.ts`.
- Theme: both styles (Binary, Primary), light and dark, the four text sizes;
  Settings → Appearance; View-menu text size actions in the actions registry.
- New session (`renderer/new-session/`, PARITY WP-I):
  - The screen for `draft`: starting place (parent, template, last place,
    first project, latest session's folder), agent cards, "Child of" chip,
    offline line, ⌥⌘0 hint; the composer from the shared pieces under the
    `new-session` drafts key; server, project, branch (`GET /fs/git`) and
    group menus before the settings in `ControlsBar`; ⌥⌘1…9 / ⌥⌘0; the step
    actions while it shows; `POST /sessions`, then the session is selected.
  - Projects (`projects.ts`, `store.ts`): `projects.json`,
    `new-session.json`, `projects-sync.json`; every window has a store, the
    main window syncs `layout.projects` through `putLayout` (newer wins, the
    first sync takes the union) and also stamps and sends what another window
    changed. `sidebar-provider.tsx` fills the sidebar's projects mount point
    and opens the project editor for it.
  - The project picker (popover), the project editor (sheet), the directory
    browser on the server's filesystem (rows in view only), Agent settings
    (Settings → Agents, or a sheet from the agent cards). Update progress
    comes from the `agents` event; there is no Cancel for an update, as in
    the Swift client.
- Settings window: Appearance, Servers, Agents and Shortcuts tabs, server add / edit / Test Connection / reorder / hide / remove;
  shortcuts recorded on the Latin layout, taken from their owner on Replace,
  the ⌘+arrow switch, Restore Defaults.
- Menus (File, Edit, View, Session, Window, Help) with the configurable
  keys; View → Show Performance (the performance overlay); Toggle Sidebar, Previous / Next session, New Session (the draft in
  `state/navigation.ts`) and Session Info (the inspector setting) registered
  by the window. Only `notify_user` triggers a notification. The Dock badge
  counts unread agent notifications. The sidebar bell opens the inbox.
- Inspector, subagents, task output, usage (`renderer/inspector/`, PARITY WP-H):
  - The column right of the detail (`inspector.tsx`): shown with the
    inspector setting on, no draft and a session open; width 280 × min(scale,
    1.1) until the divider is dragged (240–440, `localStorage` `inspectorWidth`);
    cards Session, GitHub references (mount point), Process or held tasks,
    Organize, Usage, Subtasks, Actions (folded at first; folds are not saved);
    for a subagent: Subagent, GitHub references, Usage, Prompt. Every card reads
    one summary signal through per-row computeds, so a summary update
    re-renders only the rows whose value changed (`renders.ts` counts them).
  - Organize goes through the sidebar's organizer and layout sync
    (`sidebar/controller.ts` `setPinned`, `setArchived`, `setGroup`).
  - A subagent's conversation (`subagent-controller.ts`, `subagent-view.tsx`):
    the session view shows it when the selection names an agent (precedence:
    draft, subagent, session, Welcome, empty), read-only in the same transcript
    through `EntriesSource`, polled every 3 s while the parent is busy and 15 s
    otherwise (`poll.ts`: nothing while the page is hidden), rows replaced only
    when the count or last uuid changed; Refresh is the `refreshSubagent`
    action; images use the parent session.
  - Task output (`task-output.tsx`): `openTaskOutput({server, session, task, title})`;
    every 2 s while the session lists the task, once more after it ends.
    `Transcript.hooks.viewOutput` opens it (`install.ts`).
  - Plan usage (`state/usage.ts`, `usage.tsx`, `usage-model.ts`): from `/info`,
    the `usage` / `agentUsage` events and the network process's 300 s poll; the
    sidebar footer (the `usageFooter` mount point) and the detail popover with
    Refresh (`refreshUsage(server, true)`).
  - Mount points and shared stores for other packages:
    `inspector/slots.ts` `githubReferences.value = Card` (props `{server, session, agent?}`; renders null without references);
    `state/subagents.ts` `subagentsOf(server, session)` (the list, running first then newest; undefined until loaded; subscribes the caller),
    `openSubagent({server, session, agent})`, `loadSubagents(server, session)`;
    `inspector/subagent-view.tsx` `shownSubagent` (the subagent shown, with its parent `session` for file links);
    `state/open-session.ts` `openSession` (the open session's controller as a signal).
- GitHub references (`renderer/github/`, PARITY WP-F) in the inspector:
  `github/slot.tsx` fills `inspector/slots.ts` `githubReferences` with an
  InspectorCard around
  `<GitHubReferences session={controller} card={({ title, count, children }) => …} />`
  for the open session (a subagent's inspector shows none), which
  renders the list inside the card the inspector supplies (title "Pull
  Requests" / "Issues" / "Issues and PRs", count), or nothing when there is
  nothing to list. References come from the network process (`githubReferences`:
  loaded rows, rows the cache trimmed, and the history before them, which
  `scanReferenceHistory` pages back by `beforeUuid` and the cache keeps as
  `referenceHistory`). Details are read from the server (`GET /github/issue`,
  when its info has `githubIssueDetails`), else from api.github.com by the
  main process with the Mac's `gh` login (`src/main/github.ts`; the token
  never reaches the page); 4 at a time, 15 s each, kept 5 minutes (failures
  too). Rows open github.com in the browser; the hover card shows after 220 ms.
- English and Chinese at run time through `tr()`, keyed by the same text as
  `client/Resources/zh-Hans.json`. Strings only the port has get their Chinese
  in `src/zh-Hans.port.json`, which the build merges over the Swift table (that
  table gains no port-only keys); `test/i18n-port.test.ts` fails when a `tr()`
  key has Chinese in neither.

## Where things go

| Area | Files | Shared modules (extend, never fork) |
|---|---|---|
| Theme, components, i18n, settings | `renderer/theme/`, `renderer/ui/`, `styles/kit.css`, `renderer/settings/`, `shared/i18n.ts`, `src/main/appearance.ts`, `src/main/ui.ts`, `src/main/settings-window.ts` | theme tokens, the UI kit, `tr()`, `state/actions.ts`, `state/appearance.ts` |
| Menus, shortcuts, notifications, lifecycle | `src/main/` (menus, dock, single instance), `renderer/app/` | `state/navigation.ts`, `shared/shortcuts.ts`, `state/shortcuts.ts`, `app/lifecycle.ts` |
| Sidebar | `renderer/sidebar/`, `state/session-list.ts`, `state/sidebar-organizer.ts`, `state/sidebar-projects.ts`, `styles/sidebar.css` | `ui/status.ts`, `ui/format.ts`, `ui/title-status.ts` |
| Cache, resume, offline | `src/net/` (cache next to `session-stream.ts`), `state/session.ts` | `shared/protocol.ts` |
| Transcript engine and rows | `renderer/transcript/` (`transcript.ts`, `items.ts`, `prep.ts`) | `prep.ts` layout constants, `ui/format.ts` |
| Tool cards, Markdown, file preview | `renderer/transcript/tools/` (`registry.ts`), `transcript/markdown.ts` | `tool-info.ts`, `Transcript.hooks` |
| Composer, controls, permissions | `renderer/composer/`, `styles/composer.css` | `state/session.ts` |
| Inspector, subagents, tasks, usage | `renderer/inspector/`, `state/usage.ts`, `state/subagents.ts`, `styles/inspector.css` | `transcript/` for subagent transcripts, `state/subagents.ts` |
| New session, projects, agents | `renderer/new-session/` (new) | `composer/`, `main/files.ts` |

## UI kit

Everything a view needs to look like the Swift client. Use these instead of
private buttons, fields or icons; extend them here when something is missing.

### Theme (`renderer/theme/`, generated into `app.css`)

- CSS variables, set for the current style, mode and size (never hard-code a color or size):
  - palette: `--background --sidebar --surface --surface-alt --border --border-strong --hover --selection --selection-text --input --text --text-muted --text-faint --heading --accent --accent-hover --on-accent --focus --user-bubble --user-bubble-border --user-text --code --code-header --inline-code --inline-code-bg --link --link-hover --quote-bar --quote-bg --table-header --table-row --table-row-alt --list-marker --tag --status-chip --success --warning --danger --running --external --shadow`;
  - type scale (px): `--body --callout --caption --small --headline --title --h1 --h2 --h3 --h4 --mono --mono-small --row-title --row-meta`, plus `--base --scale --line-spacing --mono-line-spacing --reading-width`;
  - shape: `--card-radius --control-radius --row-radius --chip-radius --bubble-radius --gutter --send-button`, `--card-shadow`, `--heading-weight`, fonts `--font --font-mono`.
- Continuous corners: add class `continuous` and use the `--card-corner`, `--control-corner`, `--row-corner`, `--chip-corner` or `--bubble-corner` radius.
- `<html data-style="binary|primary" data-size="small|medium|large|xlarge">`; dark comes from `prefers-color-scheme`. Style-specific CSS: `:root[data-style="primary"] .x { … }`.
- In JS: `theme.value` (`state/appearance.ts`: `base`, `size[role]`, `lineSpacing`, `readingWidth`, `shape`, `style`, `lang`), `typeScale(base)` and `shapeOf(style)` (`shared/appearance.ts`), `PALETTES[style][light|dark]` (`theme/palette.ts`). A view whose layout constants depend on the text size reads `theme.value` (the transcript reads its sizes from the theme's CSS variables and measures every row again when the text size or style changes).

### State and helpers

- `appearance`, `setAppearance({style|mode|fontSize|language|inspector|wheelGlide|performanceHUD})`, `lang` signal, `biggerText() / smallerText() / defaultTextSize()`, `togglePerformanceHud()` — `state/appearance.ts`.
- Navigation — `state/navigation.ts`: `selection`, `select(ref)`, `draft` and `newSession({parent?, group?, template?, folder?})` (the new-session screen shows `draft`; selecting a session clears it).
- Shortcuts — `state/shortcuts.ts`: `shortcuts` signal (a `ShortcutSet`, `shared/shortcuts.ts`: `keys(id)`, `owner(chord)`), `chordLabel(chord, platform)`. A view never listens for its own configurable key: it registers the action and the shell's dispatch runs it (and leaves the key to text fields while the action is disabled). The Swift `interrupt` "only while busy" is the action's `enabled`.
- Lifecycle — `app/lifecycle.ts`: `onFlush(fn)` for state a page must write before its window closes or the app quits (drafts); main process modules use `onQuit(fn)` (`src/main/lifecycle.ts`).
- Actions — `state/actions.ts`: `registerAction(id, { run, enabled? })` returns an unregister function; `runAction(id)` (false when unregistered or disabled); `actionEnabled(id)` signal; ids are the shortcuts table's (`ACTION_IDS`). Registered here: `biggerText`, `smallerText`, `defaultTextSize`, `performanceHUD`. `shortcutLabel(...ids)` ("⌘+ / ⌘- / ⌘0") and `withShortcut(text, id)` ("New Session (⌘N)"); the shortcuts package installs the real keys with `setShortcutLabeler(fn)`.
- `tr(english, ...values)`, `language()`, `onLanguage(fn)`, `locale()`, `acceptLanguage(lang)` — `shared/i18n.ts`. Workers get the table as a message (see `transcript/worker.ts` `lang`).
- Hidden servers ("Show in Sidebar") — `state/server-visibility.ts`: `hiddenServers` signal, `canHideServer`, `setServerHidden(id, hide, allIds)`; stored as `hiddenServers` in `sidebar.json` via `bridge().patchFile` (whoever rewrites `sidebar.json` must keep that key or patch only its own keys).
- `bridge()` (`ui/bridge.ts`): the preload API (`shared/bridge.ts`): servers, client files (`readFile`, `writeFile`, `patchFile`, `onFileChanged`), appearance, `showMenu`, `messageBox`, `openSettings(tab?, addServer?)`, shortcuts (`getShortcuts` / `setShortcuts` / `onShortcuts`), the menu link (`reportActions`, `onMenuAction`, `forwardAction`) and the shell (`reportSelection`, `initialSelection`, `onSelect`, `onFlush`).

### Components (`import { … } from '../ui/kit.ts'`)

| Piece | Usage |
|---|---|
| `Button` | `<Button kind="primary\|secondary\|ghost" compact icon="plus" destructive help="tooltip">Save</Button>`; tactile in the Primary style; disabled at 0.45 |
| `IconButton` | `<IconButton icon="xmark" help={tr('Close')} size={26} tint="var(--danger)" active />`; `busy` shows a mini spinner in place of the glyph |
| `RoundButton` | the message box's send / stop: `<RoundButton icon="arrow.up" help={tr('Send')} />`, `kind="stop"` |
| `TextField` | `<TextField value={v} onValue={setV} placeholder onEnter onEscape plain secure />`; 1.5 px focus stroke; placeholder hidden while an IME composes |
| `SecureField`, `SearchField` | token field; search with glass, × clear and Esc to clear |
| `FieldAndButtons` | `<FieldAndButtons field={<TextField…/>}>{buttons}</FieldAndButtons>`, buttons wrap below when narrow |
| `FormSection`, `FormRow` | grouped form: `<FormSection footer="note"><FormRow label="Name">…</FormRow></FormSection>` |
| `Segmented` | `<Segmented value options={[{value, label}]} onChange label />`, ←/→ move |
| `Picker` | pop-up button with a native menu: `<Picker value options onChange compact />` |
| `MenuButton` | dropdown: `<MenuButton items={() => [...]} onPick={(id) => …} icon="ellipsis" iconOnly help="More" />` |
| `Checkbox`, `Switch` | `<Checkbox checked onChange label help disabled />` |
| `Slider` | `<Slider value min max step onChange onCommit ticks />` (base for the effort slider) |
| `Chip`, `CountBadge` | `<Chip text icon tint="warning" />`, `<CountBadge count={n} tint="warning" />` (tint: palette token or CSS color) |
| `IconTile` | `<IconTile icon="hand.raised.fill" tint="warning" size={24} />` |
| `Chevron` | `<Chevron expanded={open} />` (rotates in 0.15 s) |
| `Card` | `<Card fill="surface-alt" stroke radius={8} shadow={false}>…</Card>` |
| `NoticeBar` | `<NoticeBar text onDismiss level="warning\|error\|info" />` |
| `Spinner` | `<Spinner />`, `<Spinner mini />` |
| `StatusChip` | `[status]` chip: `<StatusChip status done lit />`; markup: `statusChipHtml()` (`ui/status.ts`) |
| `StatusDot`, `StatePill`, `ServerDot`, `UnseenDot` | `<StatusDot state live background />` (markup: `statusDotHtml()`), dot + label, server connection dot (`serverDotClass()`), 6 px accent dot |
| `SectionTitle` | headline-styled section title |
| `Icon`, `AgentIcon` | `<Icon name="folder" size={14} />`, `<AgentIcon kind="codex" />` |
| `Popover` | `<Popover anchor={el} open onClose width tallest align>…</Popover>`: below or above (more room), in the window, closes on outside click and Esc, focuses its first field |
| `Sheet`, `SheetButtons` | `<Sheet open onCancel onDefault title width>…<SheetButtons>…</SheetButtons></Sheet>`: Esc cancels, ↩/⌘↩ default action, Tab trapped, focus restored |
| `prompt()` | `await prompt({ title, message, value, placeholder, confirm, secure, valid })` → text or null (alert with a text field); `<TextPrompt>` as a component |
| `confirm()`, `alert()`, `messageBox()` | native message boxes on the window: `await confirm({ message, detail, confirm: tr('Clear Cache'), destructive: true })` |
| `showMenu()`, `contextMenu()`, `below()` | native menu: items `{id, label, checked?, enabled?, accelerator?}`, `{type:'separator'}`, `{type:'header', label}`, `{type:'submenu', label, items}`; resolves to the id or null. `el.oncontextmenu = (e) => contextMenu(e, items).then(run)` |
| `pushLayer()`, `hasLayer()`, `focusFirst()`, `isImeEnter()`, `isPlainEnter()`, `isCommandEnter()` | keyboard layers for custom overlays; IME-safe key tests |
| `cx()` | class names |

Tooltips are native (`help` / `title`, multi-line with `\n`), as SwiftUI's `.help`.

### Icons (`ui/icons.ts`)

Lucide (ISC license), vendored as inline SVG in `ui/icons.generated.ts`
(`scripts/vendor-icons.mjs`), keyed by the SF Symbol names the Swift code
uses: ask for the name you read there. `icon(name, {size, label, class})`
returns SVG markup (for plain-class views), `<Icon>` the component,
`iconUrl(name)` a data URL for CSS masks. `.fill` variants are filled or cut
out; a few (`circle.inset.filled`, `stop.fill`, `app.connected.to.app.below.fill`, …) are drawn by hand.
`test/icons.test.ts` fails when a Swift symbol has no icon: add it to the
script's map and regenerate. Agent marks (`agentIcon('claude'|'codex'|'agy')`,
`agentIconUrl`) are the `BinaryAgents.xcassets` templates.

### Settings window mount points

- `registerSettingsTab({ id, title: () => tr('Agents'), icon: 'cpu', order: 30, render })` (`settings/settings.tsx`); import the registering module from `settings/slots.ts`. `agents` (30) is `new-session/agents-tab.tsx`; `shortcuts` (40) is `settings/shortcuts-tab.tsx`.
- Cache row: `provideLocalCache({ size, clear })` (`settings/local-cache.ts`), installed in `main.tsx` with `cacheSize` / `clearCache` from `state/servers.ts`.
- Open Settings from a renderer with `bridge().openSettings('servers', addServer?)`, from the main process with `openSettings(tab)`.

## Environment

| Variable | Use |
|---|---|
| `BINARY_ELECTRON_DIR` | settings folder (default `~/Library/Application Support/Binary`, migrated at first launch); also the single-instance lock's scope. With it set, nothing is migrated. The Swift client's `BINARY_CLIENT_DIR` is not read. |
| `BINARY_HOME` | where the local binaryd's `server.json` is (default `~/.binary`), as for binaryd and the Swift client |
| `BINARY_ELECTRON_BACKGROUND=1` | windows open and come forward without taking focus (tests) |
| `BINARY_ELECTRON_E2E=<driver.cjs>` | development and test builds only: runs an end-to-end driver; notifications and the badge go to a test hook instead of the system. The production bundle has no such code. |
| `BINARY_ELECTRON_IMPORT_DIR` | development and test builds only: the folder "Import Servers from the macOS App Backup…" reads (the production bundle reads the newest `Binary (macOS app backup …)` folder) |
| `BINARY_ELECTRON_APP_DATA` | development and test builds only: the Application Support folder the default settings folder and its migration use (so tests migrate copies; the running-app check is skipped) |

The Swift client's `BINARY_BENCH_SCENARIO` has no counterpart: the benchmark
is a separate entry (`node ../bench/run.mjs --stack electron-app`).
