#!/usr/bin/env bash
# Build vendor/wemu for WebAssembly; prints only errors.
# Usage: tools/build_wemu.sh          the plain emulator, which holds no game code
#        tools/build_wemu.sh fast     work/native/fast.wasm, with the game's busiest code translated beforehand.
# The fast one is private, like the game itself: it stays in work/ and only ever leaves encrypted.
set -uo pipefail
cd "$(dirname "$0")/../vendor/wemu"
# Both modules must come from the same source; build_cloudflare.mjs and serve.py compare these stamps.
stamp=$(git ls-files -z src Cargo.toml Cargo.lock | xargs -0 cat | sha256sum | cut -c1-16)
mkdir -p ../../work/native
if [ "${1:-}" != fast ]; then
  ./build-wasm-release.sh 2>&1 | grep -E "^error|^ +-->|copied" -A7 | grep -v "^warning" | head -60
  [ "${PIPESTATUS[0]}" = 0 ] || exit 1
  echo "$stamp" > ../../work/native/plain.src
  exit
fi
root=$(cd ../.. && (pwd -W 2>/dev/null || pwd))
source=$root/work/native/translated.rs
if [ ! -f "$source" ]; then
  # The traces say which code is busy; vendor/wemu/tools/native_wasm.py explains how to record them.
  profiles=(); for trace in "$root"/work/lab/speed-prof/*.trace; do profiles+=(--profile "$trace"); done
  "$root/work/venv/Scripts/python" tools/native_wasm.py "$root/work/game/dragonthrone.exe" "${profiles[@]}" --cover 0.9995 --out "$source" || exit 1
fi
WEMU_NATIVE=$source cargo build --release --target wasm32-unknown-unknown --target-dir "$root/work/wemu-fast-target" --features native 2>&1 \
  | grep -E "^error" -A8 | head -60
[ "${PIPESTATUS[0]}" = 0 ] || exit 1
cd "$root" && python -c "
import sys; sys.path.insert(0, 'tools')
from build_site import strip_custom_sections as strip
from pathlib import Path
out = Path('work/native/fast.wasm')
out.write_bytes(strip(Path('work/wemu-fast-target/wasm32-unknown-unknown/release/wemu.wasm').read_bytes()))
print(out, out.stat().st_size)" && echo "$stamp" > work/native/fast.src
