#!/usr/bin/env bash
# Deploys binaryd to another machine over SSH and installs it as a service.
#   server/scripts/deploy.sh [--now] <ssh-host> [remote-dir]
# The remote machine needs Node.js 20+ and a logged-in Claude Code
# (`claude` login or `claude setup-token`); npm installs the Agent SDK and its
# Claude Code binary for that machine's platform.
#
# The new version is built next to the running one (<dir>.next), so the
# server keeps working meanwhile. A legacy service must drain before the
# directory swap. Gateway-managed runtimes have their own private copies.
set -euo pipefail
WHEN=--when-idle
if [ "${1:-}" = "--now" ]; then WHEN=; shift; fi
HOST=${1:?usage: deploy.sh [--now] <ssh-host> [remote-dir]}
DIR=${2:-binaryd}
cd "$(dirname "$0")/.."

rsync -az --delete --exclude node_modules --exclude dist --exclude bench \
  ./ "$HOST:$DIR.next/"
ssh "$HOST" "cd $DIR.next && npm ci --no-audit --no-fund && npm run build"
ACTION=update
if ssh "$HOST" "$DIR.next/bin/binaryd status >/dev/null 2>&1"; then
  echo "updating managed runtimes"
elif [ -n "$WHEN" ]; then
  # The new CLI asks the running (old) server; it prints what it waits for.
  ssh "$HOST" "$DIR.next/bin/binaryd wait-idle"
else
  ACTION=restart
fi
ssh "$HOST" "if [ -d $DIR ]; then rm -rf $DIR.prev && mv $DIR $DIR.prev; fi && mv $DIR.next $DIR && cd $DIR && ./bin/binaryd service $ACTION && ./bin/binaryd token"
