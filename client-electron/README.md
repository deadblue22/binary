# Binary for Electron

A port of the macOS client (`client/`) to Electron. It talks to the same,
unchanged binaryd over its HTTP API and event streams. The port exists for
speed. Long transcripts and the session list are virtualized, so no frame and
no update does work in proportion to the total number of rows.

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
- **State.** `state/session-list.ts` is an incremental model. A session update
  re-places only that session: a binary search plus a splice in its section's
  sorted array. Time-driven moves ("just now" ending, the 3-day Recent window
  closing) come from a timer heap, one session at a time. `state/session.ts`
  is one open session's controller. Chrome-level state uses
  `@preact/signals`, so a summary update re-renders only the header and the
  composer that read it.
- **Transcript** (`renderer/transcript/`) is built from the benchmark
  prototype's renderer:
  - Its own virtualizer, with heights in a Fenwick tree and one read/write
    pass per frame.
  - Rows are anchored across history pages and measurements, and heights are
    measured while idle.
  - Markdown is parsed once, in the worker. Streaming re-parses only the open
    last block.
  - `items.ts` maps entries to rows as the Swift `TranscriptBuilder` does,
    pairing tool results with their calls. It does this incrementally, with
    append, prepend, in-place update and remove operations.
- **Settings folder.** `~/Library/Application Support/Binary Electron/`, or
  `BINARY_ELECTRON_DIR`. Never the Swift client's folder. The local binaryd
  is found through `$BINARY_HOME/server.json` (default `~/.binary`).

## Run against a sandbox (never the real servers)

```bash
cd server && npm ci && npm run build && cd ..          # binaryd, for the sandbox
node bench/fixtures/generate.mjs mixed-5k               # a long synthetic transcript
cd client-electron && npm ci && npm run build
node test/e2e/sandbox.mjs --port 7399                   # prints BINARY_HOME=… and the token
BINARY_HOME=<printed> BINARY_ELECTRON_DIR=/tmp/be-client npm start
```

The sandbox has its own home, port, `HOME` and `CLAUDE_CONFIG_DIR`. It holds
1,500 generated sessions plus the fixture as a real transcript, and runs the
server tests' fake Claude Code (`server/test/fake-claude.mjs`):
- prompts containing "permission" ask for approval;
- prompts containing "slow" run long enough to be interrupted.

Add `BINARY_ELECTRON_BACKGROUND=1` to open the window without taking focus.

## Test

```bash
npm run typecheck && npm test          # unit tests (node:test, TypeScript run directly)
npm run check:wire                     # wire types against the server's
npm run e2e                            # sandbox binaryd + the app (test/e2e/drive.cjs), then offline and back (cache.cjs)
BINARY_HOME=$(mktemp -d) BINARY_ELECTRON_DIR=$(mktemp -d) BINARY_ELECTRON_BACKGROUND=1 \
  BINARY_ELECTRON_E2E=$PWD/test/e2e/sidebar-perf.cjs node_modules/.bin/electron .   # list under load
node ../bench/run.mjs --stack electron-app                                         # transcript benchmark
```

## What exists

- Servers:
  - "This Mac" is discovered on first run.
  - Add Server takes a URL and token and tests the connection.
  - Several servers can connect at once, each showing a status dot, an
    offline message and Reconnect.
- Session list:
  - Grouped like the Swift sidebar's defaults: Pinned, groups, then per
    server, with nested children folded.
  - The Recent filter, with "N older hidden · Show more".
  - Status indicators, relative times and `[status]` title chips.
  - Search and selection.
  - Live updates.
- Session view:
  - The transcript shows user, assistant, thinking, tool (paired with its
    result), system and result rows.
  - History pages load automatically near the top.
  - Live entries and streaming partials appear as they arrive.
  - The view sticks to the bottom.
  - Permission cards offer Allow, Always Allow and Deny.
  - Interrupt and Stop Process.
  - A send-only composer.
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
- Light and dark mode follow the system, using the Swift "Binary" palette and
  type scale as CSS variables (`styles/theme.css`).
- Strings are English through `tr()`, keyed by the same text as
  `client/Resources/zh-Hans.json`. That table is copied into the build;
  `?lang=zh` loads it.

## Where things go

| Area | Files | Shared modules (extend, never fork) |
|---|---|---|
| Theme, components, i18n, settings | `styles/theme.css`, `renderer/settings/`, `shared/i18n.ts` | theme tokens, `tr()` |
| Menus, shortcuts, notifications, lifecycle | `src/main/` (menus, dock, single instance), `renderer/app/` | `state/navigation.ts` |
| Sidebar | `renderer/sidebar/`, `state/session-list.ts`, `styles/sidebar.css` | `ui/status.ts`, `ui/format.ts`, `ui/title-status.ts` |
| Cache, resume, offline | `src/net/` (cache next to `session-stream.ts`), `state/session.ts` | `shared/protocol.ts` |
| Transcript engine and rows | `renderer/transcript/` (`transcript.ts`, `items.ts`, `prep.ts`) | `prep.ts` layout constants, `ui/format.ts` |
| Tool cards, Markdown, file preview | `renderer/transcript/tools/` (new), `prep.ts` `toolInputHtml` | `tool-info.ts` |
| Composer, controls, permissions | `renderer/composer/`, `styles/composer.css` | `state/session.ts` |
| Inspector, subagents, tasks, usage | `renderer/inspector/` (new) | `transcript/` for subagent transcripts |
| New session, projects, agents | `renderer/new-session/` (new) | `composer/`, `main/files.ts` |
