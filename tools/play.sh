#!/usr/bin/env bash
# Scripted play test. Usage: tools/play.sh NAME SECONDS STEP...
# A step is "MS X Y" (left click), "MS shot" or any raw --event text. Shots go to work/out/NAME-MS.png.
set -euo pipefail
cd "$(dirname "$0")/.."
name="$1"; seconds="$2"; shift 2
args=()
for step in "$@"; do
  read -r at a b rest <<<"$step"
  if [[ "$a" == shot ]]; then args+=(--event "$at shot work/out/$name-$at.png")
  elif [[ "$a" =~ ^[0-9]+$ ]]; then
    args+=(--event "$at move $a $b" --event "$((at + 150)) down $a $b" --event "$((at + 300)) up $a $b")
  else args+=(--event "$step"); fi
done
bash tools/run_wemu.sh "$name" 1000000000000 --max-ms "$((seconds * 1000))" --trace "${TRACE:-fs}" "${args[@]}" > "work/out/$name.log" 2>&1 || true
tail -3 "work/out/$name.log" | cut -c1-600
