"""Build the player into work/site. The result contains no game files.

Usage: python tools/build_site.py
Copies web/, adds the emulator without its debug sections, and stamps the
offline worker with a version and file list.
"""
import hashlib
import json
import shutil
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
WEB = ROOT / "web"
SITE = ROOT / "work" / "site"
WASM = ROOT / "vendor/wemu/target/wasm32-unknown-unknown/release/wemu.wasm"
ALLOWED = {".html", ".js", ".css", ".png", ".webmanifest", ".txt"}


def leb(data: bytes, at: int) -> tuple[int, int]:
    value = shift = 0
    while True:
        byte = data[at]
        at += 1
        value |= (byte & 0x7F) << shift
        shift += 7
        if not byte & 0x80:
            return value, at


def strip_custom_sections(data: bytes) -> bytes:
    """Drop names and debug info; they do not affect how the module runs."""
    out, at = bytearray(data[:8]), 8
    while at < len(data):
        size, body = leb(data, at + 1)
        if data[at] != 0:
            out += data[at:body + size]
        at = body + size
    return bytes(out)


def public_emulator() -> bytes:
    """The plain emulator. The fast one holds translated game code and must never end up in the site."""
    data = strip_custom_sections(WASM.read_bytes())
    if b"wemu_check_native" in data or len(data) > 3_000_000:
        sys.exit(f"{WASM} holds translated game code. Run tools/build_wemu.sh first.")
    return data


def main() -> int:
    emulator = public_emulator()
    SITE.mkdir(parents=True, exist_ok=True)
    for old in SITE.iterdir():
        old.unlink()
    for path in WEB.iterdir():
        if path.suffix in ALLOWED:
            shutil.copy2(path, SITE / path.name)
    (SITE / "wemu.wasm").write_bytes(emulator)
    shutil.copy2(ROOT / "vendor/wemu/LICENSE", SITE / "LICENSE-wemu.txt")

    names = sorted(path.name for path in SITE.iterdir() if path.name != "sw.js")
    digest = hashlib.sha256()
    for name in names + ["sw.js"]:
        digest.update((SITE / name).read_bytes())
    worker = (SITE / "sw.js").read_text(encoding="utf8")
    files = ["./"] + [name for name in names if name != "index.html"]
    worker = worker.replace('"dev"', json.dumps(digest.hexdigest()[:12])).replace('["./"]', json.dumps(files))
    (SITE / "sw.js").write_text(worker, encoding="utf8", newline="\n")
    for path in sorted(SITE.iterdir()):
        print(f"{path.stat().st_size:>9}  {path.name}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
