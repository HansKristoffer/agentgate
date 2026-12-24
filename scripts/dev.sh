#!/bin/sh
# This checkout's agentgate, on the checkout's own gitignored .agentgate and a port of its own, never the live install:
#   scripts/dev.sh                 the daemon, and on a Mac the app beside it, until ctrl-c
#   scripts/dev.sh serve           only the daemon
#   scripts/dev.sh <command>       any other agentgate command, such as `status`
# scripts/seed.ts fills the store with the live one's accounts and projects, without its secrets.
set -eu
root=$(cd "$(dirname "$0")/.." && pwd -P)
# The program finds its checkout the same way. Without one it would be the live install.
[ -e "$root/.git" ] || { echo "$root is not a Git checkout" >&2; exit 1; }
unset AGENTGATE_PORT
export AGENTGATE_HOME="$root/.agentgate" AGENTGATE_DEV=1
cd "$root"
mkdir -p dist/dev
build() { scripts/env.sh sh -c 'blood pkg fetch >/dev/null && exec blood build --dev "$@"' sh "$1" -o "dist/dev/$2" >/dev/null; }
build agentgate.main agentgate
if [ $# != 0 ]; then exec dist/dev/agentgate "$@"; fi

dist/dev/agentgate init --name dev
if [ "$(uname -s)" != Darwin ]; then
  echo "the app runs on a Mac; this is only the daemon"
  exec dist/dev/agentgate serve
fi
build app.main agentgate-desktop
dist/dev/agentgate serve &
daemon=$!
dist/dev/agentgate-desktop &
app=$!
trap 'kill "$daemon" "$app" 2>/dev/null || true' EXIT
trap 'exit 130' INT TERM
# Until either ends.
while kill -0 "$daemon" 2>/dev/null && kill -0 "$app" 2>/dev/null; do sleep 1; done
