#!/bin/sh
# Builds dist/agentgate-<os>-<cpu>, the files of a release, and tries each one on the oldest machine it is for:
#   scripts/build.sh [linux-x64 linux-arm64 darwin-arm64 darwin-x64 ...]     by default what this machine can build
# Any Linux builds both Linux ones, and a Mac with Apple silicon both for macOS. AGENTGATE_BUILD names the build, by
# default the commit; /api/status and the app's settings show it. The macOS ones are signed for this machine alone;
# app/release-mac.sh signs them for others.
set -eu
cd "$(dirname "$0")/.."

if [ $# = 0 ]; then
  case "$(uname -s)" in Darwin) set -- darwin-arm64 darwin-x64 ;; *) set -- linux-x64 linux-arm64 ;; esac
fi
build=${AGENTGATE_BUILD:-$(git rev-parse --short=12 HEAD 2>/dev/null || echo development)}
case "$build" in *[!A-Za-z0-9._-]*) echo "AGENTGATE_BUILD may hold letters, digits, dots, dashes and underscores" >&2; exit 1 ;; esac

# From a copy, for the name of the build, and because Blood keeps its database beside the source: work going on here and
# a build do not wait for each other. The copy stays, so the next build is faster.
stage=dist/stage
mkdir -p "$stage"
for name in app daemon relay workspace.blood package.lock; do
  rm -rf "${stage:?}/$name"
  cp -R "$name" "$stage/$name"
done
sed "s/^const BUILD: str = \"development\"\$/const BUILD: str = \"$build\"/" daemon/kit/home.blood > "$stage/daemon/kit/home.blood"
grep -q "^const BUILD: str = \"$build\"\$" "$stage/daemon/kit/home.blood"

for target in "$@"; do
  case "$target" in
    # With musl, whose programs carry their C library: one built against this machine's glibc would not start on a
    # distribution with an older one.
    linux-x64) triple=x86_64-unknown-linux-musl ;;
    linux-arm64) triple=aarch64-unknown-linux-musl ;;
    darwin-arm64) triple=aarch64-apple-darwin ;;
    # Without --lto no program compiles for an Intel Mac: https://github.com/anomalyco/blood/issues/179.
    darwin-x64) triple="x86_64-apple-darwin --lto full" ;;
    *) echo "no such target: $target" >&2; exit 1 ;;
  esac
  out="$PWD/dist/agentgate-$target"
  rm -f "$out" "$out.checked"
  # shellcheck disable=SC2086 # the triple and its options
  (cd "$stage" && ../../scripts/env.sh sh -c 'blood pkg fetch >/dev/null && exec blood build agentgate.main --release --target "$@"' sh $triple -o "$out")
  case "$target" in
    darwin-*) codesign --force --identifier agentgate --sign - "$out" ;;
  esac
  scripts/env.sh bun scripts/check.ts "$target"
done
