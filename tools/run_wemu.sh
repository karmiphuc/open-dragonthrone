#!/usr/bin/env bash
# Run the game copy in wemu's Node runner. Usage: tools/run_wemu.sh NAME MAX_INSNS [extra wemu-node args]
# Registry values are the ones Steam's installscript.vdf sets for English.
set -euo pipefail
cd "$(dirname "$0")/.."
name="$1"; insns="$2"; shift 2
mkdir -p work/out
K='hklm\Software\Object Software (Beijing) Co., Ltd.'
G="$K"'\Fate of the Dragon Expansion\1.00.000'
exec node vendor/wemu/tools/wemu-node.mjs ${WEMU_ARGS:-} --exe work/game/dragonthrone.exe --guest-exe 'C:\dragonthrone.exe' \
  --mount C=work/game --max-insns "$insns" \
  --reg "$G|InstallType=Maximum" --reg "$G|BR=D|2002-03-27 11:00" --reg "$G|exec=C:\\dragonthrone.exe" \
  --reg "$G|InstallPath=C:" --reg "$G|publisher=Strategy First" --reg "$G|language=ENGLISH" \
  --reg "$K|SLV=ENGLISH" --reg "$K|DA565555=6" \
  --screenshot "work/out/$name.png" --snapshot-json "work/out/$name.json" "$@"
