#!/bin/sh
# Signs the archive installed apps update from, beside it as <archive>.sig, and prints the latest.json that names it:
#   scripts/sign-update.sh <archive> <version>
# With Tauri's own signer and the key in TAURI_SIGNING_PRIVATE_KEY and its password, since installed Tauri apps check it.
# The Blood app reads the same file (app/updater.blood).
set -eu
archive=$1 version=$2
bun "$(dirname "$0")/../node_modules/@tauri-apps/cli/tauri.js" signer sign --app-version "$version" "$archive" >&2
signature=$(cat "$archive.sig")
url="https://github.com/HansKristoffer/agentgate/releases/download/v$version/$(basename "$archive")"
printf '{\n  "version": "%s",\n  "notes": "",\n  "pub_date": "%s",\n  "platforms": {' "$version" "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
comma=
# One archive for both kinds of Mac. Tauri's updater looks for the names with -app first.
for name in darwin-aarch64 darwin-x86_64 darwin-aarch64-app darwin-x86_64-app; do
  printf '%s\n    "%s": { "signature": "%s", "url": "%s" }' "$comma" "$name" "$signature" "$url"
  comma=,
done
printf '\n  }\n}\n'
