#!/usr/bin/env bash
# Fetch the wemu emulator at the version this project was built on, and add this project's changes.
# Usage: bash tools/get_wemu.sh
set -euo pipefail
cd "$(dirname "$0")/.."
patches=$PWD/patches/wemu
if [ -e vendor/wemu ]; then echo "vendor/wemu already exists; nothing done."; exit; fi
git clone -q --config core.autocrlf=false https://github.com/44670/wemu vendor/wemu
cd vendor/wemu
git checkout -q -b dragonthrone 33daf0d7b27111076697e8cecc4e2e0a5dfbfe83
git -c user.name=open-dragonthrone -c user.email=patches@localhost am -q "$patches"/*.patch
echo "vendor/wemu is ready."
