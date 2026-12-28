#!/bin/sh
# Signs what scripts/build.sh and app/package-mac.sh made on a Mac, has Apple notarize it, and makes the files of a release
# in dist/mac: the DMG, the archive installed apps update from, its signature, and latest.json. Apart from them, so that
# nothing is compiled while the signing keys are here. It needs
#   APPLE_SIGNING_IDENTITY, with its certificate in a keychain
#   APPLE_API_KEY, APPLE_API_ISSUER and APPLE_API_KEY_PATH, for notarization
#   TAURI_SIGNING_PRIVATE_KEY and its password: the updater key of the Tauri app, whose installed copies take this app as
#   their next update.
set -eu
cd "$(dirname "$0")/.."
# Without one of them this would make an app macOS refuses to open, or one installed copies cannot update to.
for name in APPLE_SIGNING_IDENTITY APPLE_API_KEY APPLE_API_ISSUER APPLE_API_KEY_PATH TAURI_SIGNING_PRIVATE_KEY TAURI_SIGNING_PRIVATE_KEY_PASSWORD; do
  eval "[ -n \"\${$name:-}\" ]" || { echo "missing $name" >&2; exit 1; }
done
version=$(sed -n 's/^  "version": "\(.*\)",$/\1/p' package.json)
out="$PWD/dist/mac"
app="$out/Agentgate.app"
# Apple's servers can stall without ever answering: one release sat over an hour on the DMG, past notarytool's own
# --timeout, until the job was cancelled. So each call to them gets a deadline in minutes, and two more tries.
apple() {
  minutes=$1; shift
  for try in 1 2 3; do
    "$@" & pid=$!
    (sleep $((minutes * 60)); kill $pid 2>/dev/null) & dog=$!
    if wait $pid; then kill $dog 2>/dev/null || true; return 0; fi
    kill $dog 2>/dev/null || true
    echo "$1 failed or timed out (try $try of 3)" >&2
  done
  return 1
}
sign() { apple 5 codesign --force --timestamp --sign "$APPLE_SIGNING_IDENTITY" "$@"; }

# The programs people install without the app. An ad-hoc signed one is a new app to macOS after every update, so it asks
# again for privacy grants such as access to ~/Documents, which a headless server cannot answer.
for cpu in arm64 x64; do
  sign --identifier agentgate "dist/agentgate-darwin-$cpu"
  bun scripts/check.ts "darwin-$cpu"
done

# The hardened runtime is what notarization asks for. Neither program needs an exception from it.
sign --options runtime --identifier agentgate "$app/Contents/MacOS/agentgate"
sign --options runtime "$app"
codesign --verify --strict --deep "$app"
[ "$("$app/Contents/MacOS/agentgate" version)" = "$version" ]

notarize() {
  # A command, not a function, so the deadline stops notarytool itself.
  apple 20 xcrun notarytool submit "$1" --wait --timeout 15m --key "$APPLE_API_KEY_PATH" --key-id "$APPLE_API_KEY" --issuer "$APPLE_API_ISSUER" --output-format json > "$out/notary.json"
  cat "$out/notary.json"
  grep -q '"status" *: *"Accepted"' "$out/notary.json" || { echo "$1 was not notarized" >&2; exit 1; }
}
ditto -c -k --keepParent "$app" "$out/app.zip"
notarize "$out/app.zip"
apple 5 xcrun stapler staple "$app"
spctl --assess --type execute "$app"

archive=Agentgate_universal.app.tar.gz
COPYFILE_DISABLE=1 tar -czf "$out/$archive" -C "$out" Agentgate.app
scripts/sign-update.sh "$out/$archive" "$version" > "$out/latest.json"

dmg="$out/Agentgate_${version}_universal.dmg"
mkdir "$out/image"
cp -R "$app" "$out/image/"
ln -s /Applications "$out/image/Applications"
hdiutil create -volname Agentgate -srcfolder "$out/image" -ov -format UDZO "$dmg"
sign "$dmg"
notarize "$dmg"
apple 5 xcrun stapler staple "$dmg"
rm -r "$out/image" "$out/app.zip" "$out/notary.json"
ls -l "$out"
