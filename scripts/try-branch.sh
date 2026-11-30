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
# Side by side, the build only knows This Mac (found in ~/.binary/server.json).
# To also see your other servers it needs a copy of servers.json, which holds
# their tokens: it asks first (BINARY_TRY_COPY_SERVERS=1 says yes, =0 says no).
# The build may still save This Mac's token in its settings folder, so `clean` when done.
#
# Environment:
#   BINARY_TRY_DIR=<dir>            where builds live (default ~/Library/Caches/Binary-try)
#   BINARY_TRY_REMOTE=<remote>      remote to fetch from (default origin)
#   BINARY_TRY_SKIP_TESTS=1         skip `swift test`
#   BINARY_TRY_INSTALLED=<app>      the Binary that replace/back swap with (default
#                                   this checkout's dist/Binary.app, else /Applications)
#   SWIFTPM_DISABLE_SANDBOX=1       pass --disable-sandbox to SwiftPM, also in the branch's
#                                   build script (for shells already inside a sandbox)
set -euo pipefail
cd "$(dirname "$0")/.."

usage() { sed -n 2,28p "$0" | sed "s/^# \{0,1\}//"; exit 1; }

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
    run=$(pgrep -f "$d""dist/Binary.app/Contents/MacOS/Binary" >/dev/null && echo "running" || echo "stopped")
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
  NAME=$(echo "$TARGET" | tr '/ ' '--')
  REF="refs/heads/$TARGET"
fi
DIR="$TRY_DIR/$NAME"
SRC="$DIR/src"
APP="$DIR/dist/Binary.app"
SIDE="$DIR/client"
BIN="$APP/Contents/MacOS/Binary"

running() { pgrep -f "$BIN" >/dev/null; }
stop() {
  if running; then
    pkill -f "$BIN" || true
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
  if [[ "${SWIFTPM_DISABLE_SANDBOX:-0}" == "1" ]]; then
    # The branch's own build-app.sh may predate any such option, so hand it a
    # swift that adds the flag to SwiftPM's build and test commands.
    local shim="$DIR/shim" real
    real=$(command -v swift)
    mkdir -p "$shim"
    # shellcheck disable=SC2016  # $1 and $@ belong to the shim
    printf '#!/bin/sh\ncase "$1" in build|test|run) c=$1; shift; exec "%s" "$c" --disable-sandbox "$@";; esac\nexec "%s" "$@"\n' "$real" "$real" > "$shim/swift"
    chmod +x "$shim/swift"
    export PATH="$shim:$PATH"
  fi
  if [[ "${BINARY_TRY_SKIP_TESTS:-0}" != "1" ]]; then
    echo "running client tests (log: $DIR/test.log)"
    if ! (cd "$SRC/client" && swift test > "$DIR/test.log" 2>&1); then
      grep -E "error:|failed" "$DIR/test.log" | head -20
      echo "client tests failed; not building"
      exit 1
    fi
    grep -E "Executed [0-9]+ tests" "$DIR/test.log" | tail -1
  fi
  stop
  echo "building (log: $DIR/build.log)"
  if ! OUT="$DIR/dist" "$SRC/client/scripts/build-app.sh" > "$DIR/build.log" 2>&1; then
    grep -E "error:" "$DIR/build.log" | head -20
    echo "build failed"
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
      for f in projects.json sidebar.json appearance.json; do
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
    open -n --env BINARY_CLIENT_DIR="$SIDE" "$APP"
    echo "$NAME running beside the installed Binary (settings: $SIDE)"
    ;;
  replace)
    ensure_built
    stop
    if pgrep -f "^$INSTALLED/Contents/MacOS/Binary" >/dev/null; then
      # A normal quit, so it saves its caches and drafts first. By path: every
      # build shares the bundle id, so the id could pick this one instead.
      osascript -e "tell application \"$INSTALLED\" to quit" 2>/dev/null || true
      for _ in $(seq 20); do pgrep -f "^$INSTALLED/Contents/MacOS/Binary" >/dev/null || break; sleep 0.5; done
    fi
    open -n "$APP"
    echo "$NAME running with your normal settings; \`$0 $TARGET back\` returns to the installed Binary"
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
