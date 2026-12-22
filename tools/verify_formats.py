"""Check the file-format facts in docs/FINDINGS.md against the real game install.

Read-only. Standard library only (Python 3.10+).

    python tools/verify_formats.py
    python tools/verify_formats.py "D:\\other\\install"

Exits 0 if every check passes, 1 if any fails.
"""
import collections
import pathlib
import struct
import sys

DEFAULT = r"C:\Program Files (x86)\Steam\steamapps\common\Dragon Throne - Battle of Red Cliffs"
KEYS = {0xF81F, 0xF01F}  # stored per image; 28 images in res00.dll use the second
failures = 0


def report(ok, name, detail):
    global failures
    failures += not ok
    print(f"[{'PASS' if ok else 'FAIL'}] {name}: {detail}")


def rcdata(path):
    """Yield (name, bytes) for every RT_RCDATA resource in a 32-bit PE file."""
    d = path.read_bytes()
    pe = struct.unpack_from("<I", d, 0x3C)[0]
    nsec, optsize = struct.unpack_from("<H12xH", d, pe + 6)
    opt = pe + 24
    res_rva = struct.unpack_from("<I", d, opt + 96 + 2 * 8)[0]
    secs = [struct.unpack_from("<4I", d, opt + optsize + 40 * i + 8) for i in range(nsec)]

    def off(rva):
        for vsize, va, rsize, raw in secs:
            if va <= rva < va + max(vsize, rsize):
                return rva - va + raw
        raise ValueError(f"RVA {rva:#x} is outside every section")

    root = off(res_rva)

    def entries(o):
        named, ids = struct.unpack_from("<HH", d, root + o + 12)
        for i in range(named + ids):
            yield struct.unpack_from("<II", d, root + o + 16 + 8 * i)

    def label(n):
        if n & 0x80000000:
            p = root + (n & 0x7FFFFFFF)
            return d[p + 2 : p + 2 + 2 * struct.unpack_from("<H", d, p)[0]].decode("utf-16le")
        return n

    for kind, kind_off in entries(0):
        if kind != 10:
            continue
        for name, name_off in entries(kind_off & 0x7FFFFFFF):
            for _, leaf in entries(name_off & 0x7FFFFFFF):
                rva, size = struct.unpack_from("<II", d, root + leaf)
                o = off(rva)
                yield label(name), d[o : o + size]


def read_plane(d, base, width_bytes, height, rle):
    """Walk one image plane, raising if any run is inconsistent. Returns end offset."""
    if not rle:
        end = base + width_bytes * height
        if end > len(d):
            raise ValueError("raw plane is truncated")
        return end
    end = base + 4 * height
    for row in struct.unpack_from(f"<{height}I", d, base):
        p, x = base + row, 0
        while x < width_bytes:
            x += struct.unpack_from("<H", d, p)[0]
            p += 2
            if x >= width_bytes:
                break
            n = struct.unpack_from("<H", d, p)[0]
            p += 2 + n
            x += n
            if x > width_bytes or p > len(d):
                raise ValueError("run passes the end of the row or file")
        if x != width_bytes:
            raise ValueError("row does not end at the image width")
        end = max(end, p)
    return end


def check_image(d):
    if d[:4] != b"xbm\0":
        raise ValueError("wrong magic")
    w, h = struct.unpack_from("<II", d, 0x14)
    if d[0x1C] != 16 or struct.unpack_from("<I", d, 0x20)[0] not in KEYS:
        raise ValueError("unexpected depth or colour key")
    base = 64
    if d[0x24]:
        read_plane(d, base, w, h, d[0x27])
        base += struct.unpack_from("<I", d, 0x28)[0]
    read_plane(d, base, 2 * w, h, d[0x1E])
    return w, h


def check_images(items):
    bad, sizes = [], collections.Counter()
    total = 0
    for name, d in items:
        total += 1
        try:
            sizes[check_image(d)] += 1
        except (ValueError, struct.error, IndexError) as e:
            bad.append((name, str(e)))
    return total, bad, sizes


def main():
    game = pathlib.Path(sys.argv[1] if len(sys.argv) > 1 else DEFAULT)
    if not (game / "dragonthrone.exe").is_file():
        sys.exit(f"Game not found at {game}")

    for lib in ("res00", "res01", "res02", "res03", "res04"):
        total, bad, sizes = check_images(rcdata(game / "Res" / f"{lib}.dll"))
        largest = max(sizes) if sizes else None
        report(total > 0 and not bad, f"{lib}.dll", f"{total} images, {len(bad)} bad {bad[:3]}, widest {largest}")

    spr = list(rcdata(game / "Res" / "spr.dll"))
    report(len(spr) > 0, "spr.dll", f"{len(spr)} RCDATA records (layout not decoded)")

    a = (game / "Res" / "adv.lib").read_bytes()
    ntiles = struct.unpack_from("<I", a)[0]
    offs = [*struct.unpack_from(f"<{ntiles}I", a, 4), len(a)]
    total, bad, sizes = check_images((i, a[offs[i] : offs[i + 1]]) for i in range(ntiles))
    report(not bad and set(sizes) == {(32, 32)}, "adv.lib", f"{total} tiles, {len(bad)} bad, sizes {dict(sizes)}")

    flags, dims, problems = collections.Counter(), collections.Counter(), []
    maps = sorted((game / "SCNS").rglob("*.map"))
    for m in maps:
        d = m.read_bytes()
        w, h = struct.unpack_from("<HH", d, 0x22)
        dims[w, h] += 1
        if d[:6] != b"sanmap" or len(d) != 550 + 8 * w * h:
            problems.append((m.name, "header or size"))
            continue
        cells = struct.unpack_from(f"<{4 * w * h}H", d, 550)
        flags.update(cells[2::4])
        for layer in (0, 1):
            wrong = {t for t in cells[layer::4] if t != 0xFFFF and t >= ntiles}
            if wrong:
                problems.append((m.name, f"layer {layer} tiles {sorted(wrong)[:3]}"))
    report(bool(maps) and not problems, "maps", f"{len(maps)} files, sizes {dict(dims)}, problems {problems[:5]}")
    print("       cell flag values:", {hex(k): v for k, v in flags.most_common(12)})

    missing, scns = [], sorted((game / "SCNS").rglob("*.scn"))
    for s in scns:
        d = s.read_bytes()
        name = d[0x40:].split(b"\0", 1)[0].decode("ascii", "replace")
        if not any(p.name.lower() == name.lower() for p in s.parent.glob("*.map")):
            missing.append((s.name, name))
    report(bool(scns) and not missing, "scenes", f"{len(scns)} files, missing maps {missing[:5]}")

    levels = {p.stem.lower() for p in (game / "LEVS").glob("*.tsk")}
    want = {f"{k}_{n:02}" for k in ("shu", "wei", "wu") for n in range(1, 8)} | {"train"}
    report(levels == want, "missions", f"{len(levels)} files: 21 campaign + training" if levels == want else sorted(levels ^ want))

    s = (game / "DATA" / "snd.lib").read_bytes()
    kinds, p = collections.Counter(), s.find(b"RIFF")
    while p >= 0:
        if s[p + 8 : p + 16] == b"WAVEfmt ":
            tag, ch, rate, _, _, bits = struct.unpack_from("<HHIIHH", s, p + 20)
            kinds[tag, ch, rate, bits] += 1
        p = s.find(b"RIFF", p + 4)
    report(sum(kinds.values()) == 142, "snd.lib", f"WAVs by (codec, channels, rate, bits): {dict(kinds)}")

    n = struct.unpack_from("<I", (game / "DATA" / "STORYMAN.TBL").read_bytes())[0]
    report(n == 399, "STORYMAN.TBL", f"count {n}")
    n = struct.unpack_from("<I", (game / "DATA" / "MODEL.MDL").read_bytes())[0]
    report(n == 273, "MODEL.MDL", f"count {n}")

    print(f"\n{failures} check(s) failed" if failures else "\nAll checks passed")
    return bool(failures)


if __name__ == "__main__":
    sys.exit(main())
