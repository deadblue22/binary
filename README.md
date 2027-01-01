# Binary

Binary manages Claude Code, Codex and Antigravity CLI sessions on local and remote machines.

- **binaryd** (server, TypeScript / Node.js): runs on the machine you want to manage (macOS / Linux). Every interaction with Claude Code goes through the **official Claude Agent SDK** (plus the running-session records Claude Code keeps in `~/.claude/sessions`, the same ones `claude agents --json` lists): it doesn't modify Claude Code, doesn't implement internal protocols, and never touches your login credentials.
- **Binary.app** (client, Electron, macOS 13+; in `client-electron/`): connects to several servers at once to view and work with their sessions.
- **Binary for iOS** (client, SwiftUI, iOS 17+; in `client/`): the client on iPhone and iPad, installed from Xcode onto your own device (see [iPhone and iPad](#iphone-and-ipad)).

![Binary screenshot](docs/screenshot.png)

## Choosing an agent

Select an agent before sending the first message on Mac, iPhone or iPad. Use the [session list controls](#filter-sessions-and-browse-activity) to filter by agent or status and browse recent activity across servers. The sliders button opens **Agent settings** for the selected server. Each project remembers its last agent and keeps separate model, effort and permission choices for each one.

| Agent | Server setup | Available history |
|---|---|---|
| Claude Code | The bundled Claude Agent SDK uses the server account’s Claude configuration. | Claude Code sessions from the terminal, IDE, desktop and SDK. |
| Codex | Install `codex` on the server and run `codex login` if needed. | Threads in the current account returned by the Codex App Server, including CLI, IDE, App Server and `exec` threads. |
| Antigravity | Install `agy` on the server and sign in with `agy login --no-browser` if needed. | CLI and ACP sessions. Antigravity App and IDE conversations stay in their original applications. |

Agent settings checks versions when opened. Choose **Check for updates** to bypass the cache and refresh installed agents after installing or signing in. **Update** appears only when a newer release is available. If a service starts with a limited `PATH`, set absolute executable paths in `agentPaths` in `~/.binary/server.json` before starting the server. CLI versions used for integration tests were Codex 0.177.4 and agy 1.5.30. Options depend on the local CLI and account.

**Update** in Agent settings installs the external CLI while sessions continue running. You can start sessions and send messages during installation. Each process keeps its version until it exits. Processes launched after the switch use the updated CLI, including when resuming saved sessions. Only one update per agent can run at a time. Managed servers also update the bundled Claude SDK automatically. Use **Auto-update Claude SDK** in Agent settings to change this for the selected server.

### Permissions and reasoning

| Agent | Default for a new project | Other options |
|---|---|---|
| Codex | Ask for approval | Approve for me delegates reviews to Codex. Strict approval asks about untrusted commands. Read only prevents writes. Full access removes the sandbox and approval prompts. |
| Antigravity CLI | Request Review | Accept edits, Plan mode and Turbo. Auto appears when ACP advertises it and requires terminal sandbox support. Turbo skips tool approvals. |

**Full access and Turbo apply on the server running the agent.** Projects remember these choices for future sessions. Set `allowBypassPermissions` to `false` on the server to disallow both and Claude Code’s Bypass permissions. Finish or interrupt an active turn before switching into or out of Full access or Turbo.

Choose the model before choosing reasoning effort. For example, GPT-6.3-Astra offers Persistent for long-running tasks when the server reports that level. If a model or option is missing, check the CLI version and account on the selected server, then refresh the agent in **Agent settings**.

On Mac and iOS, **Fast** (the lightning bolt on iOS) appears beside the model when the server and selected model support it. It requests fast mode for this session and can use more quota or cost more. Claude Code uses the SDK’s session settings. Codex requests priority service on each new turn. Switching to an unsupported model turns Fast off. New sessions start without a Binary speed override.

### Sending messages and resuming history

A Mac and phone connected to the same binaryd can send, approve and interrupt turns. The first approval decision resolves the request for both clients. While a native turn runs, sending queues the message for the next turn. Choose **Add to current turn** to steer it instead.

When a server restart interrupts a Codex or agy session created in Binary, choose **Resume original** to continue. If messages are queued, **Resume and send** sends them in order. Binary never replays the interrupted turn.

External Codex and agy conversations open as history. Stop the task in its original client before choosing **Resume original**. Binary cannot determine whether another process is still writing. **Continue in a fork** copies the saved history and shares the working directory. Use separate worktrees for independent edits. Binary creates Codex and agy worktrees under `.binary/worktrees` with `codex/` and `agy/` branches.

The Claude-specific features below include transcript indexing for full-text search, slash command discovery, MCP management, subagent inspection and plan usage. Codex and agy support searching list metadata, including the title, folder, group and agent. Codex accepts images and text attachments. Convert PDFs to text before sending them to Codex.

## Features

| | |
|---|---|
| Live view | Lists **all** Claude Code sessions on a machine (those created in Binary, and those opened from a terminal, an IDE or the desktop app), with live status; conversations stream in, including replies, thinking, tool calls and results |
| Sending messages | Continue any session: if no process is running it is resumed automatically (the SDK's `resume`); messages sent while Claude is busy are queued and handled when the current turn ends; you can interrupt at any time |
| New sessions | No dialog: a blank conversation opens on the right, and the session is created when you send the first message. It defaults to the project of your last new session and reuses that project's last branch, worktree, model, effort and permission mode (with worktree selected, each session gets its own). Before sending you can switch project or change these settings below the message box; the options icon on each entry in the project list edits its defaults and environment variables. In the project list, ↑↓ and ↩ pick an entry, ⌘S stars it, ⌘E edits it, and ⌘⌫ (or the x on hover, or a swipe on iPhone and iPad) removes a recent folder from the list on that client until a session starts there again; right-click an entry for the same actions |
| Images and files | Paste, drop or attach images, PDFs, Word and text files in the message box to send them to Claude; click images in the conversation to enlarge them |
| Slash commands | Typing `/` at the start of a message lists the commands and skills Claude Code offers in that session's folder (its own, the user's, the project's, plugins' and MCP prompts), narrowing as you type; ↑↓ choose, ⇥ fills in the name, ↩ runs a command that takes no arguments, ⎋ closes the list (on iPhone and iPad, tap one). Commands only a terminal can run are left out. In a session, `/mcp` lists its MCP servers above the message box with their status (connected, failed with the error, needs sign-in, connecting, disabled); ↑↓ choose and ↩ reconnects one (or click Reconnect), ⎋ closes. Servers that need sign-in still have to be signed in from `claude` in a terminal |
| Model / Effort | Set per session; while the process runs, switching the model or a low–xhigh effort takes effect immediately, and `max` restarts the process automatically before the next turn (the session stays the same) |
| Groups and subagents | Sessions can be organized into groups (Claude Code session tags); sessions the Claude desktop app spawned from another session are nested under their parent; each session's subagents (Task / Agent tool) can be viewed on their own. "Ungrouped Sessions by Project" in the list's menu splits the sessions outside groups into one section per starred project on each server, in the order they were starred and even before they have sessions, with the other projects in an "Other Projects" section that starts folded (sessions in worktrees under `.claude/worktrees` or `.binary/worktrees` count as their repository's). Sections show the saved project's name; the star that shows when hovering a section's header stars or unstars it, and its menu edits or deletes the saved project (or saves a plain folder as one) and archives all its sessions at once |
| Follow-ups | A title that starts with a `[status]` (the `[status]subject` form many project instructions ask Claude to keep, e.g. `[waiting on review]PR 1271`) shows that status as a chip: amber while open, gray once its first word is `done` or `stopped` (older `已完成` / `已停止` titles count too). Open ones stay in Recent however old they are, Show → Follow-up lists just them, and Recent ends each server with "N older hidden · Show more" for the rest |
| Session tools | In sessions Binary starts, Claude can use `get_session` / `set_session_title` to read and change the session title (same names and parameters as in the Claude desktop app), so project instructions that ask it to maintain the title still work |
| Claude in Chrome | Sessions Binary starts get the `mcp__claude-in-chrome__*` tools, as in interactive Claude Code and the desktop app, so Claude can work in your own Chrome with your logins instead of a blank automated browser |
| Permission approval | Approve tool permission requests in the client with Allow / Always Allow / Deny (with an optional reason); `AskUserQuestion` appears as a form of options, `ExitPlanMode` shows the plan for approval |
| Notifications | Only an explicit `notify_user` call can trigger a system notification. The Dock badge shows unread agent notifications. |

### Agent notifications

Claude Code, Codex and Antigravity sessions started or resumed by Binary can call `notify_user` through MCP. Claude uses the `binary` server. Codex and Antigravity use `binary_notify`, scoped to their current connection. No changes to global agent settings are required. Sessions running on an older runtime pick up the tool on their next attachment.

For example, add this instruction to a project or prompt:

> Call `notify_user` when a review is ready, a decision blocks progress, or a release fails. Include a brief title and the action needed. Omit secrets, raw logs and private paths.

```json
{"title":"Review ready","message":"Please choose a rollout date.","priority":"normal"}
```

The title and message are required (up to 80 and 360 characters). Optional priority `high` labels the alert as needing attention. It does not bypass system notification settings. Binary selects the originating session automatically. It accepts one alert per session every 30 seconds and suppresses identical content for five minutes. Acceptance does not confirm delivery.

Approvals, turn completion and errors remain visible in the app without triggering alerts. Clicking an alert opens its session. A focused client already showing that session suppresses the alert. The Mac app must be running and connected. For background delivery to iPhone, configure APNs separately on each server. Alerts go to clients of that server, so only share a server with trusted users.

Open the bell in the Mac sidebar or the iPhone session list to see unread notifications across servers, newest first. Each accepted notification counts once, including several from one session. Viewing a conversation in the foreground marks all its notifications on that server as read, including any that arrive while viewing it. Background loading leaves the inbox unchanged. Open a notification to jump to its conversation. Use the checkmark on Mac or swipe on iPhone to mark one read without opening it. **Mark all as read** applies to the items already listed.

Each server keeps the latest 500 unread notifications, including their text, in its private `sessions.json`. Reading one clears it for every client of that server. Reconnecting restores the inbox silently. Servers configured for APNs also update the iPhone badge when a notification is read on another device or arrives from an older runtime during an upgrade. These count updates have no banner or sound. While the phone is asleep, the badge reflects the last sending server's count. The app totals all connected servers when it reconnects.

Agent notification previews default to off. Enable **Show agent notification previews** in Settings → Appearance on Mac or in Settings on iPhone. When enabled, the agent's title and message may appear on the lock screen. On iPhone the preference is sent to each server on registration, so reconnect after changing it offline.

## Quick start (local)

Requirements: Node.js 22+ (20+ on a machine that only runs the server), and Claude Code signed in (`claude` works in your terminal). Building the app downloads Electron (about 100MB, once) through `npm install` in `client-electron/`. Xcode is needed only for the iOS app and `make test`'s Swift package.

```bash
make all
```

```bash
./server/bin/binaryd serve
```

`make server` runs `npm install` for the official Agent SDK, which bundles an official Claude Code matching the SDK version (about 220MB, installed per platform). binaryd uses it by default, sharing the same login and `~/.claude` configuration as the `claude` in your terminal. To use your own `claude` instead, set `claudePath` in `server.json`.

The pinned version in `server/package.json` and `server/package-lock.json` is the fallback. Each managed binaryd using bundled Claude checks npm shortly after activation and every six hours, even with no client connected. By default it installs newer stable releases on the compatible version line (same minor for 0.x, same major thereafter) without confirmation. A change outside that range needs a compatible Binary release. Dependabot still maintains the repository pin.

The server needs npm on its service PATH and access to the public npm registry. It stages an exact version privately with lifecycle scripts disabled, checks the bundled CLI version and the new runtime's API, then switches new sessions over. Running turns keep their original process. Failed updates leave the serving runtime in place. Compatible SDK updates survive normal server deployments and gateway restarts. The terminal's Claude installation is separate.

**Settings → Agents** shows the Claude Code and SDK versions. Turn off **Auto-update Claude SDK** (`autoUpdateClaudeSdk: false` in `server.json`) for manual updates. **Restore** returns to the bundled version and disables automatic updates. Foreground servers and custom `claudePath` installations keep their existing update behavior.

The first run creates `~/.binary/server.json` (with a random token, mode 0600). Then open the client:

```bash
open dist/Binary.app
```

The client reads `~/.binary/server.json` automatically and adds a server named "This Mac"; no manual setup needed. If you used the earlier native Binary.app or Binary Electron.app on this Mac, see [Settings folder](#settings-folder) for what the first launch does with their settings.

To start the server at login (launchd on macOS, `systemd --user` on Linux; the current `PATH` is recorded so `claude` and the tools it calls can be found):

```bash
./server/bin/binaryd service install
```

### Updating binaryd

For the first upgrade from a single-process service, build the server and run `./server/bin/binaryd service restart --when-idle`. If dependencies need replacing, run `./server/bin/binaryd wait-idle` before `npm install` on that legacy installation. A foreground `binaryd serve` stays single-process for development.

After migration, `make update` pulls fast-forward, rebuilds changed components and runs the service update below for this checkout. It relaunches the Mac app if it was running from `dist`. To apply a local server build:

```bash
(cd server && npm run build)
./server/bin/binaryd service update
./server/bin/binaryd status
```

- **Runtime update.** The gateway keeps client connections open and starts an isolated copy of the new build. Running turns, approvals, queued messages, background tasks and active swarm workers stay with their existing process. New sessions use the new runtime after it passes startup checks. Each old session moves over when idle. A failed startup leaves the previous build serving requests.
- **Gateway update.** If the gateway itself changes, clients reconnect briefly. The replacement gateway reads `runtimes.json` and reconnects to the existing processes over private Unix sockets. The previous runtime keeps its Agent connections.
- **Incompatible update.** A breaking change to the internal protocol or shared storage format requires an idle restart. Changes to server settings such as the access token or listening address also wait for idle. Agent toggles still take effect immediately. `service update --timeout 30` limits the idle wait to 30 minutes. Direct `binaryd upgrade` refuses incompatible builds. Bump `PROTOCOL` or `STORAGE` in `server/src/control.ts` when older runtimes cannot safely coexist.

`status` shows the gateway PID, the active build and any draining processes with their session IDs. The service keeps a separate copy of code and dependencies under `$BINARY_HOME/runtimes` for each live version. Allow space for overlapping builds. The gateway removes old copies after use. `service uninstall` stops managed runtimes only when idle. Killing the gateway alone leaves them running.

### Building the app

```bash
make app                                    # dist/Binary.app (arm64)
make app UNIVERSAL=1                        # arm64 + x86_64
make app OUT=/tmp/elsewhere                 # another folder
```

`make app` (`client-electron/scripts/package-mac.mjs`) builds the bundle from the Electron in `client-electron/node_modules`: bundle id `dev.binary.client`, signed ad hoc with the hardened runtime, no test code, no auto-update, telemetry or crash reporting. `make electron` is the old name of `make app` and goes away in the next release. Details, the test bundle and the end-to-end runs are in `client-electron/README.md`.

### Settings folder

The app keeps its settings in `~/Library/Application Support/Binary` (see [Client local files](#client-local-files)). That was the native Binary.app's folder, and the Electron app used `~/Library/Application Support/Binary Electron` before it took the name, so the first launch sorts them out before it opens any file:

1. If `Binary` exists and was not written by this app (it has no `client.json` saying `"app": "electron"`), it is the native app's: it is renamed to `Binary (macOS app backup YYYY-MM-DD)` (with ` 2`, ` 3`… if that name is taken). Nothing in it is changed or deleted.
2. If `Binary Electron` exists, `client.json` is written into it and it is renamed to `Binary`: servers, sidebar layout, appearance, shortcuts, drafts, cache, window position and logs carry on as they were.
3. Otherwise a new, empty `Binary` is made, and "This Mac" is added from `~/.binary/server.json`.

Each step is a single rename, so quitting or a crash at any point leaves both sets of settings whole under one of their names, and the next launch finishes the job. While the native Binary.app or Binary Electron.app is still running, nothing is moved: the app asks you to quit them and try again. With `BINARY_ELECTRON_DIR` set, the app uses that folder and moves nothing.

When a backup exists, Settings → Servers → "Import Servers from the macOS App Backup…" (also in the ⋯ menu under the server list) reads the backup's `servers.json` at that moment only, lists names and addresses, and adds the servers not already there (same id or same address) with their ids and tokens.

To undo: quit Binary, rename `Binary` back to `Binary Electron`, then rename the backup back to `Binary`; each older app then finds its folder as before (and the next launch of this app moves them again). The native app's bundle id is the same as this app's (`dev.binary.client`), so notification and local network permissions and the Dock position carry over in either direction.

## Managing remote servers

1. Install Node.js 20+ and Claude Code on the server, and sign in using Claude Code's own flow: run `claude` once to log in; on headless machines, use `claude setup-token` to create a long-lived token and set it as the `CLAUDE_CODE_OAUTH_TOKEN` environment variable. Binary never reads or stores these credentials.
2. Deploy and install as a service (copies the source, runs `npm ci` on the server to install the platform's SDK and Claude Code and builds, all next to the running version; then applies the service update described above and prints the token. `--now` skips the wait for a legacy service):

   ```bash
   server/scripts/deploy.sh devbox
   ```

   It installs to `~/binaryd` on the server by default; a second argument picks another directory. Run it again to upgrade; the previous version is kept as `~/binaryd.prev`. To keep it running after you log out, run `sudo loginctl enable-linger $USER` on the server.

3. Connect. By default the server only listens on `127.0.0.1:7350`. **The token is equivalent to shell access on that machine; never expose it to the internet over plain HTTP.**

   - **Tailscale (recommended)**: when both machines are on the same tailnet, use `tailscale serve` to give it an HTTPS address reachable only inside the tailnet (the certificate is issued by Tailscale, and binaryd still listens only locally; changing the serve config needs root, or run `sudo tailscale set --operator=$USER` first):

     ```bash
     sudo tailscale serve --bg --https 7350 http://127.0.0.1:7350
     ```

     Use `https://<machine>.<tailnet>.ts.net:7350` as the address in the client. To turn it off: `sudo tailscale serve --https=7350 off`.

   - **SSH tunnel**:

     ```bash
     ssh -N -L 7351:127.0.0.1:7350 devbox
     ```

     Use `http://127.0.0.1:7351` as the address in the client. If the tunnel drops (for example after the computer sleeps), set it up again.

   - Or serve HTTPS directly with `binaryd serve --listen 0.0.0.0:7350 --tls-cert cert.pem --tls-key key.pem`.

   Then in the client, go to "Settings → Servers → +", enter the address and token (printed by `binaryd token` on the server), click "Test Connection", then "Add".

## iPhone and iPad

`client/iOS` is an iOS 17+ SwiftUI app. It shares the Swift models, networking, stores and conversation views under `client/`, and has its own phone navigation, session list and settings. It isn't on the App Store: you build it and install it on your own device.

Requirements: Xcode with the iOS SDK, and [XcodeGen](https://github.com/yonaskolb/XcodeGen) (`brew install xcodegen`), which generates the Xcode project.

```bash
make ios                                # simulator build
client/scripts/build-ios.sh --device    # build (optimized), install and launch on the connected iPhone
```

To install on a device, sign in to Xcode with an Apple ID first (Xcode → Settings → Accounts; a free Personal Team works, but what it signs runs for 7 days, then install again), turn on Developer Mode on the phone (Settings → Privacy & Security), and the first time, trust the developer under Settings → General → VPN & Device Management. The script uses the first team Xcode knows and the first paired device; `BINARY_TEAM=<team id>`, `BINARY_IOS_BUNDLE_ID=<bundle id>` (default `dev.binary.ios.<team id>`) and a UDID after `--device` override them.

The session info sheet reads GitHub issue and pull request titles and status through the binaryd server that owns the session. For private repositories, install GitHub CLI (`gh`) on that server and sign in to github.com as the account running binaryd. The phone uses its existing Binary connection. Older servers still support public repository details through GitHub directly.

**Connecting.** binaryd listens only on `127.0.0.1` by default, which the phone can't reach, so give each server an address it can. Tailscale is the simplest (install it on the phone too); on the Mac or server:

```bash
sudo tailscale serve --bg --https 7350 http://127.0.0.1:7350
```

Then in the app, Settings → Add Server → Paste from Clipboard takes what `binaryd token` prints (with Universal Clipboard, copy it on the Mac); change the URL to `https://<machine>.<tailnet>.ts.net:7350` and Test Connection.

**Optional iOS push notifications.** For direct installs from a paid developer team, set the local signing defaults once in this checkout. Replace TEAMID with the team ID shown in Apple Developer.

```bash
git config --local binary.iosTeam TEAMID
git config --local binary.iosPush 1
client/scripts/build-ios.sh --device
```

The build uses a development provisioning profile, even for Release. Check its expiry and reinstall with the same team and bundle ID before it expires. Changing teams normally creates a separate app with separate settings. Use `BINARY_APNS=0` to build without the push entitlement.

In Apple Developer, create a **Sandbox, Topic Specific** APNs key limited to this bundle ID. On each trusted binaryd host that should send alerts, create `$BINARY_HOME/apns` (default `~/.binary/apns`, mode 0700). Store the downloaded key as `key.p8` and add `config.json` in that directory, both mode 0600. Keep the key outside the repo and the app. Substitute the exact IDs and bundle ID:

```json
{"teamId":"TEAMID","keyId":"KEYID","topic":"dev.binary.ios.teamid","environment":"development"}
```

Start the updated server with those files present. If adding or changing configuration on the same running build, use `./server/bin/binaryd upgrade --force` on a managed server to load it. Allow notifications on the phone and connect over HTTPS. The app registers its device token with each matching server over the authenticated API. Registrations renew on connection and expire after 30 days without refresh. APNs receives an event label and server and session IDs for navigation. Alerts include the supplied title and message only for devices that opted into previews. Tapping an alert opens the session. The server needs outbound HTTPS to `api.sandbox.push.apple.com`.

**How it differs from the Mac client:**

| | |
|---|---|
| Layout | Tap the conversation title to pin, rename or start a child session. Tap ⓘ for details. The sheet remembers open sections. Subtasks shows active Swarm workers first. |
| Conversation turns | Tap the list beside ⓘ to preview prompts and answers, newest first. Tap a prompt to jump to it or the bookmark icon to save it on this device. Load earlier messages to reach older turns. |
| Session list | Use the server menu in the status row to focus on one server. Swipe right to pin, left to archive. Pinned sessions appear once and empty groups keep their headers. Tap the match count in search results for more excerpts. |
| Settings | Use **Show and Sort** for grouping, sorting and managing groups. **Settings → Session List** controls visibility and filters for other apps. **Settings → Servers** includes agent settings. |
| Plan usage | Tap the rings beside Settings at the top of the session list. The top arc shows five-hour usage, the bottom arc weekly usage. A single limit uses the full ring. Tap the server name to switch servers, the arrows to switch between countdowns and reset times, or Refresh to update the selected server. Antigravity shows weekly limits first, with separate rows for Gemini and Claude & GPT. |
| Message box | Return inserts a new line. Tap + to attach files or paste images. Tap an image before sending to preview it. Swipe the controls below the message to reach model, Fast and effort settings. |
| Background | Only `notify_user` triggers alerts. Configured servers use APNs. Other servers use local notifications while iOS still allows the app to run. Returning to the app reconnects and catches up. |
| Not on iOS | Menu keyboard shortcuts, drag and drop, multiple selection, Finder actions; files linked in messages open in the preview sheet only |

The app keeps its settings, projects and cache in its own container, in the same files as the Mac client, separately from it.

## Using the client

### Layout
- The sidebar and the info panel on the right are split panes; drag the dividers to resize them, and the widths are remembered. ⌘B shows / hides the sidebar.
- On the left is the session list (in sections by server), in the middle the conversation, on the right the session info panel (toggle with ⌥⌘I or the button at the right of the toolbar).
- The session title is in the toolbar; click it for an actions menu: rename, copy Session ID / resume command / working directory, stop process.
- Permission mode, model and effort are below the message box, collapsing into icons when the window is narrow.

### Appearance (Settings → Appearance)
- Language: English (default) / Chinese. Takes effect immediately; activity descriptions, errors and notifications from the server switch too.
- Style: Binary (default, cool gray with indigo) / Primary (colors and type settings based on the [Primary](https://github.com/primary-theme/obsidian) theme for Obsidian, using only its color values and style parameters; Inter / Cascadia Code are used automatically if installed).
- Mode: System / Light / Dark.
- Text size: Small / Medium (default) / Large / Extra Large, also adjustable with ⌘+ / ⌘- / ⌘0.
- Glide mouse wheel scrolling (on by default): in the conversation, each mouse wheel step travels 2.5 times the system's line step and eases to a stop over 0.2 s; off, a step travels the system's line step, eased over 0.15 s rather than jumped. Trackpads are not affected.
- View → Show Performance (⌥⌘P, off by default; saved as `performanceHUD` in `appearance.json`) puts a small panel in the top right corner of the conversation, updated twice a second: `FPS` (frames delivered in the last second / the display's refresh rate; frames are counted even when nothing changes, so an idle window reads e.g. `120 / 120`), `Frame` (the longest frame interval in the last second and the dropped frames, as `bench/SPEC.md` counts them; orange when a frame was dropped, red past four refresh periods), `Main` (the share of the last second the window's main thread was busy) and `Memory` (the physical footprint of all the app's processes). It ignores the mouse, and costs nothing while off.

### Filter sessions and browse activity

On Mac, iPhone and iPad, select an agent above the list to narrow the results. The **waveform** menu shows each status and its count. Select **Running** or click the play icon and count when visible. Use the × on the status bar to clear the filter. Status filters combine with search and agent selection. They include matches in collapsed groups, older sessions and the archive.

Choose **Show and Sort → Activity View** to see all unarchived sessions across servers, newest activity first. A server label identifies the source when several servers are connected. Pinned sessions keep their pin and stay in chronological order. Child sessions appear as individual rows.

The list uses the device’s local calendar. **Today** and **Yesterday** come first. **Last 7 days** covers days 2–6 before today, **Last 30 days** covers days 7–29, and **Older** covers the rest. Empty sections disappear. Turn off Activity View to restore the previous grouping and sort order.

### Sidebar: status, groups, pinning, archiving, sorting

| Sidebar indicator | Meaning |
|---|---|
| Pulsing | Running / starting |
| Orange badge | Waiting for approval or an answer (when a parent row is collapsed, its child sessions' pending approvals are counted on the parent) |
| Hollow green circle | **Idle · process running**. The process is ready for another message. |
| Solid green dot | **Idle · background tasks running**. A shell or monitor is still active. |
| No activity indicator | Idle session with no active process |
| History clock | Imported history. Confirm handoff before sending. |
| Pause circle | Interrupted Binary turn. Resuming releases any queued messages. |
| Pulsing purple | Another program (Claude desktop app, tmux, terminal, IDE) is running this turn |
| Red | The last start or run failed |

Running includes active turns in other programs and ongoing subagents or workflows. On Mac, **Filter by status → Hide Sessions from Other Apps** hides active external turns and Claude conversations created elsewhere that Binary has never run. The same option is in **Settings → Sidebar**. Opening or renaming a conversation leaves its source unchanged. Resuming it in Binary brings it back. The separate **Hide External History** option controls read-only agent history. Both green indicators have separate filters. Check the tooltip or **Held by** in the info panel to see which program has the session open.

Each session takes a single row; activity descriptions and errors are in the tooltip and the info panel.

- **Server sections**: click a server header to collapse or expand it (⌥-click collapses all other servers; the context menu has "Collapse Others" and "Expand All"). A collapsed header still shows the session count, how many are running and how many await approval; opening a session in it expands it automatically, search still finds its sessions, and ⌥⌘↑ / ⌥⌘↓ skip collapsed servers.
- **Hiding duplicate copies**: the Claude desktop app syncs a copy of SSH sessions to the local machine, with the same session ID. When another online server has the same session, the local view-only copy is hidden and the session is shown under the server it actually runs on (even if it's view-only there too). The end of the section has a row "N copies hidden · Show", and the view menu has a matching toggle; copies reappear when that server goes offline. Opening a copy jumps to the session on the other server and keeps the parent/child links recorded by the desktop app.
- **Pinned and groups span servers**: at the top is "Pinned", then the groups, each holding sessions from all servers, with a small tag on each row naming its server (hidden when there is only one server). Groups with the same name are the same group; a group is still stored as a tag on the session's own server, so dragging a remote server's session into a group tags it on that server. The group order is kept on the servers (newer binaryd) so every client shows the same; collapsed state and newly created empty groups are saved locally; renaming and ungrouping apply to all servers. The "+" at the right of a group header creates a new session in that group, defaulting to the server and directory of the group's most recent session.
- **Server sections**: hold only sessions that are not grouped and not pinned.
- **Search** (⌘K) matches titles, directories, content previews and group names. On Mac, switch between **All**, **Titles** and **Messages**. Each conversation shows one matching message. Click the count to preview up to three matches, then click a preview to jump to it. Use ↑/↓ to browse, Return to open and Escape to clear the search.
- **Show and sort** (menu at the top right): Recent (activity in the last 3 days, running, awaiting approval or pinned) / Follow-up / All / Archived. Sort by recent activity, creation time, title or project directory.
- **Groups**: a group is a session tag, stored on the server (written to the transcript), so every client sees it. Right-click "Move to Group", or drag a session onto a group header; drag it to "Ungrouped" to remove it. Right-click a group header to rename, move up / down, collapse or ungroup it, or drag headers to reorder; the "Organize" card in the info panel can change it too.
- **Pin, archive**: from the context menu or the toggles in the info panel. Kept on each session's server (newer binaryd), so the Mac and the phone show the same; the newest change wins, and what a client had pinned before its servers kept it is added to theirs. With older servers they stay on this client. Archived sessions appear in Archived, search and status results. In the grouped list, they also reappear while awaiting approval.
- **Multiple selection**: ⌘-click or ⇧-click, then right-click to pin, archive or move to a group in bulk; you can also drag them together.

### Nesting: child sessions and subagents
- Rows with child sessions or subagents can be expanded, styled like the Claude desktop app: children are indented one level, joined to the parent with a thin line and a "╰" corner, with the status dot at the end of the row.
- Child sessions come from two places: "New Child Session" in Binary, and sessions the Claude desktop app spawned from another session (review rounds, for example).
- Child sessions and subagents are sorted by recent activity, with the relative time at the end of the row. When there are many subagents, only the latest 5 are shown by default, with a final row "Show all N subagents".
- Opening a subagent shows it read-only in the same view as the main conversation, refreshing every 3 seconds while the parent session runs (⌘R to refresh manually); "Back to Parent Session" returns. In the conversation, an expanded Task / Agent tool card has "Open Subagent Conversation".
- Jumping to a nested item from a notification, a Task card or "Back to Parent Session" expands the parent row and scrolls it into view.

### Sessions held by another program

For **Codex and Antigravity CLI**, use the [handoff and fork controls](#sending-messages-and-resuming-history). A history clock indicates that Binary cannot verify activity in the other client. These sessions do not increase the running count on a collapsed project. After a restart, Binary does not replay interrupted prompts.

The following behavior applies to **Claude Code**.

- Binary can always keep talking in such a session: when it's idle (including when only background tasks are left), messages are sent directly. A hint above the message box says that to continue over there, first close and reopen it there (in tmux / a terminal, quit claude and resume), otherwise that side won't see the conversation from Binary.
- While the other side is running a turn, messages you send are queued and sent in order when that turn ends. Queued messages appear above the message box and can be cancelled with ✕; those sent from here can also be edited with ✏ (taken back into the message box).
- The menu next to the send button has "Fork and Continue Here": it makes a copy with the same directory, settings and group to continue in Binary, nested under the original session, leaving the original untouched.

### New sessions, projects, child sessions
- ⌘N creates a new session. At the top of the dialog is "Project"; clicking it picks where the session runs in two steps: the server first (its URL, project count and whether it's online), then that server's projects and recently used folders (a folder whose sessions are all archived is left out). With a single server the first step is skipped. "New Project…" (⌥⌘0) opens the editor for the server in view, and starred projects (⌥⌘1…9) skip the list. Hover over a row to star or edit it; starring a recent directory saves it as a project.
- The blank screen shows ⌥⌘0 (new project) under the title in faint text, so the shortcut is visible without opening the menu bar.
- A project = name + server + folder + branch + whether to use a worktree + environment variables. Projects are kept on the server they belong to, so every client (the Mac app, the iPhone) has the same ones and the same stars; a server older than this keeps them on each client only. When editing, pick the folder with the remote directory browser; branches come from the server's git info (branch and worktree are unavailable outside a git repository). "Delete Project" only removes the saved project, not the folder.
- The new-session dialog can also change the branch and worktree just for this session:
  - With worktree checked, Claude Code creates `.claude/worktrees/<name>` on `claude/<name>`. Codex and agy use `.binary/worktrees/<name>` on `codex/<name>` or `agy/<name>`. All start from the selected branch.
  - Without worktree but with another branch selected: first switches the directory to that branch; if the directory has uncommitted changes, the server refuses and explains why.
  - A directory not yet saved as a project can be saved with "Save as Project…".
- For sessions running in a worktree, the info panel shows the worktree path.
- Choose "New Child Session…" from the sidebar context menu or the info panel (under "Organize" on Mac and "Actions" on iOS). The child inherits the parent’s directory and group and appears beneath it.

### Conversation navigation on Mac

Each mark in the left margin represents a user message. Hover to preview the question and reply, or click to jump. Scroll over the marks to browse long conversations. The upper arrow loads earlier turns. The bookmark on a preview saves that turn locally. Click the bookmark above the marks to cycle through saved turns in this session.

### Images and files
- Add images with the "+" at the left of the message box, paste screenshots or copied images / image files with ⌘V, or drag images into the conversation area; thumbnails appear above the message box and can be removed one by one, up to 20 per message. The text can be empty when there are images.
- Images are downscaled locally before sending (long edge at most 2000px); PNGs over about 3.5MB are converted to JPEG; GIF / WebP up to 5MB are sent as is.
- PDFs, Word (.docx) files and text files (plain text, Markdown, JSON, source code, CSV, …; UTF-8 only) attach the same way and go to Claude as documents (a Word file as its text; images and layout in it are not sent), shown in the conversation as "📎 name". On iPhone, the + menu has a Files entry. Limits follow Claude's: 20 attachments per message, 5MB per image, 32MB in total (the base64 size, so about 24MB of files).
- Images in the conversation show as thumbnails; click to enlarge, then copy or "Open in Preview". The server caches images only in memory (48MB per session) and rereads them from the transcript after a restart; if they can't be read, "Image unavailable" is shown.

### View-only sessions
- On Mac, **Restore session** in the missing-folder bar lets a Claude session use another existing absolute path on the server. For a missing `.claude/worktrees/<name>`, it can also recreate the original path on the recorded local branch (defaults to `claude/<name>`) or on a new branch from freshly fetched `origin/main`. This keeps the session ID and history. Git cannot recover uncommitted files this way. SSH mirrors remain read-only.
- Sessions the Claude desktop app runs on other machines over SSH (it mirrors their transcripts locally, so they appear in the list too), and sessions whose working directory no longer exists on this server, are view-only: the sidebar row has a marker at the end (a globe for SSH, an eye for a missing directory), the message box is replaced by a read-only note, and the info panel shows the location.
- To work with sessions on an SSH machine, deploy binaryd on that machine (see "Managing remote servers").

### Conversation
- The first message appears as soon as you send it. While the server prepares the session, you can draft the next message. If creation fails, the composer restores the original text, attachments and any new edits. If you already switched away, the next blank new session in the same app run offers the draft again.
- In the message box, start a line with `1. ` or `- ` and type an item. A new line (⇧↩ or ⌥↩ on Mac, Return at the end of the draft on iPhone and iPad) continues the list with the next number or bullet, keeping the indentation. Start a new line on an empty item to leave the list. On Mac, ↩ alone still sends.
- Consecutive paragraphs, headings and lists within a message can be selected together by dragging; code blocks, quotes and tables are selected on their own.
- Links in messages that point to files (images, HTML, PDF, SVG, text; paths may be relative to the session directory) open in Binary's file preview, including files on remote servers; CSS, images and so on that an HTML file references from the same directory load too. Local files can also be opened with "Open in Default App" or "Show in Finder". Web links open in the browser as usual.
- Collapsed tool calls and thinking are a single line of faint small text, consecutive ones packed tightly together, so the main text is easier to read; click to expand into the full card. Two or more shell commands in a row that succeeded fold into one line ("Ran 5 commands"), which opens to show them; a command still running or failed keeps its own line. Web addresses written out in a message open as links, also in your own messages; full-width punctuation after one stays outside the link.
- Press **⌘F** to find text in the current conversation (including subagents). Search loads earlier history, lists matching messages newest first, and highlights keywords (orange in the selected message, yellow in other matches). Tool and thinking content are excluded by default and can be enabled separately in Search Options. Search expands and marks the selected message, and wraps with **⌘G** / **⇧⌘G** (next / previous); Escape in the search field closes it. **⌘K** searches sessions in the sidebar. If history cannot be loaded, the search bar indicates that results cover loaded messages only.
- While a session runs, the view follows new content when you're at the bottom; scrolling up won't pull you back down, and "Latest" appears at the bottom right.
- Unsent text in each session's message box is kept across switching sessions and restarting Binary (attached images are kept only until Binary quits).
- Long conversations open with only the latest 60 messages fetched and rendered; click "Load earlier messages" at the top to load more, a chunk at a time.
- On Mac and iOS, up to eight other sessions per server keep streaming without being marked as read. Running turns, approvals, queued messages and background work take priority. Idle sessions keep their connection for up to 30 seconds for quick switching. When iOS suspends the app, streams catch up on return.
- Local cache: recently opened conversations are saved locally and show instantly when reopened, with a small "Updating…" note at the top ("Offline · saved copy" when the server can't be reached); the server only sends what's new since the cache. Each server's session list and the images in conversations are cached too, so at launch the sidebar first shows the last list. Switching sessions on a slow remote server is almost instant.
- User messages are bubbles on the right; tool calls are expandable cards (Edit shows a diff, Bash the command and output, TodoWrite the checklist); Markdown supports headings, lists, quotes, copyable code blocks and tables.
- Completion notices for background tasks and agents appear as a single line (bell icon, red on failure). Click the notice to expand its result, or use **View output** on a shell task notice to read the command log while the file is still available.
- Events injected by the Claude desktop app (updates from linked sessions, messages from other sessions, CI status, scheduled tasks) appear as a dimmed line, each with its own icon; click to see the body.
- Cards for permission requests, questions and plan approval stay pinned above the message box: Allow / Always Allow (adopting the rules Claude Code suggests) / Deny (with an optional reason); `AskUserQuestion` shows as options, `ExitPlanMode` shows the plan.

### Keyboard shortcuts
| Shortcut | Action |
|---|---|
| ↩ / ⇧↩ or ⌥↩ | Send / new line (while an input method is composing, ↩ still confirms the candidate) |
| ⌘N | New session |
| ⌥⌘0 | New project, in the new-session screen |
| ⌥⌘1…9 | Starred projects, in the new-session screen |
| ⌘K | Search sessions |
| ⌘F | Find in the conversation |
| ⌘B | Show / hide sidebar |
| ⌥⌘↑ / ⌥⌘↓ | Previous / next session (↑ / ↓ also work when the sidebar has focus) |
| ⌘P | Pin or unpin the open session, including while typing a message |
| ⌥⌘I | Show / hide session info panel |
| ⌥⌘P | Show / hide the performance overlay |
| ⌘. | Interrupt the current turn |
| ⌘↩ | Allow a permission request / submit an answer / approve a plan; create in the new-session dialog |
| ⌘R | Refresh subagent conversation |
| ⌘[ / ⌘] or ⌘← / ⌘→ | Lower / raise effort |
| ⌘↑ / ⌘↓ | Previous / next model |
| ⌘+ / ⌘- / ⌘0 | Bigger / smaller / default text size |

These are the defaults. Settings ▸ Shortcuts changes most of them: click a key to record another, × to remove it, ↺ to restore it. "Use ⌘+arrows as shortcuts" turns all four ⌘+arrow shortcuts off at once, so they move the cursor in text fields as elsewhere on macOS; ⌘[ / ⌘] still step the effort. ↩, ⌘↩, Esc and the project picker's keys are fixed. Changes are saved in `shortcuts.json` next to the other client settings.

### Model, effort, permission mode

For Codex and Antigravity, changes apply to the next turn. See [Permissions and reasoning](#permissions-and-reasoning).

For Claude Code, the server checks the model list when a client connects if there has been no check in the last hour. It checks hourly while clients stay connected and pushes changes automatically. Choose "Custom…" to enter any model ID or alias. "Default" means using Claude Code's own setting. While the process runs, switching the model or a low–xhigh effort takes effect immediately, and `max` restarts the process automatically before the next turn (the session stays the same).

- Click the effort below the message box to open the adjustment panel: the large text is the current level, colored on a gradient from blue at low to orange at max; the row below is the model, which opens the model menu; below that is a slider that snaps to the levels the server provides and commits on release. The ↺ at the top right restores "Default".
- With "Default", it shows what that actually is: below the message box and in the info panel it reads "Default · Medium" or "Default · Opus 5.5" (the effort and model actually in effect on the last turn), and the slider in the panel is dimmed at that level; before any turn has run, it reads just "Default" and the slider sits in the middle.
- Context and plan usage: below the message box is a context progress bar for the current session (turning to a warning color above 80%); "Usage" in the info panel has a full-width bar and token counts. The Mac sidebar shows a usage ring for each agent on the selected server. The upper third shows five-hour usage and the lower two thirds show weekly usage. A single limit fills the whole ring. Hover over a ring or focus it to see that agent’s usage and reset times. Use **Refresh** in the panel to update usage for the displayed server. The server icon switches servers and also shows the refresh panel on hover or focus when no rings are available. Refreshing can start a temporary Claude process without sending a prompt or saving a session. API-key accounts may have no plan limits.
- The "Process" section lists background commands, subagents, monitors and workflows. On Mac, click the status below the message box to open the info panel. Hover over the idle status to see when an unused process will close. The session title menu can stop the whole process even when the "Process" section is hidden. ⌘. interrupts only the current turn and leaves background tasks running.
- A background shell's **View output** button opens a copyable log that refreshes every two seconds while the command runs. The viewer shows up to the last 64 KiB of output.
- ⌘↑ / ⌘↓ cycle through the newest available version of each model family. Antigravity groups Gemini and Claude separately. The highlighted model takes effect after the last press when the overlay closes. Use the model menu for Default or older versions.
- ⌘[ / ⌘] (also in the Session menu) step one level at a time, stopping at low / max; starting from "Default", they step from the level actually in effect, or, if that's unknown, ⌘] goes to high and ⌘[ to medium. The new level briefly appears above the message box, and repeated presses commit only once after a 0.3-second pause.

| Permission mode | Description |
|---|---|
| Ask every time (default) | Tool calls that need permission are sent to the client for approval |
| Accept edits (acceptEdits) | File edits are approved automatically; everything else still needs approval |
| Plan mode (plan) | Read-only planning; submits a plan for approval when done |
| Auto-approve (auto) | Decided by Claude Code's classifier |
| Don't ask (dontAsk) | Actions not pre-authorized are denied outright |
| Bypass permissions (bypassPermissions) | Allows everything; can be disabled with `allowBypassPermissions: false` in `server.json` |

### Client local files

All under `~/Library/Application Support/Binary` (change the directory with `BINARY_ELECTRON_DIR`; see [Settings folder](#settings-folder) for how it was taken over from the native app): `client.json` (marks the folder as this app's), `servers.json` (server list and tokens, mode 0600), `appearance.json` (style, mode, text size, language, panel visibility, wheel glide, performance overlay), `drafts.json` (unsent draft text per session, 0600), `projects.json` (projects: name, server, folder, branch, worktree, environment variables, starred, last used; a copy of what the servers keep, with `projects-sync.json` noting when each server's list last changed), `sidebar.json` (sort order, filter, and per server: collapsed state, pinned, archived, group order, collapsed and expanded state; pinned, archived and the group order are also on the servers), `cache/<server id>/` (local cache, directory 0700 and files 0600, readable only by the current user: `transcripts/` with the latest 200 entries of each conversation, `sessions.json` with the last session list, and `images/`; capped at 200MB in total, evicting least recently used; the bottom of Settings → Servers shows its size, and "Clear Cache" empties it), `shortcuts.json` (changed shortcuts only), `window.json` (the main window's frame), `new-session.json` (the new-session screen's last choices), `logs/binary.log` (see [Troubleshooting](#troubleshooting)), and Chromium's own profile data (`Local Storage/`, `Preferences` and the like). One copy of the app runs per folder: opening it again brings the running one forward.

### Troubleshooting

- **Log**: `~/Library/Application Support/Binary/logs/binary.log` (Help → Show Log in Finder), rotated at 1MB with three old files kept. It records the start, warnings and errors, crashed or hung windows and helper processes, each server going online or offline with the reason, and what the first launch did with the settings folders. Tokens are replaced by `[token]`; messages, transcripts and file contents are never logged.
- **"Quit Binary (the macOS app) … first" at launch**: the native Binary.app or Binary Electron.app still runs and the settings folders have not been moved yet; quit it and choose Try Again.
- **A server shows offline**: Settings → Servers → select it → Test Connection says why (address, token, TLS); the log has the same reason.
- **The app does not open from Finder**: it is signed ad hoc; right-click it and choose "Open" the first time.

When connected to an older server (without the groups, child sessions or subagents APIs), the related UI is hidden automatically.

## Server configuration

`~/.binary/server.json` (change the directory with `--home` or `BINARY_HOME`):

| Key | Default | Description |
|---|---|---|
| `name` | hostname | Name shown in the client |
| `listen` | `127.0.0.1:7350` | Listen address; can be overridden temporarily with `--listen` |
| `token` | randomly generated | Access token (`Authorization: Bearer …`) |
| `agentPaths` | server `PATH` | Optional executable paths, e.g. `{"codex":"/opt/bin/codex","agy":"/opt/bin/agy"}` |
| `agents` | all enabled | Server-wide switches for `claude`, `codex` and `agy`. Set a key to `false` to disable it. |
| `claudePath` | bundled with the SDK | Use your own Claude Code install instead (compatibility not guaranteed if versions don't match) |
| `idleTimeoutMinutes` | `30` | Minutes before an idle session process closes. Use `0` to keep it open. Background work prevents cleanup. |
| `allowBypassPermissions` | `true` | Allow Claude bypass permissions, Codex Full access and Antigravity Turbo |
| `defaultPermissionMode` | `auto` | Default permission mode for Claude Code |
| `tlsCert` / `tlsKey` | empty | Enables HTTPS when both are set |
| `keepEnv` | empty | Extra `CLAUDE_CODE_*` environment variables passed through to claude |
| `desktopLinks` | `true` | Read parent/child sessions and SSH sessions from the Claude desktop app's session records (read-only, see below) |
| `desktopSessionsDir` | desktop app directory | Location of the desktop app's session records (on macOS defaults to `~/Library/Application Support/Claude/claude-code-sessions`) |
| `chrome` | `true` | Start claude with `--chrome` so sessions can use the Claude in Chrome extension (the browser connected to your Claude account; see below) |

Activity descriptions and error messages from the server follow the client's `Accept-Language` request header (Chinese / English), defaulting to Chinese when it's absent.

Other commands: `binaryd token` (prints the address and token), `binaryd sessions` (lists local sessions), `binaryd service uninstall`.

## API

See the [REST and SSE reference](docs/DESIGN.md). Send `X-Binary-Agents: 1` on the server info, session list and global event requests to include all agents. Older clients receive Claude Code sessions only.

```bash
curl -H "Authorization: Bearer $TOKEN" -H "X-Binary-Agents: 1" http://127.0.0.1:7350/api/v1/sessions
```

```bash
curl -N -H "Authorization: Bearer $TOKEN" http://127.0.0.1:7350/api/v1/sessions/$ID/events
```

## Development

```
server/       binaryd (TypeScript): src/ modules are described in docs/DESIGN.md "3.1 Modules"
              bench/ measurement scripts: SDK read time (session-read), event loop stalls (loop-lag, probe-stalls)
client-electron/  Binary.app, the macOS client (Electron, TypeScript): src/{main,net,preload,renderer,shared}; see client-electron/README.md
client/       the iOS app and the code it shares: the BinaryShared Swift package (models, networking, stores, conversation views)
              and Resources/ (zh-Hans.json, which the Mac app's translations also start from, and the agents' icons)
client/iOS/   the iOS app (XcodeGen project.yml): iOS-only Sources/, plus the shared folders project.yml takes
docs/         design docs
```

```bash
make test
```

Server tests (`node:test`) plug a fake Claude Code (`server/test/fake-claude.mjs`, which speaks the same protocol and writes transcripts in the same format) into the SDK's `pathToClaudeCodeExecutable`. They cover startup, streaming output, permission approval, merging live messages with the transcript, resuming after stop, the `max` effort restart, interrupts, live tracking of external sessions, renaming and groups, worktrees and environment variables, images, fork, session tools, as well as message format conversion, desktop session records, process holder detection and the "recent directories" rules, without calling the real API.

`make test` runs the server tests, the client's type check, unit tests and wire check against the server's types (`client-electron/`: `npm run typecheck && npm test && npm run check:wire`), and the shared Swift package's build and tests (`cd client && swift build && swift test`). The client's end-to-end runs drive the app against a sandbox binaryd (`cd client-electron && npm run e2e`; see `client-electron/README.md`).

Environment variables for the client (development and tests; never your real settings):

| Variable | Effect |
|---|---|
| `BINARY_ELECTRON_DIR=<dir>` | Client settings folder (avoids touching your real settings; nothing is migrated). Also scopes the single-instance lock, so a second copy with another folder runs beside the first |
| `BINARY_HOME=<dir>` | Directory where the local server config is auto-discovered (default `~/.binary`) |
| `BINARY_ELECTRON_BACKGROUND=1` | Windows open without taking focus |
| `BINARY_ELECTRON_E2E=<driver.cjs>` | Development and test builds only: run an end-to-end driver |
| `BINARY_ELECTRON_IMPORT_DIR=<dir>` | Development and test builds only: the folder "Import Servers from the macOS App Backup…" reads |
| `BINARY_ELECTRON_APP_DATA=<dir>` | Development and test builds only: another Application Support folder, so the first launch's migration runs on copies |

To try a pull request or branch without touching this checkout or the installed app, `scripts/try-branch.sh <PR number | branch>` fetches it into its own worktree under `~/Library/Caches/Binary-try`, runs the client's type check and unit tests, builds it as `Binary <name>.app` (bundle id `dev.binary.client.try.<name>`, so the Dock and notifications keep it apart) and runs it beside the installed one with its own settings folder (`replace` runs it with your normal settings instead, `back` returns, `clean` deletes it all; run it without arguments for the rest). It asks before copying `servers.json`, which holds the server tokens.

The iOS app reads its own set for checking the UI in the simulator (see `client/iOS/Sources/App/PhoneDebugHooks.swift` and the shared `DebugHooks.swift`), passed with `SIMCTL_CHILD_<name>=… xcrun simctl launch <device> <bundle id>`: `BINARY_SELECT=<session id>`, `BINARY_SELECT_SERVER=<n>` and `BINARY_SELECT_AGENT=<agent id>` (select a session, on the nth server, or one of its subagents), `BINARY_NEW_SESSION=1` / `child` (the new-session screen), `BINARY_PROJECT_PICKER=1`, `BINARY_PROJECT_SERVER=<n>` and `BINARY_EDIT_PROJECT=new|current` (with `BINARY_NEW_SESSION`: the project list, on the nth server, or the project editor), `BINARY_INFO=1` (info sheet), `BINARY_SETTINGS=1`, `BINARY_SET_LANGUAGE=en|zh`, `BINARY_NO_NOTIFICATIONS=1`, `BINARY_SERVER` + `BINARY_TOKEN` (+ `BINARY_SERVER_NAME`) to add a server, `BINARY_SEND_TEXT=<text>` (type a message and send it), `BINARY_ATTACH=<a.png,b.jpg>` (images in the message box), `BINARY_EFFORT_PANEL=1` (the effort panel), `BINARY_EXPAND_TOOLS=1` (tool cards open by default), `BINARY_SCROLL_TOP=1` (start conversations at the top) and `BINARY_PERF=1` (one line a second on stdout, and in the file `BINARY_PERF_FILE` names: frames drawn, the longest gap between two, main-thread CPU share, memory, and the time spent building the list, transcript rows and text).

## Known limitations

- External Codex and Antigravity CLI processes cannot be controlled by Binary. Only sessions running through the connected binaryd support live approvals and interrupts. Antigravity App and IDE history is outside the CLI catalog.

- Sessions held by another program (Claude desktop app, terminal, tmux, IDE): you can't see their output as it streams, answer their permission requests, or interrupt a turn they're running. Binary can keep talking at any time (before sending, it restarts its own process if needed to pick up the other side's latest progress); but that program's process only remembers the version it read itself, so before continuing over there, close and reopen the session there, or the conversation will fork.
- The history API doesn't provide per-turn effort, cost or duration: the divider at the end of each turn comes only from live output, and the sidebar's last model and preview are available only after the session has been viewed or run by Binary.
- Large transcripts (hundreds of MB) are reread in full when they change, throttled by read time (measured: 0.2–0.4 seconds per read for 94–142MB), so they update less promptly than small sessions.
- Claude Code doesn't record parent/child relations between sessions. They come from two places: "New Child Session" in Binary, and the Claude desktop app's own session records (only five fields are read; this isn't a public interface, so if the desktop app changes its format, sessions simply stop being nested; turn it off with `desktopLinks: false`). Sessions started manually in a terminal have no parent/child relations.
- Claude in Chrome reaches the browser through the Claude in Chrome extension signed in to the same Claude account, not through the server's own screen: a session on one server can reach a browser on another machine signed in to the same account, and when several browsers are connected it uses the one picked last (Claude can list them and switch). Turn it off per server with `chrome: false`.
- Sessions the Claude desktop app runs on other machines over SSH appear in the local list as mirrored transcripts and are view-only; so are sessions whose working directory no longer exists locally. To work with remote sessions, deploy binaryd on that machine and add it as a server; the local copies are then hidden automatically.
- Binary.app has only an ad-hoc signature (no Developer ID, not notarized); if macOS blocks it on first launch, right-click it in Finder and choose "Open".
- Without APNs, the iOS app catches up on return after iOS suspends it. Signed with a free Apple ID, it has to be installed again every 7 days.

## License

[MIT](LICENSE)
