#!/bin/sh
# Makes the Mac app from dist/agentgate-darwin-{arm64,x64}, which scripts/build.sh makes first: dist/mac/Agentgate.app, for
# both kinds of Mac, signed for this machine alone. app/release-mac.sh makes a release of it.
# The app brings the agentgate program with it, which it installs and keeps up to date (local.blood).
#   app/package-mac.sh                    all of it
#   app/package-mac.sh compile [arm64 x64]  only the app's own programs, into dist/app-<cpu>
#   app/package-mac.sh assemble           the app from those, which CI compiles on other machines
set -eu
cd "$(dirname "$0")/.."
step=${1:-all}
[ $# = 0 ] || shift
compile() {
  # See scripts/build.sh about --lto.
  case "$1" in
    arm64) triple=aarch64-apple-darwin ;;
    x64) triple="x86_64-apple-darwin --lto full" ;;
    *) echo "no such CPU: $1" >&2; exit 1 ;;
  esac
  mkdir -p dist
  # shellcheck disable=SC2086 # the triple and its options
  scripts/env.sh sh -c 'blood pkg fetch >/dev/null && exec blood build app.main --release --target "$@"' sh $triple -o "$PWD/dist/app-$1"
}
case "$step" in
  compile)
    [ $# != 0 ] || set -- arm64 x64
    for cpu in "$@"; do compile "$cpu"; done
    exit ;;
  assemble | all) ;;
  *) echo "usage: app/package-mac.sh [compile [arm64 x64] | assemble]" >&2; exit 2 ;;
esac
version=$(sed -n 's/^  "version": "\(.*\)",$/\1/p' package.json)
for cpu in arm64 x64; do
  [ "$(shasum -a 256 "dist/agentgate-darwin-$cpu" | cut -d' ' -f1)" = "$(cat "dist/agentgate-darwin-$cpu.checked")" ] || { echo "run scripts/build.sh first" >&2; exit 1; }
done

out="$PWD/dist/mac"
rm -rf "$out"
app="$out/Agentgate.app"
mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources"
if [ "$step" = all ]; then
  compile arm64
  compile x64
fi
lipo -create dist/app-arm64 dist/app-x64 -output "$app/Contents/MacOS/agentgate-desktop"
lipo -create dist/agentgate-darwin-arm64 dist/agentgate-darwin-x64 -output "$app/Contents/MacOS/agentgate"
cp app/icon.icns "$app/Contents/Resources/icon.icns"
bun scripts/pack.ts --notices
cp dist/THIRD-PARTY-NOTICES.txt "$app/Contents/Resources/"
# The Tauri app's identifier and program name: its updater puts this app in its place and starts it by that name.
cat > "$app/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>dev.agentgate.desktop</string>
  <key>CFBundleName</key><string>Agentgate</string>
  <key>CFBundleDisplayName</key><string>Agentgate</string>
  <key>CFBundleExecutable</key><string>agentgate-desktop</string>
  <key>CFBundleIconFile</key><string>icon.icns</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleInfoDictionaryVersion</key><string>6.0</string>
  <key>CFBundleShortVersionString</key><string>$version</string>
  <key>CFBundleVersion</key><string>$version</string>
  <key>LSMinimumSystemVersion</key><string>13.0</string>
  <key>NSHighResolutionCapable</key><true/>
</dict></plist>
PLIST
plutil -lint "$app/Contents/Info.plist"

# The programs first, since the app's signature covers them.
codesign --force --options runtime --identifier agentgate --sign - "$app/Contents/MacOS/agentgate"
codesign --force --options runtime --sign - "$app"
[ "$("$app/Contents/MacOS/agentgate" version)" = "$version" ]
echo "$app"
