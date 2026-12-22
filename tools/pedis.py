"""Disassemble a range of a PE file. Usage: dis.py FILE START [COUNT]; `xref ADDR` lists code and data references."""
import re
import struct
import sys

import capstone
import pefile


def load(path):
    pe = pefile.PE(path, fast_load=True)
    pe.parse_data_directories([pefile.DIRECTORY_ENTRY["IMAGE_DIRECTORY_ENTRY_IMPORT"]])
    base = pe.OPTIONAL_HEADER.ImageBase
    names = {}
    for d in getattr(pe, "DIRECTORY_ENTRY_IMPORT", []):
        for i in d.imports:
            names[i.address] = f"{d.dll.decode()}!{(i.name or b'#%d' % (i.ordinal or 0)).decode()}"
    return base, bytes(pe.get_memory_mapped_image()), names


def text_at(img, off):
    s = re.match(rb"[\x20-\x7e]{3,80}", img[off:off + 80]) if 0 <= off < len(img) else None
    return s.group().decode() if s else None


def main():
    base, img, names = load(sys.argv[1])
    if sys.argv[2] == "xref":
        t = int(sys.argv[3], 16)
        for m in re.finditer(re.escape(struct.pack("<I", t)), img):
            print("abs", hex(base + m.start()))
        for i, b in enumerate(img[:-5]):
            if b in (0xE8, 0xE9) and (base + i + 5 + struct.unpack_from("<i", img, i + 1)[0]) == t:
                print("call" if b == 0xE8 else "jmp", hex(base + i))
        return
    if sys.argv[2] == "str":
        for m in re.finditer(sys.argv[3].encode(), img):
            print(hex(base + m.start()), text_at(img, m.start()))
        return
    if sys.argv[2] == "imports":
        for a, n in sorted(names.items(), key=lambda x: x[1]):
            print(hex(a), n)
        return
    start = int(sys.argv[2], 16)
    n = int(sys.argv[3]) if len(sys.argv) > 3 else 60
    md = capstone.Cs(capstone.CS_ARCH_X86, capstone.CS_MODE_32)
    for ins in md.disasm(img[start - base:start - base + n * 8], start, n):
        note = []
        for h in re.findall(r"0x[0-9a-f]{6,8}", ins.op_str):
            v = int(h, 16)
            if v in names:
                note.append(names[v])
            elif (s := text_at(img, v - base)) and ins.mnemonic != "call":
                note.append(repr(s))
        print(f"{ins.address:08x} {ins.mnemonic:7} {ins.op_str} {'; ' + ' '.join(note) if note else ''}")


main()
