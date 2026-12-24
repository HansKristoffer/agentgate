#!/bin/sh
# Makes the Mac app from dist/agentgate-darwin-{arm64,x64}, which scripts/build.sh makes first: dist/mac/Agentgate.app, for
# both kinds of Mac, signed for this machine alone. app/release-mac.sh makes a release of it.
# The app brings the agentgate program with it, which it installs and keeps up to date (local.blood).
set -eu
cd "$(dirname "$0")/.."
version=$(sed -n 's/^  "version": "\(.*\)",$/\1/p' package.json)
for cpu in arm64 x64; do
  [ "$(shasum -a 256 "dist/agentgate-darwin-$cpu" | cut -d' ' -f1)" = "$(cat "dist/agentgate-darwin-$cpu.checked")" ] || { echo "run scripts/build.sh first" >&2; exit 1; }
done

out="$PWD/dist/mac"
rm -rf "$out"
app="$out/Agentgate.app"
mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources" "$out/parts"
scripts/env.sh sh -ec 'blood pkg fetch >/dev/null
  blood build app.main --release --target aarch64-apple-darwin -o "$1/arm64"
  # See scripts/build.sh about --lto.
  blood build app.main --release --target x86_64-apple-darwin --lto full -o "$1/x64"' sh "$out/parts"
lipo -create "$out/parts/arm64" "$out/parts/x64" -output "$app/Contents/MacOS/agentgate-desktop"
lipo -create dist/agentgate-darwin-arm64 dist/agentgate-darwin-x64 -output "$app/Contents/MacOS/agentgate"
rm -r "$out/parts"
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
