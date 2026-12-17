#!/usr/bin/env bash
# Build the C++ core (ATRAC3+ decoder + future menu VM) to WebAssembly.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CONFIG="${WASM_CONFIG:-$HOME/cfgs/wasm32-wasip1-noeh-nomtg.cfg}"
OUT="${1:-$ROOT/build/knj_atrac.wasm}"

if [ ! -f "$CONFIG" ]; then
  echo "wasm config not found: $CONFIG (set WASM_CONFIG)" >&2
  exit 1
fi

clang++ --config="$CONFIG" \
  -I"$ROOT/core/include" -I"$ROOT/core/src" \
  -flto=thin -fherbceptions -lherbceptions -fno-exceptions -fno-rtti \
  -fno-unwind-tables -fno-asynchronous-unwind-tables -fno-ident -O3 -s \
  -nostartfiles -Wl,--no-entry \
  -Wl,--export=malloc -Wl,--export=free \
  -Wl,--export=knj_atrac_init -Wl,--export=knj_atrac_reset -Wl,--export=knj_atrac_decode \
  "$ROOT/core/src/wasm_atrac.cpp" \
  "$ROOT/core/src/atrac3p_decoder.cpp" \
  "$ROOT/core/src/atrac3p/"*.cpp \
  -o "$OUT"

echo "built $OUT"
