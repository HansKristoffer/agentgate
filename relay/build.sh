#!/bin/sh
# Builds dist/relay.wasm, which worker/shell.js imports.
set -eu
cd "$(dirname "$0")/.."
mkdir -p dist
# Apple Clang lacks the wasm32 backend; use Homebrew LLVM and LLD on macOS when present.
if [ "$(uname -s)" = Darwin ] && [ -z "${BLOOD_CC:-}" ]; then
  for prefix in /opt/homebrew /usr/local; do
    if [ -x "$prefix/opt/llvm/bin/clang" ] && [ -x "$prefix/opt/lld/bin/wasm-ld" ]; then
      export BLOOD_CC="$prefix/opt/llvm/bin/clang" BLOOD_WASM_LD="$prefix/opt/lld/bin/wasm-ld"
      break
    fi
  done
fi
# Without the CPU env.sh names for the machines we support: that turns SIMD off here, which makes the module larger and
# slower.
exec scripts/env.sh env -u BLOOD_CPU blood build relayw.step --emit cdylib --target wasm32-unknown-unknown --opt "${OPT:-2}" -o dist/relay.wasm
