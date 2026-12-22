"""Pack your own game copy into one private file for the web player.

Usage: python tools/make_pack.py [--src work/game] [--out work/pack/dragonthrone.dtpack]

The pack holds game files, so it stays private: work/ is git-ignored, and the
file must never be uploaded to a public place. Cinepak videos are converted to
MP4 because browsers cannot decode them; the game still sees the .avi names.

Layout: b"DTPACK01", u32 little-endian index length, JSON index, file bytes.
"""
import argparse
import json
import struct
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
MAGIC = b"DTPACK01"
SKIP_NAMES = {
    "installscript.vdf", "install_sdb.ps1", "zoomplatform.sdb", "manuel.doc",
    "license-ddrawcompat.txt", "game.ico",
}
SKIP_SUFFIXES = {".sfk"}
# The values Steam's installscript.vdf sets for English.
KEY = r"hklm\Software\Object Software (Beijing) Co., Ltd."
GAME_KEY = KEY + r"\Fate of the Dragon Expansion\1.00.000"
REGISTRY = [
    [GAME_KEY, "InstallType", "Maximum"],
    [GAME_KEY, "BR", "D|2002-03-27 11:00"],
    [GAME_KEY, "exec", "C:\\dragonthrone.exe"],
    [GAME_KEY, "InstallPath", "C:"],
    [GAME_KEY, "publisher", "Strategy First"],
    [GAME_KEY, "language", "ENGLISH"],
    [KEY, "SLV", "ENGLISH"],
    [KEY, "DA565555", "6"],
]


def convert_video(source: Path, target: Path) -> None:
    if target.exists() and target.stat().st_mtime >= source.stat().st_mtime:
        return
    target.parent.mkdir(parents=True, exist_ok=True)
    part = target.with_suffix(".part.mp4")
    subprocess.run(
        ["ffmpeg", "-v", "error", "-y", "-i", str(source), "-c:v", "libx264", "-preset", "slow",
         "-crf", "20", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "160k",
         "-movflags", "+faststart", str(part)],
        check=True,
    )
    part.replace(target)


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--src", type=Path, default=ROOT / "work/game")
    parser.add_argument("--out", type=Path, default=ROOT / "work/pack/dragonthrone.dtpack")
    args = parser.parse_args()

    files, dirs, videos, sources = [], [], {}, []
    offset = 0

    def add(name: str, path: Path) -> None:
        nonlocal offset
        size = path.stat().st_size
        files.append({"p": name, "o": offset, "s": size})
        sources.append(path)
        offset += size

    for path in sorted(args.src.rglob("*")):
        guest = "C:\\" + "\\".join(path.relative_to(args.src).parts)
        if path.is_dir():
            dirs.append(guest)
        elif path.name.lower() in SKIP_NAMES or path.suffix.lower() in SKIP_SUFFIXES:
            continue
        elif path.suffix.lower() == ".avi":
            mp4 = args.out.parent / "video" / (path.stem.lower() + ".mp4")
            convert_video(path, mp4)
            # The game only checks that the .avi opens, so a header is enough.
            header = args.out.parent / "video" / (path.stem.lower() + ".head")
            with path.open("rb") as source:
                header.write_bytes(source.read(4096))
            add(guest, header)
            add("video:" + guest.lower(), mp4)
            videos[guest.lower()] = "video:" + guest.lower()
        else:
            add(guest, path)

    index = json.dumps(
        {"version": 1, "title": "Dragon Throne: Battle of Red Cliffs", "exe": "C:\\dragonthrone.exe",
         "registry": REGISTRY, "dirs": dirs, "videos": videos, "files": files},
        separators=(",", ":"),
    ).encode()
    args.out.parent.mkdir(parents=True, exist_ok=True)
    part = args.out.with_suffix(".part")
    with part.open("wb") as out:
        out.write(MAGIC + struct.pack("<I", len(index)) + index)
        for path, entry in zip(sources, files):
            data = path.read_bytes()
            assert len(data) == entry["s"], path
            out.write(data)
    part.replace(args.out)
    print(f"{args.out}: {len(files)} files, {args.out.stat().st_size / 1e6:.1f} MB")
    return 0


if __name__ == "__main__":
    sys.exit(main())
