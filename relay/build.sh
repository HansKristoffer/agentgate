#!/bin/sh
# Builds dist/relay.wasm, which worker/shell.js imports.
set -eu
cd "$(dirname "$0")/.."
mkdir -p dist
# Without the CPU env.sh names for the machines we support: that turns SIMD off here, which makes the module larger and
# slower.
exec scripts/env.sh env -u BLOOD_CPU blood build relayw.step --emit cdylib --target wasm32-unknown-unknown --opt "${OPT:-2}" -o dist/relay.wasm
