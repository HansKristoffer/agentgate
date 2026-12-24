#!/bin/sh
# The one toolchain everything here is built with, pinned by hash and downloaded on first use:
#   scripts/env.sh blood check            runs a command with it
#   eval "$(scripts/env.sh)"              puts it in this shell
# Blood comes from its GitHub release. On Linux, Clang, lld, musl and QEMU (which runs what we build as the
# oldest machines would) are Ubuntu 24.04's own packages, unpacked into the cache folder and never installed; they run on
# any Linux with glibc 2.38 or later and what Ubuntu itself comes with. A Mac uses Xcode's Clang. Nothing outside
# ~/.cache/agentgate is written.
set -eu

BLOOD=0.0.21
# Ubuntu's archive as it was that day, which stays as it is.
UBUNTU=https://snapshot.ubuntu.com/ubuntu/20260101T000000Z/pool
CLANG=18.1.3-1ubuntu1
MUSL=1.2.4-2
QEMU=8.2.2+ds-0ubuntu1.11
LLVM=universe/l/llvm-toolchain-18

# What this compiler builds handles working logins, so the hashes are the pin. Blood's are those of its release's
# SHA256SUMS.txt; Ubuntu's are in the package index its archive key signs.
os=$(uname -s) cpu=$(uname -m)
case "$os-$cpu" in
  Linux-x86_64)
    blood_name=linux-x86_64 blood_sha=d04da5052614a835d88a8b8f8e6a49d1a0351bdb8d20b0428f71d397247ab53c
    debs="amd64 $LLVM/clang-18_$CLANG 628b16701014ef7ad648380b20ea74b90dd543857f933b3e34d2fc042783de25
amd64 $LLVM/libclang-common-18-dev_$CLANG d41631bb752815a8196261d1030c096591c59678c8adfbf2e6a740a691b49e80
amd64 main/l/llvm-toolchain-18/libclang-cpp18_$CLANG e91eda104813ee0468d145d010a4a4e142401f3f17f9a65596c66d416298d018
amd64 main/l/llvm-toolchain-18/libllvm18_$CLANG af6197096ce3b89aab86de59f01c1b5feb008b2ae1514a03906c0664edb8b0b1
amd64 $LLVM/lld-18_$CLANG c574594d714bf445f4c2323fa99374c05b79be09a3899edbf9d4b7265c9ccc57
amd64 universe/q/qemu/qemu-user-static_$QEMU b23c0639fdd8b27ea366c960bb1aad958689e63557f4d5c806db38d40603ce55" ;;
  Linux-aarch64)
    blood_name=linux-arm64 blood_sha=6b64e1616218c160e4d42788cf559bff881f454b457e60e7df96f60ffa298870
    debs="arm64 $LLVM/clang-18_$CLANG e3a70e054d3c0d0841cd7d1555deeab82d75609d34438b1cfc1b187b0add7d77
arm64 $LLVM/libclang-common-18-dev_$CLANG b9475c49e5613ce2f98630a269864fb34651e3de275d40dffb2dbdc9863f7fb9
arm64 main/l/llvm-toolchain-18/libclang-cpp18_$CLANG f04cf0e22e25fb4706b2175a7c262c20caae8259b442816207fc68a142e63627
arm64 main/l/llvm-toolchain-18/libllvm18_$CLANG 9fdecc60d0528466bfbbc141aefd2788ab3bc5459a9ff9c9261fe067a3af3b5c
arm64 $LLVM/lld-18_$CLANG c33a2e048536e6d902a9f209d114d049b5becbedb94d11eb77f313cad95a830c
arm64 universe/q/qemu/qemu-user-static_$QEMU 8480f837d089e46df175ece2b9ffad40d4470cddd9476855de75204998f4bae5" ;;
  Darwin-arm64) debs="" blood_name=macos-arm64 blood_sha=6e9ab48ee402bbec2d22ac5fcf414ab01d2fe5faec5a52c6204df1d299245f5a ;;
  *) echo "Blood has no compiler for $os on $cpu" >&2; exit 1 ;;
esac
# The C library and Clang's own runtime for both, so that either kind of machine builds for the other.
libs="amd64 universe/m/musl/musl-dev_$MUSL 4b451ecb6a0f8469883058cf22a807f3bd9cc16d115cc08b7efc35fe8eb44db2
arm64 universe/m/musl/musl-dev_$MUSL 56e4fa8e6fcd2825ca9e262e8807d2038d4a0e91274bd51fce1653b219f5ae92
amd64 $LLVM/libclang-rt-18-dev_$CLANG 82d5d27d12c0abdf4cefbafa6044e7544a4cbbbec9c04784f5ce326979842b2b
arm64 $LLVM/libclang-rt-18-dev_$CLANG beeaeb2d07108677b2c1b6c4dd18501538e103d585f461cd736cd5f4fc6b98a8"

cache="${XDG_CACHE_HOME:-$HOME/.cache}/agentgate"
# fetch <url> <file> <sha256>
fetch() {
  curl -fsSL --retry 5 --retry-all-errors --connect-timeout 20 -o "$2" "$1"
  if command -v sha256sum >/dev/null 2>&1; then got=$(sha256sum "$2"); else got=$(shasum -a 256 "$2"); fi
  [ "${got%% *}" = "$3" ] || { echo "$1 is not the file we pinned: its SHA-256 is ${got%% *}" >&2; exit 1; }
}
# put <new folder> <its place>: another run may have been first.
put() { mv -T "$1" "$2" 2>/dev/null || { [ ! -e "$2" ] && mv "$1" "$2"; } || rm -rf "$1"; }

compiler="$cache/blood-$BLOOD/compiler"
if [ ! -x "$compiler/blood" ]; then
  echo "downloading Blood $BLOOD" >&2
  mkdir -p "$cache/blood-$BLOOD"
  new=$(mktemp -d "$cache/blood-$BLOOD/new-XXXXXX")
  archive="blood-$BLOOD-$blood_name.tar.gz"
  fetch "https://github.com/anomalyco/blood/releases/download/v$BLOOD/$archive" "$new/$archive" "$blood_sha"
  tar -xzf "$new/$archive" -C "$new"
  rm "$new/$archive"
  put "$new" "$compiler"
fi

# Clang reads this for the two targets we ship: its own runtime, rather than the one of a GCC this machine may lack.
runtime="--rtlib=compiler-rt --unwindlib=none"
llvm="$cache/clang-$CLANG-musl-$MUSL-$(printf %s "$debs$libs$runtime" | cksum | cut -d' ' -f1)"
if [ "$os" = Linux ] && [ ! -d "$llvm" ]; then
  echo "downloading Clang $CLANG and musl $MUSL" >&2
  new=$(mktemp -d "$cache/new-XXXXXX")
  chmod 755 "$new"
  printf '%s\n' "$debs" "$libs" | while read -r arch path sha; do
    fetch "$UBUNTU/${path}_$arch.deb" "$new/deb" "$sha"
    if command -v dpkg-deb >/dev/null 2>&1; then dpkg-deb -x "$new/deb" "$new"
    else (cd "$new" && ar x deb data.tar.zst && tar --zstd -xf data.tar.zst && rm data.tar.zst); fi
    rm "$new/deb"
  done
  for target in x86_64 aarch64; do
    echo "$runtime" > "$new/usr/lib/llvm-18/bin/$target-unknown-linux-musl-clang.cfg"
  done
  # One emulator for each target is enough.
  find "$new/usr/bin" -name 'qemu-*' ! -name qemu-x86_64-static ! -name qemu-aarch64-static -delete
  put "$new" "$llvm"
fi

# The CPU and the system are the oldest we support, not this machine's: any x86-64, any 64-bit Arm, macOS 13.
export BLOOD_HOME="$cache/blood-$BLOOD" BLOOD_TOOLCHAIN=local BLOOD_CALLS=off BLOOD_CPU=generic MACOSX_DEPLOYMENT_TARGET=13.0
names="BLOOD_HOME BLOOD_TOOLCHAIN BLOOD_CALLS BLOOD_CPU MACOSX_DEPLOYMENT_TARGET"
if [ "$os" = Linux ]; then
  # AGENTGATE_CC is for scripts/linux-app.sh.
  export BLOOD_CC="${AGENTGATE_CC:-$llvm/usr/lib/llvm-18/bin/clang}" BLOOD_MUSL_SYSROOT="$llvm/usr"
  names="$names BLOOD_CC BLOOD_MUSL_SYSROOT"
  PATH="$llvm/usr/lib/llvm-18/bin:$llvm/usr/bin:$PATH"
fi
export PATH="$compiler:$PATH"
if [ $# != 0 ]; then exec "$@"; fi
for name in $names PATH; do printf "export %s='%s'\n" "$name" "$(printenv "$name")"; done
