#!/bin/sh
# Prints a Clang that compiles the app on Linux, for its tests; the app is only released for macOS:
#   AGENTGATE_CC=$(scripts/linux-app.sh) scripts/env.sh blood test app
# Blood's ui package names its Linux libraries in inline assembly, which Blood refuses in a package it fetched. Without
# __ELF__ its headers leave that out, and the link below names them. They come from this machine: libwayland-dev
# libxkbcommon-dev libxcb1-dev libharfbuzz-dev libfreetype-dev libfontconfig-dev.
set -eu
cd "$(dirname "$0")/.."
real=$(scripts/env.sh sh -c 'echo "$BLOOD_CC"')
out="$PWD/dist/linux-app"
# Blood trusts Clang's own headers only in a folder beside the Clang it runs.
if [ ! -d "$out/lib" ]; then
  mkdir -p "$out/new"
  cp -R "$(dirname "$real")/../lib/clang" "$out/new/"
  mv "$out/new" "$out/lib"
fi
mkdir -p "$out/bin"
cat > "$out/bin/clang" <<CC
#!/bin/sh
real="$real -resource-dir=$out/lib/clang/18"
for arg in "\$@"; do
  case "\$arg" in
    -c | -S | -E | -fsyntax-only) compiles=1 ;;
    */linux/*_linux.c) ui=-U__ELF__ ;;
  esac
done
if [ -n "\${compiles:-}" ]; then exec \$real \${ui:-} "\$@"; fi
exec \$real "\$@" -Wl,--as-needed -lwayland-client -lxkbcommon -lxcb -lharfbuzz -lfontconfig -lfreetype -lm
CC
chmod +x "$out/bin/clang"
echo "$out/bin/clang"
