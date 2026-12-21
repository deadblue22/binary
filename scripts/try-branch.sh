#!/usr/bin/env bash
# Builds Binary.app from a pull request or branch and runs it on this Mac,
# without touching this checkout or the installed app's settings.
#
#   scripts/try-branch.sh <PR number | branch> [command]
#
#   build     fetch it into its own worktree, run the client tests, build the app
#   side      (default) build if needed, then run it beside the installed Binary
#             with its own settings folder
#   replace   build if needed, quit the installed Binary and run this build with
#             your normal settings
#   back      quit this build and reopen the installed Binary
#   clean     quit this build, delete its settings folder and its worktree
#   list      show what has been tried and is still around
#
# The build is named "Binary <name>" (bundle id dev.binary.client.try.<name>),
# so the Dock, notifications and Launch Services keep it apart from the
# installed Binary. Side by side, it runs with its own settings folder
# (BINARY_ELECTRON_DIR) and so its own single-instance lock, and only knows
# This Mac (found in ~/.binary/server.json). To also see your other servers
# it needs a copy of servers.json, which holds their tokens: it asks first
# (BINARY_TRY_COPY_SERVERS=1 says yes, =0 says no). The build may still save
# This Mac's token in its settings folder, so `clean` when done.
#
# Environment:
#   BINARY_TRY_DIR=<dir>            where builds live (default ~/Library/Caches/Binary-try)
#   BINARY_TRY_REMOTE=<remote>      remote to fetch from (default origin)
#   BINARY_TRY_SKIP_TESTS=1         skip the client's type check and unit tests
#   BINARY_TRY_INSTALLED=<app>      the Binary that replace/back swap with (default
#                                   this checkout's dist/Binary.app, else /Applications)
set -euo pipefail
cd "$(dirname "$0")/.."

usage() { sed -n 2,29p "$0" | sed "s/^# \{0,1\}//"; exit 1; }

TRY_DIR=${BINARY_TRY_DIR:-$HOME/Library/Caches/Binary-try}
REMOTE=${BINARY_TRY_REMOTE:-origin}
REAL="$HOME/Library/Application Support/Binary"
# The Binary you normally run: this checkout's own build (make app / make
# update) if there is one, else /Applications.
INSTALLED=${BINARY_TRY_INSTALLED:-$( [[ -d dist/Binary.app ]] && echo "$(pwd -P)/dist/Binary.app" || echo /Applications/Binary.app )}

if [[ "${1:-}" == "list" ]]; then
  [[ -d "$TRY_DIR" ]] || { echo "nothing tried yet ($TRY_DIR)"; exit 0; }
  found=0
  for d in "$TRY_DIR"/*/; do
    [[ -d "$d" ]] || continue
    found=1
    name=$(basename "$d")
    rev=$(git -C "$d/src" log -1 --format='%h %s' 2>/dev/null || echo "not fetched")
    run=$(pgrep -f "^$d""dist/Binary $name.app/Contents/MacOS/" >/dev/null && echo "running" || echo "stopped")
    tokens=$([[ -f "$d/client/servers.json" ]] && echo ", settings hold tokens" || echo "")
    echo "$name  $run$tokens  $rev"
  done
  [[ $found == 1 ]] || echo "nothing tried yet ($TRY_DIR)"
  exit 0
fi

[[ $# -ge 1 && "$1" != -* ]] || usage
TARGET=$1
CMD=${2:-side}

if [[ "$TARGET" =~ ^[0-9]+$ ]]; then
  NAME="pr-$TARGET"
  REF="pull/$TARGET/head"
else
  # Letters, digits, dots and dashes: the name goes into the bundle id.
  NAME=$(echo "$TARGET" | tr -c 'A-Za-z0-9.\n-' '-')
  REF="refs/heads/$TARGET"
fi
DIR="$TRY_DIR/$NAME"
SRC="$DIR/src"
APP_NAME="Binary $NAME"
BUNDLE_ID="dev.binary.client.try.$NAME"
APP="$DIR/dist/$APP_NAME.app"
SIDE="$DIR/client"
BIN="$APP/Contents/MacOS/$APP_NAME"

running() { pgrep -f "^$BIN" >/dev/null; }
stop() {
  if running; then
    # A normal quit first, so it saves its caches and drafts; then by force.
    osascript -e "tell application \"$APP\" to quit" 2>/dev/null || true
    for _ in $(seq 20); do running || break; sleep 0.5; done
    pkill -f "^$BIN" || true
    for _ in 1 2 3 4 5; do running || break; sleep 1; done
  fi
}

build() {
  mkdir -p "$DIR"
  echo "fetching $TARGET from $REMOTE"
  git fetch -q "$REMOTE" "$REF"
  local rev
  rev=$(git rev-parse FETCH_HEAD)
  if [[ -d "$SRC" ]]; then
    git -C "$SRC" checkout -q --detach "$rev"
  else
    git worktree add -q --detach "$SRC" "$rev"
  fi
  git -C "$SRC" log -1 --format='at %h %s'
  if [[ ! -f "$SRC/client-electron/scripts/package-mac.mjs" ]]; then
    echo "$TARGET has no client-electron/ to build"
    exit 1
  fi
  echo "installing the client's dependencies (log: $DIR/build.log)"
  if ! (cd "$SRC/client-electron" && npm ci --no-audit --no-fund) > "$DIR/build.log" 2>&1; then
    tail -20 "$DIR/build.log"
    echo "npm ci failed"
    exit 1
  fi
  if [[ "${BINARY_TRY_SKIP_TESTS:-0}" != "1" ]]; then
    echo "running client tests (log: $DIR/test.log)"
    if ! (cd "$SRC/client-electron" && npm run typecheck && npm test) > "$DIR/test.log" 2>&1; then
      grep -E "error TS|^not ok|# fail" "$DIR/test.log" | head -20
      echo "client tests failed; not building"
      exit 1
    fi
    grep -E "^# pass" "$DIR/test.log" | tail -1
  fi
  stop
  echo "building $APP_NAME.app (log: $DIR/build.log)"
  if ! (cd "$SRC/client-electron" && OUT="$DIR/dist" NAME="$APP_NAME" BUNDLE_ID="$BUNDLE_ID" node scripts/package-mac.mjs) >> "$DIR/build.log" 2>&1; then
    grep -iE "error" "$DIR/build.log" | head -20
    echo "build failed"
    exit 1
  fi
  if [[ ! -x "$BIN" ]]; then
    # A branch from before builds took NAME: its bundle has a name of its own.
    echo "the branch's build script made no $APP_NAME.app (too old for this script?)"
    exit 1
  fi
  tail -1 "$DIR/build.log"
  git -C "$SRC" rev-parse HEAD > "$DIR/built-rev"
}

# Rebuilds when the PR or branch moved since the last build.
ensure_built() {
  if [[ -x "$BIN" && -f "$DIR/built-rev" ]]; then
    git fetch -q "$REMOTE" "$REF"
    if [[ "$(git rev-parse FETCH_HEAD)" == "$(cat "$DIR/built-rev")" ]]; then return; fi
    echo "$TARGET moved since the last build; rebuilding"
  fi
  build
}

case "$CMD" in
  build)
    build
    ;;
  side)
    ensure_built
    if [[ ! -d "$SIDE" ]]; then
      mkdir -p "$SIDE" && chmod 700 "$SIDE"
      for f in projects.json sidebar.json appearance.json shortcuts.json; do
        [[ -f "$REAL/$f" ]] && cp "$REAL/$f" "$SIDE/"
      done
      if [[ -f "$REAL/servers.json" ]]; then
        copy=${BINARY_TRY_COPY_SERVERS:-}
        if [[ -z "$copy" && -t 0 ]]; then
          read -r -p "Copy your server list (servers.json, with tokens) so this build sees all servers? [y/N] " a
          [[ "$a" == [yY]* ]] && copy=1
        fi
        if [[ "$copy" == "1" ]]; then
          cp "$REAL/servers.json" "$SIDE/servers.json" && chmod 600 "$SIDE/servers.json"
          echo "copied servers.json; \`$0 $TARGET clean\` deletes it"
        else
          echo "not copying servers.json: only This Mac will show"
        fi
      fi
    fi
    if running; then echo "already running"; exit 0; fi
    open -n --env BINARY_ELECTRON_DIR="$SIDE" "$APP"
    echo "$APP_NAME running beside the installed Binary (settings: $SIDE)"
    ;;
  replace)
    ensure_built
    stop
    if pgrep -f "^$INSTALLED/Contents/MacOS/Binary" >/dev/null; then
      # A normal quit, so it saves its caches and drafts first. By path: the
      # bundle id could name another copy of Binary.
      osascript -e "tell application \"$INSTALLED\" to quit" 2>/dev/null || true
      for _ in $(seq 20); do pgrep -f "^$INSTALLED/Contents/MacOS/Binary" >/dev/null || break; sleep 0.5; done
    fi
    open -n "$APP"
    echo "$APP_NAME running with your normal settings; \`$0 $TARGET back\` returns to the installed Binary"
    echo "Settings this build adds (a new sidebar filter, say) may not read back in older builds: set them back first."
    ;;
  back)
    stop
    open "$INSTALLED"
    ;;
  clean)
    stop
    rm -rf "$SIDE"
    if [[ -d "$SRC" ]]; then git worktree remove --force "$SRC"; fi
    rm -rf "$DIR"
    git worktree prune
    echo "removed $DIR"
    ;;
  *)
    usage
    ;;
esac
