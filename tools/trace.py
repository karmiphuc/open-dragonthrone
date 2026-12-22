"""Reference trace of dragonthrone.exe: runs the real program in Unicorn and logs every Windows call.

Usage (from the repo root, with the venv that has unicorn and pefile):
    python tools/trace.py [--out FILE] [--max-calls N] [--until NAME[:K]] [--twice] [--shot PNG]
                          [--game DIR] [--install-dir WINPATH] [--watchdog SECONDS] [--no-registry]
                          [--watch ADDR ...] [--probe ADDR ...]
    python tools/trace.py --compare OTHER [--out FILE]   compare the order of calls with another log
    python tools/trace.py --signatures        print the calling convention and stack cleanup of every stub

    --out         trace file (default work/trace/trace.log)
    --max-calls   stop after N logged calls (default 20000)
    --until       stop when the K-th call of NAME (e.g. DDRAW.dll!DirectDrawCreate:2) has been logged
    --twice       run twice and require byte-identical traces (second copy: FILE.2)
    --shot        write the primary DirectDraw surface to PNG when the run stops
    --watch       log every guest write to these 4-byte addresses (hex), for following a flag
    --probe       log the registers whenever the program reaches these code addresses (hex)
    --no-registry start with an empty registry, to see what the program does without Steam's values

--compare reads this tool's format or wemu's "call RETURN_ADDRESS dll!Name ..." lines, matches calls by name and return
address, and prints every place where the two orders part, until they cannot be lined up again.

Line format:   SEQ DLL!Name(args) ret=RETURN_ADDRESS -> EAX  [note]
A call that calls back into the program (window procedure, hook, exception handler) is split into
"SEQ ... {" and "SEQ } -> EAX", and the calls inside are indented. Lines starting with "*" are events that are
not Windows calls. "!!!" marks the reason a run stopped. The addresses are guest addresses.

How it works: each import address table entry points at a 16-byte slot in 0x70000000 holding "hlt; ret N". The hlt
returns control to Python, which does the call and sets EAX; the guest then executes the real "ret N". So the
stack cleanup is always done by guest code and is exactly what SIG below says:
    stdcall (all Win32 functions and all COM methods, "this" included): ret 4*args
    cdecl   (wsprintfA and all Mfx.dll functions):                     ret, caller cleans up
The program's code is never modified. Only the import address table is filled in, as the Windows loader does.

Deterministic by construction: a millisecond clock that advances by 1 per time query, a fixed date, one bump/free
list heap, sorted directory listings, fixed file times, no host state. Files are read from the game copy;
writes go to an in-memory overlay. Registry values come from the game's own installscript.vdf, as Steam sets them
(all REG_SZ). There is no CD drive: C: is a fixed disk and no other drive exists.

Any import without a stub, unknown COM method, or memory fault is logged with "!!!" and ends the run.
"""
import argparse
import hashlib
import os
import re
import struct
import sys
import threading
import zlib

import pefile
import unicorn
from unicorn import x86_const as X

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

# --- Signatures -----------------------------------------------------------------------------------------------
# One letter per 4-byte argument: p hex/pointer/handle, d signed integer, s ANSI string (or atom), w UTF-16 string.
# "!" before the name means cdecl.
SIG = {}


def sigs(dll, text):
    for item in text.split():
        name, _, args = item.partition(":")
        SIG[f"{dll}!{name.lstrip('!')}".lower()] = ("cdecl" if name[0] == "!" else "stdcall", args)


sigs("ADVAPI32.dll", """GetUserNameA:pp RegCloseKey:p RegCreateKeyExA:psdsppppp RegOpenKeyExA:psdpp
RegQueryValueExA:pspppp RegSetValueExA:psdppd""")
sigs("COMCTL32.dll", "#17:")
sigs("DDRAW.dll", "DirectDrawCreate:ppp DirectDrawCreateEx:pppp")
sigs("DINPUT.dll", "DirectInputCreateA:pppp")
sigs("D3D8.dll", "Direct3DCreate8:d")
sigs("GDI32.dll", """AnimatePalette:pddp CreateBitmap:ddddp DeleteDC:p DeleteObject:p Escape:pddpp
ExtTextOutA:pddppsdp GetClipBox:pp GetDeviceCaps:pd GetObjectA:pdp GetPaletteEntries:pddp GetPixel:pdd
GetStockObject:d OffsetViewportOrgEx:pddp PtVisible:pdd RealizePalette:p RectVisible:pp RestoreDC:pd SaveDC:p
ScaleViewportExtEx:pddddp ScaleWindowExtEx:pddddp SelectObject:pp SelectPalette:ppd SetBkColor:pp SetMapMode:pd
SetPaletteEntries:pddp SetPixel:pddp SetTextColor:pp SetViewportExtEx:pddp SetViewportOrgEx:pddp
SetWindowExtEx:pddp TextOutA:pddsd""")
sigs("IMM32.dll", """ImmGetCompositionStringA:pppd ImmGetCompositionStringW:pppd ImmGetContext:p
ImmGetConversionStatus:ppp ImmGetOpenStatus:p ImmNotifyIME:pppp ImmReleaseContext:pp ImmSetConversionStatus:ppp
ImmSetOpenStatus:pd ImmSimulateHotKey:pp""")
sigs("KERNEL32.dll", """CloseHandle:p CompareStringA:ppsdsd CompareStringW:ppwdwd CreateDirectoryA:sp
CreateFileA:spppppp CreateMutexA:pds DeleteCriticalSection:p DeleteFileA:s EnterCriticalSection:p ExitProcess:d
FindClose:p FindFirstFileA:sp FindNextFileA:pp FindResourceA:pss FlushFileBuffers:p FreeEnvironmentStringsA:p
FreeEnvironmentStringsW:p FreeLibrary:p GetACP: GetCPInfo:dp GetCommandLineA: GetCurrentProcess:
GetCurrentThread: GetCurrentThreadId: GetDriveTypeA:s GetEnvironmentStrings: GetEnvironmentStringsW:
GetEnvironmentVariableA:spd GetFileType:p GetLastError: GetLocalTime:p GetModuleFileNameA:ppd GetModuleHandleA:s
GetOEMCP: GetPrivateProfileStringA:ssspds GetProcAddress:ps GetProcessVersion:p GetShortPathNameA:spd
GetStartupInfoA:p GetStdHandle:d GetStringTypeA:ppsdp GetStringTypeW:pwdp GetSystemDefaultLangID: GetSystemTime:p
GetSystemTimeAsFileTime:p GetTickCount: GetTimeZoneInformation:p GetVersion: GetVersionExA:p GlobalAddAtomA:s
GlobalAlloc:pp GlobalDeleteAtom:p GlobalFindAtomA:s GlobalFlags:p GlobalFree:p GlobalGetAtomNameA:ppd
GlobalHandle:p GlobalLock:p GlobalReAlloc:ppp GlobalUnlock:p HeapAlloc:ppp HeapCreate:ppp HeapDestroy:p
HeapFree:ppp HeapReAlloc:pppp HeapSize:ppp InitializeCriticalSection:p InterlockedDecrement:p
InterlockedIncrement:p IsBadCodePtr:p IsBadReadPtr:pp IsBadWritePtr:pp LCMapStringA:ppsdpd LCMapStringW:ppwdpd
LeaveCriticalSection:p LoadLibraryA:s LoadResource:pp LocalAlloc:pp LocalFree:p LocalReAlloc:ppp LockResource:p
MultiByteToWideChar:dppdpd OutputDebugStringA:s RaiseException:ppdp ReadFile:ppppp ReleaseMutex:p RtlUnwind:pppp
SetEndOfFile:p SetEnvironmentVariableA:ss SetErrorMode:p SetFilePointer:pdpd SetHandleCount:d SetLastError:d
SetStdHandle:dp SetUnhandledExceptionFilter:p TerminateProcess:pd TlsAlloc: TlsFree:d TlsGetValue:d TlsSetValue:dp
UnhandledExceptionFilter:p VirtualAlloc:pppp VirtualFree:ppp WideCharToMultiByte:dppdpdpp WriteFile:ppppp
WritePrivateProfileStringA:ssss lstrcatA:ss lstrcmpA:ss lstrcmpiA:ss lstrcpyA:ps lstrcpynA:psd lstrlenA:s
""")
sigs("Mfx.dll", """!?Mfx_AVI_Play@@YAHPADPAUtagRECT@@@Z:sp !?Mfx_Build@@YAHPAU__TG_MFX_INIT@@@Z:p
!?Mfx_CD_IsBeingUsed@@YAHXZ: !?Mfx_CD_SetMaxValume@@YAXH@Z:d !?Mfx_CD_SetValume@@YAXH@Z:d !?Mfx_CD_Stop@@YAXXZ:
!?Mfx_DisableMCI@@YAXXZ: !?Mfx_IsEnableMCI@@YAHXZ: !?Mfx_MP3_IsPlaying@@YAHXZ: !?Mfx_MP3_Play@@YAHPADKKH@Z:sppd
!?Mfx_MP3_SetMaxValume@@YAXH@Z:d !?Mfx_MP3_SetValume@@YAXH@Z:d !?Mfx_MP3_Stop@@YAXXZ: !?Mfx_Release@@YAXXZ:
!?Mfx_VIDEO_GetColorKey@@YAHXZ: !?Mfx_VIDEO_GetCurrentTime@@YANXZ: !?Mfx_VIDEO_GetPlaybackEvent@@YAHHJJ@Z:ddd
!?Mfx_VIDEO_GetVideoRect@@YAHPAX@Z:p !?Mfx_VIDEO_IsPlaying@@YAHXZ:
!?Mfx_VIDEO_Play@@YAHHPADPAX1UtagRECT@@@Z:dsppdddd !?Mfx_VIDEO_Stop@@YAXXZ: !?Mfx_WAV_GetMaxValume@@YAHXZ:
!?Mfx_WAV_GetValume@@YAHXZ: !?Mfx_WAV_Play@@YAHHHW4ENUM_MFX_PLAYMODE@@H@Z:dddd !?Mfx_WAV_SetMaxValume@@YAXH@Z:d
!?Mfx_WAV_SetValume@@YAXH@Z:d !?Mfx_WAV_Stop@@YAXH@Z:d""")
sigs("SHELL32.dll", "ShellExecuteA:pssssd")
sigs("USER32.dll", """AdjustWindowRectEx:ppdp BringWindowToTop:p CallNextHookEx:pdpp CallWindowProcA:ppppp
CharLowerA:p CheckMenuItem:ppp ClientToScreen:pp CopyRect:pp CreateWindowExA:psspddddpppp DefWindowProcA:pppp
DestroyMenu:p DestroyWindow:p DispatchMessageA:p DrawTextA:psdpp EnableMenuItem:ppp EnableWindow:pd
GetActiveWindow: GetAsyncKeyState:d GetCapture: GetClassInfoA:psp GetClassLongA:pd GetClassNameA:ppd
GetClientRect:pp GetCursorPos:p GetDC:p GetDesktopWindow: GetDlgCtrlID:p GetDlgItem:pd GetDoubleClickTime:
GetFocus: GetForegroundWindow: GetKeyState:d GetKeyboardLayout:p GetKeyboardLayoutList:dp GetKeyboardState:p
GetLastActivePopup:p GetMenu:p GetMenuCheckMarkDimensions: GetMenuItemCount:p GetMenuItemID:pd GetMenuState:ppp
GetMessageA:pppp GetMessagePos: GetMessageTime: GetNextDlgTabItem:ppd GetParent:p GetPropA:ps GetSubMenu:pd
GetSysColor:d GetSysColorBrush:d GetSystemMetrics:d GetTopWindow:p GetWindow:pd GetWindowLongA:pd
GetWindowPlacement:pp GetWindowRect:pp GetWindowTextA:ppd GetWindowTextLengthA:p GrayStringA:ppppddddd IsIconic:p
IsWindowEnabled:p IsWindowVisible:p KillTimer:pp LoadBitmapA:ps LoadCursorA:ps LoadIconA:ps LoadStringA:pdpd
MapWindowPoints:pppd MessageBeep:p MessageBoxA:pssp ModifyMenuA:pppps MoveWindow:pddddd PeekMessageA:ppppp
PostMessageA:pppp PostQuitMessage:d PtInRect:pdd RegisterClassA:p RegisterWindowMessageA:s ReleaseDC:pp
RemovePropA:ps SendMessageA:pppp SetCursor:p SetFocus:p SetForegroundWindow:p SetMenuItemBitmaps:ppppp
SetPropA:psp SetTimer:pppp SetWindowLongA:pdp SetWindowPos:ppddddp SetWindowTextA:ps SetWindowsHookExA:dppp
ShowCursor:d ShowWindow:pd SwapMouseButton:d SystemParametersInfoA:pppp TabbedTextOutA:pddsddpd TranslateMessage:p
UnhookWindowsHookEx:p UnregisterClassA:sp UpdateWindow:p ValidateRect:pp WaitMessage: WinHelpA:pspp
!wsprintfA:ps""")
sigs("WINMM.dll", "timeGetDevCaps:pd timeGetTime: timeKillEvent:p")
sigs("WINSPOOL.DRV", "ClosePrinter:p DocumentPropertiesA:ppsppp OpenPrinterA:spp")
sigs("ole32.dll", "CoCreateInstance:ppppp CoInitialize:p CoUninitialize:")

# COM methods in vtable order, "Name/args including this". Later interface versions append methods.
DDRAW_V = """QueryInterface/3 AddRef/1 Release/1 Compact/1 CreateClipper/4 CreatePalette/5 CreateSurface/4
DuplicateSurface/3 EnumDisplayModes/5 EnumSurfaces/5 FlipToGDISurface/1 GetCaps/3 GetDisplayMode/2 GetFourCCCodes/3
GetGDISurface/2 GetMonitorFrequency/2 GetScanLine/2 GetVerticalBlankStatus/2 Initialize/2 RestoreDisplayMode/1
SetCooperativeLevel/3 SetDisplayMode/6 WaitForVerticalBlank/3 GetAvailableVidMem/4 GetSurfaceFromDC/3
RestoreAllSurfaces/1 TestCooperativeLevel/1 GetDeviceIdentifier/3 StartModeTest/4 EvaluateMode/3""".split()
DDSURF_V = """QueryInterface/3 AddRef/1 Release/1 AddAttachedSurface/2 AddOverlayDirtyRect/2 Blt/6 BltBatch/4
BltFast/6 DeleteAttachedSurface/3 EnumAttachedSurfaces/3 EnumOverlayZOrders/4 Flip/3 GetAttachedSurface/3
GetBltStatus/2 GetCaps/2 GetClipper/2 GetColorKey/3 GetDC/2 GetFlipStatus/2 GetOverlayPosition/3 GetPalette/2
GetPixelFormat/2 GetSurfaceDesc/2 Initialize/3 IsLost/1 Lock/5 ReleaseDC/2 Restore/1 SetClipper/2 SetColorKey/3
SetOverlayPosition/3 SetPalette/2 Unlock/2 UpdateOverlay/6 UpdateOverlayDisplay/2 UpdateOverlayZOrder/3
GetDDInterface/2 PageLock/2 PageUnlock/2 SetSurfaceDesc/3 SetPrivateData/5 GetPrivateData/4 FreePrivateData/2
GetUniquenessValue/2 ChangeUniquenessValue/1""".split()
CLIPPER_V = """QueryInterface/3 AddRef/1 Release/1 GetClipList/4 GetHWnd/2 Initialize/3 IsClipListChanged/2
SetClipList/3 SetHWnd/3""".split()
UNKNOWN_V = "QueryInterface/3 AddRef/1 Release/1".split()
VTABLES = {
    "IDirectDraw": DDRAW_V[:23], "IDirectDraw2": DDRAW_V[:24], "IDirectDraw4": DDRAW_V[:28], "IDirectDraw7": DDRAW_V,
    "IDirectDrawSurface": DDSURF_V[:36], "IDirectDrawSurface3": DDSURF_V[:40], "IDirectDrawSurface4": DDSURF_V[:45],
    "IDirectDrawClipper": CLIPPER_V, "IDirectMusic": UNKNOWN_V,
}
VTABLES["IDirectDraw"] = ["SetDisplayMode/4" if m.startswith("SetDisplayMode") else m for m in VTABLES["IDirectDraw"]]
VTABLES["IDirectDraw4"] = ["GetDeviceIdentifier/2" if m.startswith("GetDeviceId") else m
                           for m in VTABLES["IDirectDraw4"]]
IIDS = {
    "00000000-0000-0000-c000-000000000046": None,
    "b3a6f3e0-2b43-11cf-a2de-00aa00b93356": "IDirectDraw2", "9c59509a-39bd-11d1-8c4a-00c04fd930c5": "IDirectDraw4",
    "15e65ec0-3b9c-11d2-b92f-00609797ea5b": "IDirectDraw7",
    "da044e00-69b2-11d0-a1d5-00aa00b8dfbb": "IDirectDrawSurface3",
    "0b2b8630-ad35-11d0-8ea6-00609797ea5b": "IDirectDrawSurface4",
}

TRAPS, STACK_LO, STACK_HI, GDT = 0x70000000, 0x100000, 0x200000, 0x7FFC0000
TEB, PEB, HEAP, MODULES, SYSDLL = 0x7FFDE000, 0x7FFDF000, 0x10000000, 0x40000000, 0x71000000
REGS = [X.UC_X86_REG_EBX, X.UC_X86_REG_ESI, X.UC_X86_REG_EDI, X.UC_X86_REG_EBP, X.UC_X86_REG_ESP]
E_NOINTERFACE, E_FAIL = 0x80004002, 0x80004005
INVALID = 0xFFFFFFFF


class Stop(Exception):
    """Ends the run; the message is the reason."""


class Obj:
    def __init__(self, **kw):
        self.__dict__.update(kw)


def signed(v):
    return v - (1 << 32) if v & 0x80000000 else v


def quote(b):
    return '"' + "".join(chr(c) if 32 <= c < 127 and c not in (34, 92) else f"\\x{c:02x}" if c != 92 else "\\"
                         for c in b) + '"'


def read_vdf(path):
    """Registry block of installscript.vdf, for language 'english', as {key: {value: text}}."""
    tok = re.findall(r'"((?:[^"\\]|\\.)*)"|([{}])', open(path, encoding="latin-1").read())
    pos = 0

    def block():
        nonlocal pos
        out = []
        while pos < len(tok) and tok[pos][1] != "}":
            key = tok[pos][0].replace("\\\\", "\\")
            pos += 1
            if tok[pos][1] == "{":
                pos += 1
                out.append((key, block()))
                pos += 1
            else:
                out.append((key, tok[pos][0].replace("\\\\", "\\")))
                pos += 1
        return out

    reg = {}
    for key, types in dict(block()[0][1])["Registry"]:
        vals = {}
        for name, v in dict(types)["string"]:
            if isinstance(v, str):
                vals[name] = v
            elif name == "english":
                vals.update(v)
        reg[key] = vals
    return reg


class Machine:
    def __init__(self, args, out):
        self.a, self.out = args, out
        self.game = args.game
        self.dir = args.install_dir.rstrip("\\")
        self.uc = unicorn.Uc(unicorn.UC_ARCH_X86, unicorn.UC_MODE_32)
        self.seq = self.depth = 0
        self.pending = None
        self.slots, self.slot_of = {}, {}
        self.counts = {}
        self.until = args.until
        self.ms = 1000000
        self.err = 0
        self.heap_next = self.heap_top = HEAP
        self.sizes, self.free = {}, {}
        self.files, self.overlay = {}, {}
        self.next_handle = 0x100
        self.objs = {}
        self.vtabs = {}
        self.mods = {}
        self.mod_next = MODULES
        self.tls, self.atoms, self.next_atom = {}, {}, 0xC000
        self.wins, self.classes, self.hooks, self.queue, self.timers = {}, {}, {}, [], {}
        self.next_hwnd = 0x10002
        self.focus = self.active = self.capture = 0
        self.env = {"PATH": "C:\\WINDOWS\\system32;C:\\WINDOWS", "TEMP": "C:\\TEMP", "WINDIR": "C:\\WINDOWS"}
        self.cursor_count, self.err_mode, self.uef = 0, 0, 0
        self.primary = None
        self.mp3 = 0
        self.mode = (1024, 768, 16)
        self.expired = False
        self.setup_registry()
        self.setup_memory()

    # --- logging ---
    def emit(self, line):
        if self.pending:
            self.out.write(self.pending + " {\n")
            self.pending = None
        self.out.write("  " * self.depth + line + "\n")

    def event(self, text):
        self.emit("* " + text)

    # --- memory ---
    def r32(self, a):
        return struct.unpack("<I", self.uc.mem_read(a, 4))[0]

    def w32(self, a, *v):
        self.uc.mem_write(a, struct.pack(f"<{len(v)}I", *(x & INVALID for x in v)))

    def w16(self, a, *v):
        self.uc.mem_write(a, struct.pack(f"<{len(v)}H", *(x & 0xFFFF for x in v)))

    def rd(self, a, n):
        return bytes(self.uc.mem_read(a, n)) if n else b""

    def wr(self, a, b):
        if b:
            self.uc.mem_write(a, bytes(b))

    def cstr(self, a, limit=1 << 16):
        out = b""
        while len(out) < limit:
            chunk = self.rd(a + len(out), min(64, 4096 - ((a + len(out)) & 4095)))
            i = chunk.find(0)
            if i >= 0:
                return (out + chunk[:i])[:limit]
            out += chunk
        return out[:limit]

    def wstr(self, a, limit=1 << 15):
        out = b""
        while len(out) < limit * 2 and (c := self.rd(a + len(out), 2)) != b"\0\0":
            out += c
        return out.decode("utf-16le", "replace")

    def text(self, a):
        return self.cstr(a).decode("latin-1")

    def map(self, addr, size, perms=unicorn.UC_PROT_ALL):
        self.uc.mem_map(addr, (size + 4095) & ~4095, perms)

    def alloc(self, size, zero=False):
        """Bump allocator with exact-size free lists. New memory is zero; reused memory is not unless asked."""
        need = max(16, (size + 15) & ~15)
        lst = self.free.get(need)
        if lst:
            p = lst.pop()
            if zero:
                self.wr(p, bytes(need))
        else:
            p = self.heap_next
            self.heap_next += need
            while self.heap_next > self.heap_top:
                if self.heap_top + 0x1000000 > MODULES:
                    raise Stop("guest heap exhausted")
                self.map(self.heap_top, 0x1000000)
                self.heap_top += 0x1000000
        self.sizes[p] = size
        return p

    def release(self, p):
        if p in self.sizes:
            size = self.sizes.pop(p)
            self.free.setdefault(max(16, (size + 15) & ~15), []).append(p)
            return True
        return False

    def realloc(self, p, size, zero):
        old = self.sizes[p]
        q = self.alloc(size, zero)
        self.wr(q, self.rd(p, min(old, size)))
        self.release(p)
        return q

    def handle(self, **kw):
        h, self.next_handle = self.next_handle, self.next_handle + 4
        self.files[h] = Obj(**kw)
        return h

    # --- set-up ---
    def setup_registry(self):
        self.reg = {}
        if self.a.no_registry:
            return
        for key, vals in read_vdf(os.path.join(self.game, "installscript.vdf")).items():
            k = key.lower().replace("hkey_local_machine\\", "80000002\\")
            data = {n: v.replace("%INSTALLDIR%", self.dir).encode("latin-1") + b"\0" for n, v in vals.items()}
            self.reg[k] = {n.lower(): (1, d) for n, d in data.items()}

    def setup_memory(self):
        uc = self.uc
        self.exe = pefile.PE(os.path.join(self.game, "dragonthrone.exe"), fast_load=True)
        self.exe.parse_data_directories([pefile.DIRECTORY_ENTRY["IMAGE_DIRECTORY_ENTRY_IMPORT"]])
        oh = self.exe.OPTIONAL_HEADER
        self.base = oh.ImageBase
        self.map_pe(self.exe, self.base)
        self.mods[self.base] = Obj(name="dragonthrone.exe", pe=self.exe, sys=False)
        self.map(TRAPS, 0x20000)
        for d in self.exe.DIRECTORY_ENTRY_IMPORT:
            for i in d.imports:
                name = i.name.decode() if i.name else f"#{i.ordinal}"
                self.w32(i.address, self.slot(d.dll.decode(), name))
        self.map(STACK_LO, STACK_HI - STACK_LO)
        self.map(TEB, 0x1000)
        self.map(PEB, 0x1000)
        self.w32(TEB, INVALID, STACK_HI, STACK_LO, 0, 0, 0, TEB, 0, 0x600, 0x604)
        self.w32(TEB + 0x30, PEB)
        self.w32(PEB + 8, self.base)
        self.map(GDT, 0x1000)

        def desc(base, limit, access, flags):
            return struct.pack("<HHBBBB", limit & 0xFFFF, base & 0xFFFF, base >> 16 & 255, access,
                               flags << 4 | limit >> 16 & 15, base >> 24)
        uc.mem_write(GDT, bytes(8) + desc(0, 0xFFFFF, 0x9B, 0xC) + desc(0, 0xFFFFF, 0x93, 0xC)
                     + desc(TEB, 0xFFF, 0x93, 0x4))
        uc.reg_write(X.UC_X86_REG_GDTR, (0, GDT, 31, 0))
        for r, s in ((X.UC_X86_REG_CS, 8), (X.UC_X86_REG_DS, 16), (X.UC_X86_REG_ES, 16), (X.UC_X86_REG_SS, 16),
                     (X.UC_X86_REG_GS, 16), (X.UC_X86_REG_FS, 24)):
            uc.reg_write(r, s)
        uc.reg_write(X.UC_X86_REG_FPCW, 0x27F)
        for addr in self.a.watch or []:
            uc.hook_add(unicorn.UC_HOOK_MEM_WRITE, self.on_write, None, addr, addr + 3)
        for addr in self.a.probe or []:
            uc.hook_add(unicorn.UC_HOOK_CODE, self.on_probe, None, addr, addr)

    def on_probe(self, uc, addr, size, _):
        names = "EAX EBX ECX EDX ESI EDI EBP ESP".split()
        self.event(f"probe {addr:08x} " + " ".join(f"{n}={uc.reg_read(getattr(X, 'UC_X86_REG_' + n)):x}" for n in names)
                   + f" [ESP]={self.r32(uc.reg_read(X.UC_X86_REG_ESP)):x}")

    def on_write(self, uc, access, addr, size, value, _):
        self.event(f"write [{addr:08x}] size={size} value={value & INVALID:08x} "
                   f"eip={uc.reg_read(X.UC_X86_REG_EIP):08x}")

    def map_pe(self, pe, base):
        size = (pe.OPTIONAL_HEADER.SizeOfImage + 0xFFFF) & ~0xFFFF
        self.map(base, size)
        self.wr(base, pe.header)
        for s in pe.sections:
            data = pe.__data__[s.PointerToRawData:s.PointerToRawData + min(s.SizeOfRawData, s.Misc_VirtualSize)]
            self.wr(base + s.VirtualAddress, data)
        return size

    def slot(self, dll, name, conv=None, nargs=None):
        """Address of the stub for DLL!name. The slot holds: hlt; ret N."""
        full = f"{dll}!{name}"
        key = full.lower()
        if key in self.slot_of:
            return self.slot_of[key]
        sig = SIG.get(key)
        if nargs is not None:
            sig = (conv, "p" * nargs)
        addr = TRAPS + 16 * (len(self.slots) + 1)
        code = b"\xf4\xcc"
        if sig:
            code = b"\xf4" + (b"\xd9\xee" if "GetCurrentTime@@YAN" in full else b"")  # returns a double: fldz
            code += b"\xc3" if sig[0] == "cdecl" or not sig[1] else b"\xc2" + struct.pack("<H", 4 * len(sig[1]))
        self.wr(addr, code)
        self.slots[addr] = (full, sig)
        self.slot_of[key] = addr
        return addr

    # --- execution ---
    def run_from(self, eip, sentinel):
        """Run guest code until it returns to the sentinel slot."""
        uc = self.uc
        while True:
            if self.expired:
                raise Stop(f"watchdog: {self.a.watchdog} s of wall time used (this stop is not deterministic)\n{self.regs()}")
            try:
                uc.emu_start(eip, 0)
            except unicorn.UcError as e:
                raise Stop(f"CPU fault: {e}\n{self.regs()}")
            eip = uc.reg_read(X.UC_X86_REG_EIP)
            slot = eip - 1
            if slot == sentinel:
                return uc.reg_read(X.UC_X86_REG_EAX)
            if slot in self.slots:
                self.dispatch(slot)
            elif TRAPS <= slot < TRAPS + 0x20000:
                raise Stop(f"returned to a callback level that is not current (slot {slot:08x})")
            elif self.rd(slot, 1) == b"\xf4":
                raise Stop(f"guest executed hlt at {slot:08x}\n{self.regs()}")

    def regs(self):
        names = "EAX EBX ECX EDX ESI EDI EBP ESP EIP".split()
        esp = self.uc.reg_read(X.UC_X86_REG_ESP)
        line = " ".join(f"{n}={self.uc.reg_read(getattr(X, 'UC_X86_REG_' + n)):08x}" for n in names)
        try:
            words = struct.unpack("<48I", self.rd(esp, 192))
            line += "\nstack " + " ".join(f"{w:08x}" for w in words)
        except unicorn.UcError:
            line += "\nstack unreadable"
        return line

    def call(self, addr, *args):
        """Call guest code from inside a stub. Callee-saved registers and ESP are restored afterwards."""
        saved = [self.uc.reg_read(r) for r in REGS]
        eip = self.uc.reg_read(X.UC_X86_REG_EIP)
        if self.pending:
            self.out.write(self.pending + " {\n")
            self.pending = None
        self.depth += 1
        sentinel = TRAPS + 0x1F000 + 16 * self.depth
        if self.depth > 200:
            raise Stop("callback nesting over 200")
        self.wr(sentinel, b"\xf4")
        esp = saved[4] - 4 * len(args) - 4
        self.w32(esp, sentinel, *args)
        self.uc.reg_write(X.UC_X86_REG_ESP, esp)
        eax = self.run_from(addr, sentinel)
        self.depth -= 1
        for r, v in zip(REGS, saved):
            self.uc.reg_write(r, v)
        self.uc.reg_write(X.UC_X86_REG_EIP, eip)
        return eax

    def fmt(self, kind, v):
        if kind == "d":
            return str(signed(v))
        if kind in "sw":
            if v < 0x10000:
                return "NULL" if v == 0 else f"#{v}"
            try:
                if kind == "s":
                    b = self.cstr(v, 161)
                    return quote(b[:160]) + ("..." if len(b) > 160 else "")
                b = self.wstr(v, 161)
                return "L" + quote(b[:160].encode("ascii", "backslashreplace")) + ("..." if len(b) > 160 else "")
            except unicorn.UcError:
                return f"{v:08x}<unreadable>"
        return f"{v:x}"

    def dispatch(self, slot):
        full, sig = self.slots[slot]
        esp = self.uc.reg_read(X.UC_X86_REG_ESP)
        ret = self.r32(esp)
        self.seq += 1
        seq = self.seq
        if sig is None:
            self.emit(f"{seq:06d} {full}(?) ret={ret:08x}")
            raise Stop(f"UNKNOWN IMPORT {full}: no signature")
        args = struct.unpack(f"<{len(sig[1])}I", self.rd(esp + 4, 4 * len(sig[1])))
        line = f"{seq:06d} {full}({', '.join(self.fmt(k, v) for k, v in zip(sig[1], args))}) ret={ret:08x}"
        if self.pending:
            self.out.write(self.pending + " {\n")
        self.pending = "  " * self.depth + line
        name = full.split("!", 1)[1]
        if "::" in name:
            fn, call_args = self.com_method(name, args)
        else:
            m = re.match(r"\?(Mfx_\w+)@@", name)
            fn = getattr(self, "f_" + (m.group(1) if m else "ord17" if name == "#17" else name), None)
            call_args = args
        if fn is None:
            raise Stop(f"UNIMPLEMENTED {full} called from {ret:08x}: add a stub f_{name}")
        try:
            res = fn(*call_args)
        except unicorn.UcError as e:
            raise Stop(f"stub {full} touched bad guest memory: {e}\n{self.regs()}")
        val, note = res if isinstance(res, tuple) else (res, "")
        val = int(val or 0) & INVALID
        self.uc.reg_write(X.UC_X86_REG_EAX, val)
        tail = f" -> {val:x}" + (f"  [{note}]" if note else "")
        if self.pending:
            self.out.write(self.pending + tail + "\n")
            self.pending = None
        else:
            self.out.write("  " * self.depth + f"{seq:06d} }} {full}{tail}\n")
        self.counts[full.lower()] = self.counts.get(full.lower(), 0) + 1
        if self.until:
            want, _, k = self.until.partition(":")
            if full.lower() == want.lower() and self.counts[full.lower()] == int(k or 1):
                raise Stop(f"--until {self.until} reached")
        if self.seq >= self.a.max_calls:
            raise Stop(f"--max-calls {self.a.max_calls} reached")

    def main(self):
        """Run from the entry point. Returns the stop reason."""
        entry = self.base + self.exe.OPTIONAL_HEADER.AddressOfEntryPoint
        self.event(f"entry {entry:08x}, image {self.base:08x}, install dir {self.dir}")
        esp = STACK_HI - 0x100
        self.uc.reg_write(X.UC_X86_REG_ESP, esp)
        sentinel = TRAPS + 0x1F000
        self.wr(sentinel, b"\xf4")
        self.w32(esp, sentinel)
        timer = threading.Timer(self.a.watchdog, self.expire)
        timer.daemon = True
        timer.start()
        try:
            self.run_from(entry, sentinel)
            why = "entry point returned"
        except Stop as e:
            why = str(e)
        timer.cancel()
        if self.pending:
            self.out.write(self.pending + "\n")
            self.pending = None
        self.depth = 0
        self.emit("!!! STOP: " + why)
        self.out.write("--- calls by name\n")
        for k in sorted(self.counts):
            self.out.write(f"{self.counts[k]:7d} {k}\n")
        return why

    def expire(self):
        self.expired = True
        self.uc.emu_stop()

    # --- exceptions ---
    def f_RaiseException(self, code, flags, n, argp):
        rec = self.alloc(80, True)
        ctx = self.alloc(716, True)
        disp = self.alloc(16, True)
        esp = self.uc.reg_read(X.UC_X86_REG_ESP)
        self.w32(rec, code, flags & 1, 0, self.r32(esp), n, *(struct.unpack(f"<{n}I", self.rd(argp, 4 * n))))
        self.w32(ctx, 0x10007)
        frame = self.r32(TEB)
        while frame != INVALID:
            handler = self.r32(frame + 4)
            self.event(f"exception {code:08x}: handler {handler:08x} for frame {frame:08x}")
            r = self.call(handler, rec, frame, ctx, disp)
            if r == 0:
                return 0
            frame = self.r32(frame)
        raise Stop(f"unhandled exception {code:08x}\n{self.regs()}")

    def f_RtlUnwind(self, target, ip, rec, value):
        if not rec:
            rec = self.alloc(80, True)
            self.w32(rec, 0xC0000027)
        self.w32(rec + 4, self.r32(rec + 4) | (2 if target else 6))
        ctx = self.alloc(716, True)
        disp = self.alloc(16, True)
        self.w32(ctx, 0x10007)
        frame = self.r32(TEB)
        while frame != INVALID and frame != target:
            self.call(self.r32(frame + 4), rec, frame, ctx, disp)
            frame = self.r32(frame)
            self.w32(TEB, frame)
        return value

    def f_SetUnhandledExceptionFilter(self, p):
        old, self.uef = self.uef, p
        return old

    # --- kernel32: process ---
    def f_GetVersion(self):
        return 0x0A280105  # Windows XP 5.1.2600

    def f_GetVersionExA(self, p):
        size = self.r32(p)
        if size not in (148, 156):
            self.err = 122
            return 0
        self.w32(p + 4, 5, 1, 2600, 2)
        self.wr(p + 20, b"Service Pack 3".ljust(128, b"\0"))
        if size == 156:
            self.w16(p + 148, 3, 0, 0x100)
            self.wr(p + 154, b"\1\0")
        return 1, "XP SP3"

    def f_GetCommandLineA(self):
        if not hasattr(self, "cmdline"):
            s = f'"{self.dir}\\dragonthrone.exe"'.encode() + b"\0"
            self.cmdline = self.alloc(len(s))
            self.wr(self.cmdline, s)
        return self.cmdline, self.fmt("s", self.cmdline)

    def f_GetStartupInfoA(self, p):
        self.w32(p, 68, *[0] * 16)

    def f_GetModuleHandleA(self, name):
        if not name:
            return self.base
        n = self.text(name).lower().split("\\")[-1]
        n += "" if "." in n else ".dll"
        for b, m in self.mods.items():
            if m.name.lower() == n:
                return b
        return self.sys_module(n) if any(d.dll.decode().lower() == n for d in self.exe.DIRECTORY_ENTRY_IMPORT) else 0

    def sys_module(self, n):
        for b, m in self.mods.items():
            if m.name.lower() == n:
                return b
        b = SYSDLL + 0x10000 * sum(m.sys for m in self.mods.values())
        self.mods[b] = Obj(name=n, pe=None, sys=True)
        return b

    def f_GetModuleFileNameA(self, mod, buf, n):
        m = self.mods.get(mod or self.base)
        if not m:
            return 0
        s = (f"C:\\WINDOWS\\system32\\{m.name}" if m.sys else getattr(m, "path", f"{self.dir}\\{m.name}")).encode()
        s = s[:n - 1]
        self.wr(buf, s + b"\0")
        return len(s), quote(s)

    def f_LoadLibraryA(self, name):
        raw = self.text(name)
        n = raw.lower().split("\\")[-1]
        n += "" if "." in n else ".dll"
        for b, m in self.mods.items():
            if m.name.lower() == n:
                return b
        data = self.read_file(raw)
        if data is not None:
            pe = pefile.PE(data=data, fast_load=True)
            base = self.mod_next
            self.mod_next += self.map_pe(pe, base)
            self.mods[base] = Obj(name=n, pe=pe, sys=False, path=self.full(raw))
            return base, "mapped from the game folder for its resources; its DllMain is not run"
        if any(k.startswith(n + "!") for k in SIG):
            return self.sys_module(n)
        self.err = 126
        return 0, "NOT PROVIDED"

    def f_FreeLibrary(self, h):
        return 1

    def f_GetProcAddress(self, mod, name):
        m = self.mods.get(mod)
        n = f"#{name}" if name < 0x10000 else self.text(name)
        if m and f"{m.name}!{n}".lower() in SIG:
            return self.slot(m.name, n)
        self.err = 127
        return 0, "NOT PROVIDED"

    def f_ExitProcess(self, code):
        raise Stop(f"ExitProcess({code})")

    def f_TerminateProcess(self, h, code):
        raise Stop(f"TerminateProcess({code})")

    def f_OutputDebugStringA(self, s): return 0
    def f_GetCurrentProcess(self): return INVALID
    def f_GetCurrentThread(self): return 0xFFFFFFFE
    def f_GetCurrentThreadId(self): return 0x604
    def f_GetProcessVersion(self, pid): return 0x40000
    def f_GetLastError(self): return self.err

    def f_SetLastError(self, e):
        self.err = e
        return 0

    def f_SetErrorMode(self, m):
        old, self.err_mode = self.err_mode, m
        return old

    def f_CreateMutexA(self, sa, own, name):
        self.err = 0
        return self.handle(kind="mutex")

    def f_ReleaseMutex(self, h): return 1
    def f_InitializeCriticalSection(self, p): return 0
    f_DeleteCriticalSection = f_EnterCriticalSection = f_LeaveCriticalSection = f_InitializeCriticalSection

    def f_InterlockedIncrement(self, p, d=1):
        v = self.r32(p) + d
        self.w32(p, v)
        return v

    def f_InterlockedDecrement(self, p):
        return self.f_InterlockedIncrement(p, -1)

    def f_TlsAlloc(self):
        i = next(i for i in range(64) if i not in self.tls)
        self.tls[i] = 0
        return i

    def f_TlsFree(self, i):
        return self.tls.pop(i, None) is not None

    def f_TlsGetValue(self, i):
        self.err = 0
        return self.tls.get(i, 0)

    def f_TlsSetValue(self, i, v):
        self.tls[i] = v
        return 1

    # --- kernel32: memory ---
    def f_HeapCreate(self, o, i, m): return self.handle(kind="heap")
    def f_HeapDestroy(self, h): return 1
    def f_HeapAlloc(self, h, flags, n): return self.alloc(n, bool(flags & 8))
    def f_HeapFree(self, h, flags, p): return self.release(p)
    def f_HeapReAlloc(self, h, flags, p, n): return self.realloc(p, n, bool(flags & 8))
    def f_HeapSize(self, h, flags, p): return self.sizes.get(p, INVALID)
    def f_LocalAlloc(self, flags, n): return self.alloc(n, bool(flags & 0x40))
    def f_LocalFree(self, p): return 0 if self.release(p) or not p else p
    def f_LocalReAlloc(self, p, n, flags): return self.realloc(p, n, bool(flags & 0x40))
    f_GlobalAlloc, f_GlobalFree, f_GlobalReAlloc = f_LocalAlloc, f_LocalFree, f_LocalReAlloc
    def f_GlobalLock(self, p): return p
    f_GlobalHandle = f_GlobalLock
    def f_GlobalUnlock(self, p): return 0
    f_GlobalFlags = f_GlobalUnlock

    def f_VirtualAlloc(self, addr, n, kind, prot):
        if addr:
            return addr
        p = (self.alloc(n + 0x10000, True) + 0xFFFF) & ~0xFFFF
        return p

    def f_VirtualFree(self, p, n, kind): return 1

    def readable(self, p, n):
        try:
            self.rd(p, max(1, min(n, 4096)))
            return True
        except unicorn.UcError:
            return False

    def f_IsBadReadPtr(self, p, n): return bool(n) and not self.readable(p, n)
    f_IsBadWritePtr = f_IsBadReadPtr
    def f_IsBadCodePtr(self, p): return not self.readable(p, 1)

    # --- kernel32: strings, locale, environment ---
    def f_lstrlenA(self, s): return len(self.cstr(s)) if s else 0

    def f_lstrcpyA(self, d, s):
        self.wr(d, self.cstr(s) + b"\0")
        return d

    def f_lstrcpynA(self, d, s, n):
        if signed(n) > 0:
            self.wr(d, self.cstr(s)[:n - 1] + b"\0")
        return d

    def f_lstrcatA(self, d, s):
        self.wr(d + len(self.cstr(d)), self.cstr(s) + b"\0")
        return d

    def f_lstrcmpA(self, a, b):
        x, y = self.cstr(a), self.cstr(b)
        return (x > y) - (x < y)

    def f_lstrcmpiA(self, a, b):
        x, y = self.cstr(a).lower(), self.cstr(b).lower()
        return (x > y) - (x < y)

    def f_GetACP(self): return 1252
    def f_GetOEMCP(self): return 437
    def f_GetSystemDefaultLangID(self): return 0x409

    def f_GetCPInfo(self, cp, p):
        self.w32(p, 1)
        self.wr(p + 4, b"?" + bytes(13))
        return 1

    def ctype(self, ch, kind):
        if kind != 1:
            return 0
        o = ord(ch)
        t = 0
        t |= (1 if ch.isupper() else 0) | (2 if ch.islower() else 0) | (4 if ch.isdigit() and o < 128 else 0)
        t |= 8 if ch in " \t\n\v\f\r\x85\xa0" else 0
        t |= 0x20 if o < 32 or 127 <= o < 160 else 0
        t |= 0x40 if ch in "\t \xa0" else 0
        t |= 0x80 if ch in "0123456789abcdefABCDEF" else 0
        t |= 0x100 if ch.isalpha() else 0
        t |= 0x10 if o > 32 and not t else 0
        return t

    def f_GetStringTypeW(self, kind, s, n, out):
        t = self.rd(s, n * 2).decode("utf-16le", "replace") if signed(n) >= 0 else self.wstr(s) + "\0"
        self.w16(out, *(self.ctype(c, kind) for c in t))
        return 1

    def f_GetStringTypeA(self, lcid, kind, s, n, out):
        b = self.rd(s, n) if signed(n) >= 0 else self.cstr(s) + b"\0"
        self.w16(out, *(self.ctype(c, kind) for c in b.decode("cp1252", "replace")))
        return 1

    @staticmethod
    def lcmap(flags, t):
        if flags & 0x400:
            raise Stop("LCMapString with LCMAP_SORTKEY is not implemented")
        return "".join(c.upper() if flags & 0x200 and len(c.upper()) == 1 else
                       c.lower() if flags & 0x100 and len(c.lower()) == 1 else c for c in t)

    def f_LCMapStringW(self, lcid, flags, s, n, d, dn):
        t = self.rd(s, n * 2).decode("utf-16le", "replace") if signed(n) >= 0 else self.wstr(s) + "\0"
        b = self.lcmap(flags, t).encode("utf-16le", "replace")
        if dn:
            self.wr(d, b[:dn * 2])
        return len(b) // 2

    def f_LCMapStringA(self, lcid, flags, s, n, d, dn):
        t = (self.rd(s, n) if signed(n) >= 0 else self.cstr(s) + b"\0").decode("cp1252", "replace")
        b = self.lcmap(flags, t).encode("cp1252", "replace")
        if dn:
            self.wr(d, b[:dn])
        return len(b)

    def f_CompareStringA(self, lcid, flags, a, an, b, bn):
        x = self.rd(a, an) if signed(an) >= 0 else self.cstr(a)
        y = self.rd(b, bn) if signed(bn) >= 0 else self.cstr(b)
        if flags & 1:
            x, y = x.lower(), y.lower()
        return 2 + (x > y) - (x < y)

    def f_CompareStringW(self, lcid, flags, a, an, b, bn):
        x = self.rd(a, an * 2).decode("utf-16le") if signed(an) >= 0 else self.wstr(a)
        y = self.rd(b, bn * 2).decode("utf-16le") if signed(bn) >= 0 else self.wstr(b)
        if flags & 1:
            x, y = x.lower(), y.lower()
        return 2 + (x > y) - (x < y)

    def f_MultiByteToWideChar(self, cp, flags, s, n, d, dn):
        b = self.rd(s, n) if signed(n) >= 0 else self.cstr(s) + b"\0"
        w = b.decode("cp1252", "replace").encode("utf-16le")
        if dn:
            if len(w) > dn * 2:
                self.err = 122
                return 0
            self.wr(d, w)
        return len(w) // 2

    def f_WideCharToMultiByte(self, cp, flags, s, n, d, dn, default, used):
        t = self.rd(s, n * 2).decode("utf-16le", "replace") if signed(n) >= 0 else self.wstr(s) + "\0"
        b = t.encode("cp1252", "replace")
        if used:
            self.w32(used, 0)
        if dn:
            if len(b) > dn:
                self.err = 122
                return 0
            self.wr(d, b)
        return len(b)

    def f_GetEnvironmentStrings(self):
        b = b"".join(f"{k}={v}\0".encode() for k, v in sorted(self.env.items())) + b"\0"
        p = self.alloc(len(b))
        self.wr(p, b)
        return p

    def f_GetEnvironmentStringsW(self):
        b = ("".join(f"{k}={v}\0" for k, v in sorted(self.env.items())) + "\0").encode("utf-16le")
        p = self.alloc(len(b))
        self.wr(p, b)
        return p

    def f_FreeEnvironmentStringsA(self, p): return self.release(p)
    f_FreeEnvironmentStringsW = f_FreeEnvironmentStringsA

    def f_GetEnvironmentVariableA(self, name, buf, n):
        v = self.env.get(self.text(name).upper())
        if v is None:
            self.err = 203
            return 0
        if len(v) + 1 > n:
            return len(v) + 1
        self.wr(buf, v.encode() + b"\0")
        return len(v)

    def f_SetEnvironmentVariableA(self, name, v):
        self.env[self.text(name).upper()] = self.text(v) if v else ""
        return 1

    # --- time ---
    def tick(self):
        self.ms += 1
        return self.ms

    def f_GetTickCount(self): return self.tick()
    f_timeGetTime = f_GetTickCount

    def f_timeGetDevCaps(self, p, n):
        self.w32(p, 1, 1000000)
        return 0

    def f_timeKillEvent(self, i): return 0

    def f_GetLocalTime(self, p):  # 2002-03-27 11:00, plus the clock
        s = (self.tick() - 1000000) // 1000
        self.w16(p, 2002, 3, 3, 27, 11 + s // 3600, s // 60 % 60, s % 60, self.ms % 1000)
        return 0

    f_GetSystemTime = f_GetLocalTime

    def f_GetSystemTimeAsFileTime(self, p):
        t = 126617004000000000 + (self.tick() - 1000000) * 10000
        self.w32(p, t, t >> 32)
        return 0

    def f_GetTimeZoneInformation(self, p):
        self.wr(p, bytes(172))
        return 0

    # --- files ---
    def full(self, path):
        p = path.replace("/", "\\")
        if p[1:2] != ":":
            p = ("C:" + p) if p[:1] == "\\" else self.dir + "\\" + p
        out = []
        for part in p.split("\\"):
            if part == "..":
                out.pop()
            elif part not in ("", "."):
                out.append(part)
        return "\\".join(out)

    def host(self, path):
        """Host path of a guest file or directory in the game copy, or None."""
        p = self.full(path).lower()
        if p == self.dir.lower():
            return self.game
        if not p.startswith(self.dir.lower() + "\\"):
            return None
        cur = self.game
        for part in p[len(self.dir) + 1:].split("\\"):
            if not os.path.isdir(cur):
                return None
            hit = next((e for e in sorted(os.listdir(cur)) if e.lower() == part), None)
            if hit is None:
                return None
            cur = os.path.join(cur, hit)
        return cur

    def read_file(self, path):
        k = self.full(path).lower()
        if k in self.overlay:
            return None if self.overlay[k] is None else bytes(self.overlay[k])
        h = self.host(path)
        return open(h, "rb").read() if h and os.path.isfile(h) else None

    def is_dir(self, path):
        k = self.full(path).lower()
        h = self.host(path)
        return self.overlay.get(k) == "dir" or bool(h and os.path.isdir(h))

    def f_CreateFileA(self, name, access, share, sa, disp, attr, tmpl):
        path = self.text(name)
        k = self.full(path).lower()
        exists = k in self.overlay and self.overlay[k] is not None or \
            k not in self.overlay and bool((h := self.host(path)) and os.path.isfile(h))
        if disp == 1 and exists:
            self.err = 80
            return INVALID, "exists"
        if not exists and disp in (3, 5) or self.is_dir(path) or not self.is_dir(k.rsplit("\\", 1)[0]):
            self.err = 2
            return INVALID, "not found"
        write = bool(access & 0x40000000)
        if disp in (2, 5) or not exists:
            self.overlay[k] = bytearray()
        elif write and k not in self.overlay:
            self.overlay[k] = bytearray(self.read_file(path))
        self.err = 183 if exists and disp in (2, 4) else 0
        fh = None if k in self.overlay else open(self.host(path), "rb")
        return self.handle(kind="file", key=k, fh=fh, pos=0, write=write), "in-memory overlay" if fh is None else ""

    def fsize(self, f):
        return os.fstat(f.fh.fileno()).st_size if f.fh else len(self.overlay[f.key])

    def f_ReadFile(self, h, buf, n, got, ov):
        f = self.files.get(h)
        if not f or f.kind != "file":
            self.err = 6
            return 0
        if f.fh:
            f.fh.seek(f.pos)
            b = f.fh.read(n)
        else:
            b = bytes(self.overlay[f.key][f.pos:f.pos + n])
        self.wr(buf, b)
        f.pos += len(b)
        if got:
            self.w32(got, len(b))
        return 1, f"{f.key.rsplit(chr(92), 1)[-1]} {len(b)} bytes, now at {f.pos}"

    def f_WriteFile(self, h, buf, n, got, ov):
        f = self.files.get(h)
        if not f or f.kind != "file" or not f.write:
            self.err = 6
            return 0
        d = self.overlay[f.key]
        if len(d) < f.pos:
            d.extend(bytes(f.pos - len(d)))
        d[f.pos:f.pos + n] = self.rd(buf, n)
        f.pos += n
        if got:
            self.w32(got, n)
        return 1, f"overlay {f.key}, now at {f.pos}"

    def f_SetFilePointer(self, h, lo, hi, how):
        f = self.files.get(h)
        if not f or f.kind != "file":
            self.err = 6
            return INVALID
        pos = signed(lo) + (0, f.pos, self.fsize(f))[how]
        if pos < 0:
            self.err = 131
            return INVALID
        f.pos = pos
        return pos

    def f_SetEndOfFile(self, h):
        f = self.files[h]
        d = self.overlay[f.key]
        del d[f.pos:]
        d.extend(bytes(f.pos - len(d)))
        return 1

    def f_FlushFileBuffers(self, h): return 1

    def f_CloseHandle(self, h):
        f = self.files.pop(h, None)
        if f and getattr(f, "fh", None):
            f.fh.close()
        return f is not None

    def f_GetFileType(self, h):
        return 1 if h in self.files else 0

    def f_GetStdHandle(self, n): return 0
    def f_SetStdHandle(self, n, h): return 1
    def f_SetHandleCount(self, n): return n

    def f_DeleteFileA(self, name):
        if self.read_file(self.text(name)) is None:
            self.err = 2
            return 0
        self.overlay[self.full(self.text(name)).lower()] = None
        return 1

    def f_CreateDirectoryA(self, name, sa):
        if self.is_dir(self.text(name)):
            self.err = 183
            return 0
        self.overlay[self.full(self.text(name)).lower()] = "dir"
        return 1

    def f_FindFirstFileA(self, pat, out):
        folder, _, mask = self.full(self.text(pat)).rpartition("\\")
        names = {}
        h = self.host(folder)
        if h and os.path.isdir(h):
            for e in os.listdir(h):
                full = os.path.join(h, e)
                names[e.lower()] = (e, None if os.path.isdir(full) else os.path.getsize(full))
        for k, v in self.overlay.items():
            d, _, n = k.rpartition("\\")
            if d == folder.lower():
                names.pop(n, None)
                if v is not None:
                    names[n] = (n, None if v == "dir" else len(v))
        rx = re.compile("".join(".*" if c == "*" else "." if c == "?" else re.escape(c)
                                for c in mask.replace("*.*", "*")) + r"\Z", re.I)
        found = [names[k] for k in sorted(names) if rx.match(names[k][0])]
        if not found:
            self.err = 2
            return INVALID, "no match"
        h = self.handle(kind="find", items=found)
        return h, self.find_next(h, out)

    def find_next(self, h, out):
        name, size = self.files[h].items.pop(0)
        self.wr(out, bytes(320))
        t = 126617004000000000
        self.w32(out, 0x10 if size is None else 0x20, *[t & INVALID, t >> 32] * 3, 0, size or 0)
        self.wr(out + 44, name.encode("latin-1") + b"\0")
        return name

    def f_FindNextFileA(self, h, out):
        if not self.files[h].items:
            self.err = 18
            return 0
        return 1, self.find_next(h, out)

    def f_FindClose(self, h):
        return self.files.pop(h, None) is not None

    def f_GetDriveTypeA(self, root):
        return (3, "fixed") if self.text(root)[:1].upper() == "C" else (1, "no such drive")

    def f_GetShortPathNameA(self, s, d, n):
        b = self.cstr(s)
        self.wr(d, b[:n - 1] + b"\0")
        return len(b)

    def ini(self, name):
        data = self.read_file(self.text(name))
        out, cur = {}, None
        for line in (data or b"").decode("latin-1").splitlines():
            line = line.strip()
            if line[:1] == "[":
                cur = out.setdefault(line[1:].split("]")[0].lower(), {})
            elif "=" in line and cur is not None and line[:1] != ";":
                k, v = line.split("=", 1)
                cur.setdefault(k.strip().lower(), v.strip().strip('"'))
        return data is not None, out

    def f_GetPrivateProfileStringA(self, sec, key, default, buf, n, name):
        if not sec or not key:
            raise Stop("GetPrivateProfileStringA enumeration is not implemented")
        found, ini = self.ini(name)
        v = ini.get(self.text(sec).lower(), {}).get(self.text(key).lower())
        note = "" if v is not None else "default: no such key" if found else "default: no such file"
        b = (v.encode("latin-1") if v is not None else self.cstr(default) if default else b"")[:n - 1]
        self.wr(buf, b + b"\0")
        return len(b), f"{quote(b)} {note}".strip()

    def f_WritePrivateProfileStringA(self, sec, key, val, name):
        self.event("profile write is accepted but not stored")
        return 1

    # --- registry (advapi32) ---
    def key_path(self, h, sub):
        root = f"{h:08x}" if h >= 0x80000000 else self.files[h].path
        s = self.text(sub).strip("\\").lower() if sub else ""
        return root + ("\\" + s if s else "")

    def f_RegOpenKeyExA(self, h, sub, opt, sam, out):
        path = self.key_path(h, sub)
        if not any(k == path or k.startswith(path + "\\") for k in self.reg):
            return 2, "ERROR_FILE_NOT_FOUND"
        self.w32(out, self.handle(kind="key", path=path))
        return 0

    def f_RegCreateKeyExA(self, h, sub, r, cls, opt, sam, sa, out, disp):
        path = self.key_path(h, sub)
        new = path not in self.reg
        self.reg.setdefault(path, {})
        self.w32(out, self.handle(kind="key", path=path))
        if disp:
            self.w32(disp, 1 if new else 2)
        return 0, "created in memory" if new else "opened"

    def f_RegQueryValueExA(self, h, name, res, ptype, data, psize):
        size = self.r32(psize) if psize else 0
        v = self.reg.get(self.files[h].path, {}).get(self.text(name).lower() if name else "")
        ask = f"buffer {size} bytes" + (f", type in {self.r32(ptype)}" if ptype else "")
        if v is None:
            return 2, f"ERROR_FILE_NOT_FOUND; {ask}"
        kind, b = v
        if ptype:
            self.w32(ptype, kind)
        if psize:
            self.w32(psize, len(b))
        if data and len(b) > size:
            return 234, f"ERROR_MORE_DATA; {ask}"
        if data:
            self.wr(data, b)
        return 0, f"type {kind} {quote(b)} {len(b)} bytes; {ask}"

    def f_RegSetValueExA(self, h, name, res, kind, data, n):
        b = self.rd(data, n)
        self.reg.setdefault(self.files[h].path, {})[self.text(name).lower()] = (kind, b)
        return 0, f"in memory: {quote(b)}"

    def f_RegCloseKey(self, h):
        self.files.pop(h, None)
        return 0

    def f_GetUserNameA(self, buf, pn):
        self.wr(buf, b"player\0")
        self.w32(pn, 7)
        return 1

    # --- atoms ---
    def f_GlobalAddAtomA(self, s):
        t = self.text(s).lower()
        if t not in self.atoms:
            self.atoms[t] = self.next_atom
            self.next_atom += 1
        return self.atoms[t]

    f_RegisterWindowMessageA = f_GlobalAddAtomA
    def f_GlobalFindAtomA(self, s): return self.atoms.get(self.text(s).lower(), 0)
    def f_GlobalDeleteAtom(self, a): return 0

    def f_GlobalGetAtomNameA(self, a, buf, n):
        for t, v in self.atoms.items():
            if v == a:
                self.wr(buf, t.encode("latin-1")[:n - 1] + b"\0")
                return len(t)
        return 0

    # --- resources ---
    def res_find(self, mod, kind, name):
        pe = self.mods[mod or self.base].pe
        root = pe.OPTIONAL_HEADER.DATA_DIRECTORY[2]
        if not root.Size:
            return None
        base = (mod or self.base) + root.VirtualAddress

        def ident(p):
            if p < 0x10000:
                return p
            t = self.text(p)
            return int(t[1:]) if t[:1] == "#" else t.upper()

        def look(off, want):
            named, ids = struct.unpack("<HH", self.rd(base + off + 12, 4))
            for i in range(named + ids):
                n, o = struct.unpack("<II", self.rd(base + off + 16 + 8 * i, 8))
                if want is None:
                    return o
                if n & 0x80000000:
                    a = base + (n & 0x7FFFFFFF)
                    ln = struct.unpack("<H", self.rd(a, 2))[0]
                    n = self.rd(a + 2, ln * 2).decode("utf-16le").upper()
                if n == want:
                    return o
            return None
        off = look(0, ident(kind))
        off = off and look(off & 0x7FFFFFFF, ident(name))
        off = off and look(off & 0x7FFFFFFF, None)
        return base + off if off else None

    def f_FindResourceA(self, mod, name, kind):
        r = self.res_find(mod, kind, name)
        if not r:
            self.err = 1814
            return 0
        return r

    def f_LoadResource(self, mod, r):
        return (mod or self.base) + self.r32(r) if r else 0

    def f_LockResource(self, p): return p

    def f_LoadStringA(self, mod, i, buf, n):
        r = self.res_find(mod, 6, i // 16 + 1)
        s = b""
        if r:
            p = (mod or self.base) + self.r32(r)
            for _ in range(i % 16):
                p += 2 + 2 * struct.unpack("<H", self.rd(p, 2))[0]
            s = self.rd(p + 2, 2 * struct.unpack("<H", self.rd(p, 2))[0]).decode("utf-16le").encode("cp1252", "replace")
        s = s[:n - 1]
        self.wr(buf, s + b"\0")
        return len(s), quote(s)

    # --- user32: metrics, input ---
    def f_GetSystemMetrics(self, i):
        w, h, _ = self.mode
        return {0: w, 1: h, 2: 16, 3: 16, 4: 19, 5: 1, 6: 1, 7: 3, 8: 3, 11: 32, 12: 32, 13: 32, 14: 32, 15: 19,
                16: w, 17: h - 19, 19: 1, 32: 4, 33: 4, 42: 0, 43: 3, 45: 2, 46: 2, 49: 16, 50: 16, 75: 1}.get(i, 0)

    def f_GetSysColor(self, i): return 0xC0C0C0
    def f_GetSysColorBrush(self, i): return 0x1900000 + i
    def f_SystemParametersInfoA(self, a, b, c, d): return 1
    def f_GetDoubleClickTime(self): return 500
    def f_GetMenuCheckMarkDimensions(self): return 0xF000F

    def f_GetCursorPos(self, p):
        self.w32(p, self.mode[0] // 2, self.mode[1] // 2)
        return 1

    def f_GetKeyState(self, k): return 0
    f_GetAsyncKeyState = f_GetKeyState

    def f_GetKeyboardState(self, p):
        self.wr(p, bytes(256))
        return 1

    def f_GetKeyboardLayout(self, t): return 0x4090409

    def f_GetKeyboardLayoutList(self, n, p):
        if n:
            self.w32(p, 0x4090409)
        return 1

    def f_LoadCursorA(self, mod, n): return 0x10000 + (n & 0xFFFF)
    f_LoadIconA = f_LoadBitmapA = f_LoadCursorA
    def f_SetCursor(self, h): return 0

    def f_ShowCursor(self, on):
        self.cursor_count += 1 if on else -1
        return self.cursor_count

    def f_SwapMouseButton(self, x): return 0
    def f_MessageBeep(self, x): return 1

    def f_MessageBoxA(self, h, text, cap, kind):
        self.event("MESSAGE BOX: " + quote(self.cstr(text)))
        return 1

    def f_wsprintfA(self, buf, fmt):
        ap = self.uc.reg_read(X.UC_X86_REG_ESP) + 12

        def sub(m):
            nonlocal ap
            if m.group(3) == "%":
                return "%"
            v = self.r32(ap)
            ap += 4
            c = m.group(3)
            if c == "s":
                return ("%" + m.group(1) + "s") % self.text(v)
            if c == "c":
                return chr(v & 255)
            return ("%" + m.group(1) + c.replace("u", "d")) % (signed(v) if c in "di" else v)
        s = re.sub(r"%([-0-9.#]*)([hl]?)([sdiuxXc%])", sub, self.text(fmt)).encode("latin-1")
        self.wr(buf, s + b"\0")
        return len(s), quote(s)

    def f_CharLowerA(self, p):
        if p < 0x10000:
            return ord(chr(p).lower())
        self.wr(p, self.cstr(p).lower())
        return p

    def f_PtInRect(self, r, x, y):
        l, t, rr, b = struct.unpack("<4i", self.rd(r, 16))
        return l <= signed(x) < rr and t <= signed(y) < b

    def f_CopyRect(self, d, s):
        self.wr(d, self.rd(s, 16))
        return 1

    def f_AdjustWindowRectEx(self, r, style, menu, ex): return 1

    # --- user32: windows ---
    def f_RegisterClassA(self, p):
        wc = struct.unpack("<10I", self.rd(p, 40))
        name = self.text(wc[9])
        self.classes[name.lower()] = Obj(name=name, wc=wc)
        return self.f_GlobalAddAtomA(wc[9]), f"{quote(name.encode())} wndproc={wc[1]:x}"

    def f_GetClassInfoA(self, inst, name, out):
        c = self.classes.get(self.text(name).lower()) if name >= 0x10000 else None
        if not c:
            self.err = 1411
            return 0
        self.w32(out, *c.wc)
        return 1

    def f_UnregisterClassA(self, name, inst):
        return self.classes.pop(self.text(name).lower(), None) is not None

    def f_SetWindowsHookExA(self, kind, fn, mod, tid):
        h = self.handle(kind="hook", hook=signed(kind), fn=fn)
        self.hooks.setdefault(signed(kind), []).insert(0, h)
        return h

    def f_UnhookWindowsHookEx(self, h):
        f = self.files.pop(h, None)
        if f:
            self.hooks[f.hook].remove(h)
        return f is not None

    def f_CallNextHookEx(self, h, code, w, l): return 0

    def send(self, hwnd, msg, w=0, l=0):
        win = self.wins.get(hwnd)
        if not win or not win.proc:
            return 0
        self.event(f"message {msg:04x} w={w & INVALID:x} l={l & INVALID:x} to window {hwnd:x} proc {win.proc:x}")
        return self.call(win.proc, hwnd, msg, w & INVALID, l & INVALID)

    def f_CreateWindowExA(self, ex, cls, title, style, x, y, w, h, parent, menu, inst, param):
        cname = self.text(cls) if cls >= 0x10000 else next(t for t, v in self.atoms.items() if v == cls)
        c = self.classes.get(cname.lower())
        if not c:
            raise Stop(f"CreateWindowExA: class {cname!r} was not registered")
        x, y, w, h = (0 if v == 0x80000000 else signed(v) for v in (x, y, w, h))
        hwnd = self.next_hwnd
        self.next_hwnd += 2
        self.wins[hwnd] = Obj(cls=c, proc=c.wc[1], title=self.cstr(title) if title else b"", style=style, ex=ex,
                              rect=[x, y, x + w, y + h], parent=parent, menu=menu, inst=inst, user=0, props={},
                              visible=False, dirty=True, enabled=True)
        cs = self.alloc(48)
        self.w32(cs, param, inst, menu, parent, h, w, y, x, style, title, cls, ex)
        cbt = self.alloc(8)
        self.w32(cbt, cs, 0)
        for hh in list(self.hooks.get(5, [])):
            self.event(f"CBT hook HCBT_CREATEWND window {hwnd:x}")
            self.call(self.files[hh].fn, 3, hwnd, cbt)
        ok = self.send(hwnd, 0x81, 0, cs)
        if ok:
            ok = signed(self.send(hwnd, 1, 0, cs)) != -1
        if not ok:
            self.wins.pop(hwnd, None)
            return 0, "window procedure refused"
        if style & 0x10000000:
            self.show(hwnd)
        return hwnd

    def show(self, hwnd):
        win = self.wins[hwnd]
        if win.visible:
            return 1
        win.visible = win.dirty = True
        self.send(hwnd, 0x18, 1)
        self.send(hwnd, 0x1C, 1)
        self.activate(hwnd)
        r = win.rect
        self.send(hwnd, 5, 0, (r[3] - r[1]) << 16 | (r[2] - r[0]))
        self.send(hwnd, 3, 0, (r[1] & 0xFFFF) << 16 | r[0] & 0xFFFF)
        return 0

    def activate(self, hwnd):
        if self.active != hwnd:
            self.active = hwnd
            self.send(hwnd, 6, 1)
            if self.focus != hwnd:
                self.f_SetFocus(hwnd)

    def f_ShowWindow(self, h, cmd):
        if h not in self.wins:
            return 0
        if cmd == 0:
            was, self.wins[h].visible = self.wins[h].visible, False
            return was
        return self.show(h)

    def f_UpdateWindow(self, h):
        if h in self.wins and self.wins[h].dirty and self.wins[h].visible:
            self.send(h, 0xF)
        return 1

    def f_ValidateRect(self, h, r):
        if h in self.wins:
            self.wins[h].dirty = False
        return 1

    def f_DestroyWindow(self, h):
        if h not in self.wins:
            return 0
        self.send(h, 2)
        self.send(h, 0x82)
        self.wins.pop(h, None)
        return 1

    def f_DefWindowProcA(self, h, msg, w, l):
        win = self.wins.get(h)
        if msg in (0x81, 0x14):
            return 1
        if msg == 0xF and win:
            win.dirty = False
        if msg == 0xC and win:
            win.title = self.cstr(l)
            return 1
        if msg == 0xD and win:
            self.wr(l, win.title[:w - 1] + b"\0")
            return len(win.title)
        if msg == 0xE and win:
            return len(win.title)
        if msg == 0x10:
            self.f_DestroyWindow(h)
        return 0

    def f_CallWindowProcA(self, fn, h, msg, w, l):
        return self.call(fn, h, msg, w, l)

    def f_SendMessageA(self, h, msg, w, l): return self.send(h, msg, w, l)

    def f_PostMessageA(self, h, msg, w, l):
        self.queue.append((h, msg, w, l))
        return 1

    def f_PostQuitMessage(self, code):
        self.queue.append((0, 0x12, code, 0))
        return 0

    def next_message(self, out, remove):
        for (h, i), t in sorted(self.timers.items()):
            if self.ms >= t.due and not self.queue:
                t.due = self.ms + t.every
                self.queue.append((h, 0x113, i, t.fn))
        if not self.queue:
            return False
        h, m, w, l = self.queue[0]
        self.w32(out, h, m, w, l, self.ms, self.mode[0] // 2, self.mode[1] // 2)
        if remove:
            self.queue.pop(0)
        return True

    def f_PeekMessageA(self, out, h, lo, hi, remove):
        self.ms += 1
        return self.next_message(out, remove & 1)

    def f_GetMessageA(self, out, h, lo, hi):
        if not self.next_message(out, True):
            raise Stop("GetMessageA would wait forever: no message is queued (this tool sends no input)")
        return self.r32(out + 4) != 0x12

    def f_WaitMessage(self): return 1
    def f_TranslateMessage(self, p): return 0

    def f_DispatchMessageA(self, p):
        h, m, w, l = struct.unpack("<4I", self.rd(p, 16))
        if m == 0x113 and l:
            return self.call(l, h, m, w, self.ms)
        return self.send(h, m, w, l)

    def f_GetMessagePos(self): return (self.mode[1] // 2) << 16 | self.mode[0] // 2
    def f_GetMessageTime(self): return self.ms

    def f_SetTimer(self, h, i, ms, fn):
        self.timers[(h, i)] = Obj(every=max(ms, 10), due=self.ms + ms, fn=fn)
        return i or 1

    def f_KillTimer(self, h, i): return self.timers.pop((h, i), None) is not None

    LONGS = {-4: "proc", -16: "style", -20: "ex", -21: "user", -8: "parent", -6: "inst", -12: "menu"}

    def f_GetWindowLongA(self, h, i):
        return getattr(self.wins[h], self.LONGS[signed(i)]) if h in self.wins else 0

    def f_SetWindowLongA(self, h, i, v):
        if h not in self.wins:
            return 0
        old = getattr(self.wins[h], self.LONGS[signed(i)])
        setattr(self.wins[h], self.LONGS[signed(i)], v)
        return old

    def f_GetClassLongA(self, h, i):
        return self.wins[h].cls.wc[{-26: 0, -24: 1, -20: 2, -18: 3, -16: 4, -14: 5, -12: 6, -10: 7}[signed(i)]]

    def f_GetClassNameA(self, h, buf, n):
        s = self.wins[h].cls.name.encode("latin-1")[:n - 1]
        self.wr(buf, s + b"\0")
        return len(s), quote(s)

    def f_GetPropA(self, h, n):
        return self.wins[h].props.get(n if n < 0x10000 else self.f_GlobalAddAtomA(n), 0) if h in self.wins else 0

    def f_SetPropA(self, h, n, v):
        self.wins[h].props[n if n < 0x10000 else self.f_GlobalAddAtomA(n)] = v
        return 1

    def f_RemovePropA(self, h, n):
        return self.wins[h].props.pop(n if n < 0x10000 else self.f_GlobalAddAtomA(n), 0) if h in self.wins else 0

    def rect_of(self, h):
        return self.wins[h].rect if h in self.wins else [0, 0, self.mode[0], self.mode[1]]

    def f_GetWindowRect(self, h, p):
        self.w32(p, *self.rect_of(h))
        return 1

    def f_GetClientRect(self, h, p):  # the game's window is a borderless popup
        r = self.rect_of(h)
        self.w32(p, 0, 0, r[2] - r[0], r[3] - r[1])
        return 1

    def f_ClientToScreen(self, h, p):
        r = self.rect_of(h)
        self.w32(p, self.r32(p) + r[0], self.r32(p + 4) + r[1])
        return 1

    def f_MapWindowPoints(self, a, b, p, n):
        dx, dy = (self.rect_of(a)[i] - self.rect_of(b)[i] for i in (0, 1))
        for i in range(n):
            self.w32(p + 8 * i, self.r32(p + 8 * i) + dx, self.r32(p + 8 * i + 4) + dy)
        return (dy & 0xFFFF) << 16 | dx & 0xFFFF

    def f_GetWindowPlacement(self, h, p):
        self.w32(p + 4, 0, 1, INVALID, INVALID, INVALID, INVALID, *self.rect_of(h))
        return 1

    def f_SetWindowPos(self, h, after, x, y, w, hh, flags):
        if h not in self.wins:
            return 0
        r = self.wins[h].rect
        if not flags & 2:
            r[2] += signed(x) - r[0]
            r[3] += signed(y) - r[1]
            r[0], r[1] = signed(x), signed(y)
        if not flags & 1:
            r[2], r[3] = r[0] + signed(w), r[1] + signed(hh)
            self.send(h, 5, 0, (hh & 0xFFFF) << 16 | w & 0xFFFF)
        if flags & 0x40:
            self.show(h)
        return 1

    def f_MoveWindow(self, h, x, y, w, hh, paint):
        return self.f_SetWindowPos(h, 0, x, y, w, hh, 4)

    def f_GetDesktopWindow(self): return 0x10000
    def f_GetParent(self, h): return self.wins[h].parent if h in self.wins else 0
    def f_GetWindow(self, h, cmd): return next(iter(self.wins), 0) if h == 0x10000 and cmd == 5 else 0
    def f_GetTopWindow(self, h): return 0
    def f_GetLastActivePopup(self, h): return h
    def f_GetMenu(self, h): return 0
    def f_GetDlgItem(self, h, i): return 0
    def f_GetDlgCtrlID(self, h): return 0
    def f_IsIconic(self, h): return 0
    def f_IsWindowVisible(self, h): return h in self.wins and self.wins[h].visible
    def f_IsWindowEnabled(self, h): return h in self.wins and self.wins[h].enabled

    def f_EnableWindow(self, h, on):
        was = self.f_IsWindowEnabled(h)
        if h in self.wins:
            self.wins[h].enabled = bool(on)
        return not was

    def f_BringWindowToTop(self, h): return 1

    def f_SetForegroundWindow(self, h):
        if h in self.wins:
            self.activate(h)
        return 1

    def f_GetActiveWindow(self): return self.active
    f_GetForegroundWindow = f_GetActiveWindow
    def f_GetFocus(self): return self.focus
    def f_GetCapture(self): return self.capture

    def f_SetFocus(self, h):
        old, self.focus = self.focus, h
        if h != old:
            self.send(h, 7, old)
        return old

    def f_GetWindowTextA(self, h, buf, n):
        s = (self.wins[h].title if h in self.wins else b"")[:n - 1]
        self.wr(buf, s + b"\0")
        return len(s), quote(s)

    def f_GetWindowTextLengthA(self, h): return len(self.wins[h].title) if h in self.wins else 0
    def f_SetWindowTextA(self, h, s): return self.send(h, 0xC, 0, s)
    def f_WinHelpA(self, h, s, c, d): return 1

    # --- gdi32 ---
    def f_GetDC(self, h): return 0x1100001
    def f_ReleaseDC(self, h, dc): return 1
    def f_DeleteObject(self, h): return 1
    f_DeleteDC = f_DeleteObject

    def f_GetDeviceCaps(self, dc, i):
        return {2: 1, 8: self.mode[0], 10: self.mode[1], 12: self.mode[2], 14: 1, 24: -1, 38: 0x7E99, 88: 96, 90: 96,
                104: 0, 116: 60}.get(i, 0)

    def f_GetStockObject(self, i): return 0x1200000 + i
    def f_CreateBitmap(self, w, h, planes, bpp, bits): return self.handle(kind="bitmap")

    # --- IME: no input context ---
    def f_ImmGetContext(self, h): return 0
    def f_ImmReleaseContext(self, h, c): return 1
    def f_ImmGetOpenStatus(self, c): return 0
    def f_ImmSetOpenStatus(self, c, on): return 0
    def f_ImmGetConversionStatus(self, c, a, b): return 0
    def f_ImmSetConversionStatus(self, c, a, b): return 0
    def f_ImmSimulateHotKey(self, h, k): return 0
    def f_ImmNotifyIME(self, c, a, b, d): return 0

    # --- winspool, comctl32, ole32 ---
    def f_ord17(self): return 0
    def f_CoInitialize(self, r): return 0
    def f_CoUninitialize(self): return 0

    def f_CoCreateInstance(self, clsid, outer, ctx, iid, out):
        g = self.guid(clsid)
        if g == "636b9f10-0c7d-11d1-95b2-0020afdc7421":  # CLSID_DirectMusic, used only by the DirectX version check
            self.w32(out, self.com("IDirectMusic", Obj(kind="dmusic", refs=0)))
            return 0, "DirectMusic"
        self.w32(out, 0)
        return 0x80040154, f"{g}: REGDB_E_CLASSNOTREG"

    # --- Mfx.dll: calls are accepted, nothing is heard; an MP3 'plays' until stopped, videos never start ---
    def f_Mfx_Build(self, p): return 1
    def f_Mfx_Release(self): return 0
    f_Mfx_CD_IsBeingUsed = f_Mfx_CD_Stop = f_Mfx_DisableMCI = f_Mfx_IsEnableMCI = f_Mfx_Release
    f_Mfx_VIDEO_GetColorKey = f_Mfx_VIDEO_GetCurrentTime = f_Mfx_VIDEO_IsPlaying = f_Mfx_Release
    f_Mfx_VIDEO_Stop = f_Mfx_Release
    def f_Mfx_CD_SetValume(self, v): return 0
    f_Mfx_CD_SetMaxValume = f_Mfx_MP3_SetMaxValume = f_Mfx_MP3_SetValume = f_Mfx_WAV_Stop = f_Mfx_CD_SetValume
    f_Mfx_WAV_SetMaxValume = f_Mfx_WAV_SetValume = f_Mfx_VIDEO_GetVideoRect = f_Mfx_CD_SetValume
    def f_Mfx_WAV_GetMaxValume(self): return 100
    f_Mfx_WAV_GetValume = f_Mfx_WAV_GetMaxValume

    def f_Mfx_MP3_Play(self, name, a, b, c):
        self.mp3 = 1
        return 1

    def f_Mfx_MP3_Stop(self): self.mp3 = 0
    def f_Mfx_MP3_IsPlaying(self): return self.mp3
    def f_Mfx_WAV_Play(self, a, b, c, d): return 1
    def f_Mfx_AVI_Play(self, name, rect): return 0
    def f_Mfx_VIDEO_GetPlaybackEvent(self, a, b, c): return 0
    def f_Mfx_VIDEO_Play(self, n, name, a, b, *rect): return 0

    # --- COM ---
    def guid(self, p):
        a, b, c = struct.unpack("<IHH", self.rd(p, 8))
        t = self.rd(p + 8, 8).hex()
        return f"{a:08x}-{b:04x}-{c:04x}-{t[:4]}-{t[4:]}"

    def com(self, iface, obj):
        """New interface pointer on obj."""
        if iface not in self.vtabs:
            meths = VTABLES[iface]
            vt = self.vtabs[iface] = self.alloc(4 * len(meths))
            for i, m in enumerate(meths):
                name, n = m.split("/")
                self.w32(vt + 4 * i, self.slot("COM", f"{iface}::{name}", "stdcall", int(n)))
        p = obj.__dict__.setdefault("ptrs", {}).get(iface)
        if not p:
            p = obj.ptrs[iface] = self.alloc(16, True)
            self.w32(p, self.vtabs[iface])
            self.objs[p] = obj
        obj.refs += 1
        return p

    def com_method(self, name, args):
        iface, meth = name.split("::")
        obj = self.objs.get(args[0])
        if obj is None:
            raise Stop(f"{name} on unknown object {args[0]:08x}")
        self.iface = iface
        fn = getattr(self, f"c_{obj.kind}_{meth}", None) or getattr(self, f"c_{meth}", None)
        return fn, (obj, *args[1:])

    def c_QueryInterface(self, o, iid, out):
        g = self.guid(iid)
        want = IIDS.get(g, "?") or next(iter(o.ptrs))
        family = {"ddraw": "IDirectDraw", "surface": "IDirectDrawSurface"}.get(o.kind, "-")
        if want not in VTABLES or not re.fullmatch(family + r"\d?", want):
            self.w32(out, 0)
            return E_NOINTERFACE, f"{g} not supported"
        self.w32(out, self.com(want, o))
        return 0, want

    def c_AddRef(self, o):
        o.refs += 1
        return o.refs

    def c_Release(self, o):
        o.refs -= 1
        return max(o.refs, 0)

    def f_DirectDrawCreate(self, guid, out, outer):
        self.w32(out, self.com("IDirectDraw", Obj(kind="ddraw", refs=0)))
        return 0

    def f_DirectDrawCreateEx(self, guid, out, iid, outer):
        self.w32(out, self.com("IDirectDraw7", Obj(kind="ddraw", refs=0)))
        return 0

    def c_ddraw_SetCooperativeLevel(self, o, h, flags): return 0

    def c_ddraw_SetDisplayMode(self, o, w, h, bpp, *rest):
        self.mode = (w, h, bpp)
        return 0, f"{w}x{h}x{bpp}"

    def c_ddraw_RestoreDisplayMode(self, o): return 0
    def c_ddraw_FlipToGDISurface(self, o): return 0
    def c_ddraw_WaitForVerticalBlank(self, o, a, b): return 0
    def c_ddraw_TestCooperativeLevel(self, o): return 0
    c_ddraw_RestoreAllSurfaces = c_ddraw_TestCooperativeLevel

    def c_ddraw_GetCaps(self, o, hal, hel):
        for p in (hal, hel):
            if p:
                size = self.r32(p)
                self.wr(p + 4, bytes(size - 4))
                self.w32(p + 4, 0x04400040 | 0x4000000, 0x80000, 0x200)  # BLT, BLTCOLORFILL, COLORKEY
                self.w32(p + 60, 64 << 20, 64 << 20)
        return 0

    def c_ddraw_GetAvailableVidMem(self, o, caps, total, free):
        for p in (total, free):
            if p:
                self.w32(p, 64 << 20)
        return 0

    def pixel_format(self, bpp):
        masks = {16: (0xF800, 0x7E0, 0x1F), 32: (0xFF0000, 0xFF00, 0xFF), 24: (0xFF0000, 0xFF00, 0xFF)}[bpp]
        return struct.pack("<8I", 32, 0x40, 0, bpp, *masks, 0)

    def desc(self, p, w, h, bpp, pitch, mem, caps):
        size = self.r32(p)
        if size not in (108, 124):
            raise Stop(f"DirectDraw surface description of {size} bytes")
        d = struct.pack("<10I", size, 0x100F | (0x800 if mem else 0), h, w, pitch, 0, 0, 0, 0, mem)
        d += bytes(32) + self.pixel_format(bpp) + struct.pack("<I", caps)
        self.wr(p, d.ljust(size, b"\0"))

    def c_ddraw_GetDisplayMode(self, o, p):
        w, h, b = self.mode
        self.desc(p, w, h, b, w * b // 8, 0, 0)
        return 0, f"{w}x{h}x{b}"

    def c_ddraw_EnumDisplayModes(self, o, flags, desc, ctx, cb):
        size = 108 if self.iface in ("IDirectDraw", "IDirectDraw2") else 124
        p = self.alloc(size, True)
        for w, h in ((640, 480), (800, 600), (1024, 768)):
            self.w32(p, size)
            self.desc(p, w, h, 16, w * 2, 0, 0)
            self.w32(p + 24, 60)
            self.event(f"mode {w}x{h}x16")
            if not self.call(cb, p, ctx):
                break
        return 0

    def c_ddraw_CreateClipper(self, o, flags, out, outer):
        self.w32(out, self.com("IDirectDrawClipper", Obj(kind="clipper", refs=0, hwnd=0)))
        return 0

    def c_clipper_SetHWnd(self, o, flags, h):
        o.hwnd = h
        return 0

    def c_clipper_SetClipList(self, o, p, flags): return 0

    def surface(self, w, h, bpp, caps, back=None):
        pitch = (w * bpp // 8 + 7) & ~7
        return Obj(kind="surface", refs=0, w=w, h=h, bpp=bpp, pitch=pitch, mem=self.alloc(pitch * h, True),
                   caps=caps, back=back, keys={}, clip=0)

    def c_ddraw_CreateSurface(self, o, desc, out, outer):
        size, flags, h, w, pitch, backs = struct.unpack("<6I", self.rd(desc, 24))
        if size not in (108, 124):
            raise Stop(f"CreateSurface with a description of {size} bytes")
        caps = self.r32(desc + 104)
        dw, dh, bpp = self.mode
        if caps & 0x200:
            back = self.surface(dw, dh, bpp, 0x4004 | caps & 0x18) if flags & 0x20 and backs else None
            s = self.primary = self.surface(dw, dh, bpp, caps | 0x4000, back)
            what = f"primary {dw}x{dh}x{bpp}" + (" with back buffer" if back else "")
        else:
            if flags & 0x1000 and self.r32(desc + 76) & 0x40:
                bpp = self.r32(desc + 84)
            s = self.surface(w, h, bpp, caps)
            what = f"{w}x{h}x{bpp}"
        iface = {"IDirectDraw": "IDirectDrawSurface", "IDirectDraw2": "IDirectDrawSurface"}.get(
            self.iface, "IDirectDrawSurface4")
        self.w32(out, self.com(iface, s))
        return 0, f"{what} caps={caps:x} desc={size}"

    def c_surface_GetAttachedSurface(self, o, caps, out):
        if not o.back:
            return 0x887600FF, "DDERR_NOTFOUND"
        self.w32(out, self.com(self.iface, o.back))
        return 0

    def c_surface_GetSurfaceDesc(self, o, p):
        self.desc(p, o.w, o.h, o.bpp, o.pitch, 0, o.caps)
        return 0, f"{o.w}x{o.h}x{o.bpp}"

    def c_surface_GetPixelFormat(self, o, p):
        self.wr(p, self.pixel_format(o.bpp))
        return 0

    def c_surface_GetCaps(self, o, p):
        self.w32(p, o.caps)
        return 0

    def c_surface_Lock(self, o, rect, desc, flags, ev):
        x, y = struct.unpack("<2i", self.rd(rect, 8)) if rect else (0, 0)
        self.desc(desc, o.w, o.h, o.bpp, o.pitch, o.mem + y * o.pitch + x * o.bpp // 8, o.caps)
        return 0

    def c_surface_Unlock(self, o, p): return 0
    def c_surface_IsLost(self, o): return 0
    c_surface_Restore = c_surface_IsLost
    def c_surface_GetBltStatus(self, o, f): return 0
    c_surface_GetFlipStatus = c_surface_GetBltStatus

    def c_surface_SetClipper(self, o, c):
        o.clip = c
        return 0

    def c_surface_SetColorKey(self, o, flags, p):
        o.keys[flags] = self.rd(p, 8) if p else None
        return 0

    def c_surface_Flip(self, o, target, flags):
        if not o.back:
            return 0x8876023F, "DDERR_NOTFLIPPABLE"
        o.mem, o.back.mem = o.back.mem, o.mem
        return 0

    def rect(self, p, o):
        return struct.unpack("<4i", self.rd(p, 16)) if p else (0, 0, o.w, o.h)

    def copy(self, d, dx, dy, s, r, key):
        w, h, n = r[2] - r[0], r[3] - r[1], d.bpp // 8
        if s.bpp != d.bpp or dx < 0 or dy < 0 or dx + w > d.w or dy + h > d.h:
            raise Stop(f"blit not supported: {r} of {s.w}x{s.h}x{s.bpp} to {dx},{dy} of {d.w}x{d.h}x{d.bpp}")
        for y in range(h):
            src = self.rd(s.mem + (r[1] + y) * s.pitch + r[0] * n, w * n)
            at = d.mem + (dy + y) * d.pitch + dx * n
            if key is not None:
                k = key[:n]
                old = self.rd(at, w * n)
                src = b"".join(old[i:i + n] if src[i:i + n] == k else src[i:i + n] for i in range(0, w * n, n))
            self.wr(at, src)

    def c_surface_Blt(self, o, drect, src, srect, flags, fx):
        r = self.rect(drect, o)
        if flags & 0x400:  # DDBLT_COLORFILL
            row = struct.pack("<I", self.r32(fx + 80))[:o.bpp // 8] * (r[2] - r[0])
            for y in range(r[1], r[3]):
                self.wr(o.mem + y * o.pitch + r[0] * o.bpp // 8, row)
            return 0, f"fill {r}"
        s = self.objs[src]
        q = self.rect(srect, s)
        if (r[2] - r[0], r[3] - r[1]) != (q[2] - q[0], q[3] - q[1]):
            raise Stop(f"stretching Blt {q} to {r} is not implemented")
        self.copy(o, r[0], r[1], s, q, s.keys.get(8) if flags & 0x8000 else None)
        return 0, f"{q} to {r}"

    def c_surface_BltFast(self, o, x, y, src, srect, flags):
        s = self.objs[src]
        self.copy(o, signed(x), signed(y), s, self.rect(srect, s), s.keys.get(8) if flags & 1 else None)
        return 0

    def screenshot(self, path):
        s = self.primary
        if not s or s.bpp != 16:
            return False
        rows = b""
        for y in range(s.h):
            px = struct.unpack(f"<{s.w}H", self.rd(s.mem + y * s.pitch, s.w * 2))
            rows += b"\0" + b"".join(bytes(((p >> 11) * 255 // 31, (p >> 5 & 63) * 255 // 63, (p & 31) * 255 // 31))
                                     for p in px)

        def chunk(t, d):
            return struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d))
        with open(path, "wb") as f:
            f.write(b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", s.w, s.h, 8, 2, 0, 0, 0))
                    + chunk(b"IDAT", zlib.compress(rows)) + chunk(b"IEND", b""))
        return True


def call_order(path):
    """[(dll!name, return address)] from a trace of this tool or of wemu. COM methods are left out (the two logs name them differently)."""
    out = []
    for line in open(path, encoding="latin-1"):
        m = re.match(r" *\d{6} (\S+?![^(\s]+)\(.* ret=([0-9a-f]{8})", line)
        if m:
            out.append((m[1].lower(), m[2]))
        elif m := re.match(r"call ([0-9a-f]{8}) (\S+![^\s]+)", line):
            out.append((m[2].lower(), m[1]))
    return [c for c in out if not re.match(r"(com|ddraw\.com|wemu)!", c[0])]


def compare(ours, theirs, window=400):
    a, b = call_order(ours), call_order(theirs)
    print(f"{len(a)} calls in {ours}\n{len(b)} calls in {theirs}")
    i = j = same = 0
    seen = {}
    while i < len(a) and j < len(b):
        if a[i] == b[j]:
            i, j, same = i + 1, j + 1, same + 1
            continue
        # nearest place where 4 calls in a row agree again
        hit = next(((x, d - x) for d in range(1, 2 * window) for x in range(d + 1)
                    if a[i + x:i + x + 4] == b[j + d - x:j + d - x + 4]), None)
        x, y = hit or (3, 3)
        kind = (tuple(a[i:i + x]), tuple(b[j:j + y]))
        seen[kind] = seen.get(kind, 0) + 1
        if seen[kind] == 1:
            print(f"after {same} matching calls (ours #{i}, theirs #{j}):" + ("" if hit else " NOT LINED UP AGAIN"))
            for tag, seq in zip(("  only ours  ", "  only theirs"), kind):
                if seq:
                    print(f"{tag} {len(seq):4}: " + ", ".join(f"{n}@{r}" for n, r in seq[:4])
                          + (" ..." if len(seq) > 4 else ""))
        if not hit:
            break
        i, j = i + x, j + y
    repeats = sum(seen.values()) - len(seen)
    print(f"{len(seen)} different gaps, {repeats} repeats of them not printed")
    print(f"{same} calls match in order")


def run(args, path):
    with open(path, "w", encoding="ascii", errors="backslashreplace", newline="\n") as f:
        m = Machine(args, f)
        why = m.main()
    if args.shot and not m.screenshot(args.shot):
        print("no 16-bit primary surface, so no screenshot")
    digest = hashlib.sha256(open(path, "rb").read()).hexdigest()
    print(f"{path}: {m.seq} calls, sha256 {digest}\nstopped: {why}")
    return digest


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--out", default=os.path.join(ROOT, "work", "trace", "trace.log"))
    ap.add_argument("--game", default=os.path.join(ROOT, "work", "game"))
    ap.add_argument("--install-dir", default="C:\\DragonThrone")
    ap.add_argument("--max-calls", type=int, default=20000)
    ap.add_argument("--until")
    ap.add_argument("--twice", action="store_true")
    ap.add_argument("--shot")
    ap.add_argument("--watchdog", type=float, default=100)
    ap.add_argument("--watch", type=lambda s: int(s, 16), nargs="*")
    ap.add_argument("--probe", type=lambda s: int(s, 16), nargs="*")
    ap.add_argument("--no-registry", action="store_true")
    ap.add_argument("--compare")
    ap.add_argument("--signatures", action="store_true")
    args = ap.parse_args()
    if args.signatures:
        for k, (conv, a) in sorted(SIG.items()):
            print(f"{conv:8}{len(a):3} args  ret {4 * len(a) if conv == 'stdcall' else 0:3}  {k}")
        for iface, meths in VTABLES.items():
            for m in meths:
                print(f"stdcall {int(m.split('/')[1]):3} args  ret {4 * int(m.split('/')[1]):3}  "
                      f"{iface}::{m.split('/')[0]}")
        return
    if args.compare:
        return compare(args.out, args.compare)
    os.makedirs(os.path.dirname(os.path.abspath(args.out)), exist_ok=True)
    first = run(args, args.out)
    if args.twice:
        same = first == run(args, args.out + ".2")
        print("IDENTICAL" if same else "DIFFERENT: the trace is not deterministic")
        sys.exit(not same)


if __name__ == "__main__":
    main()
