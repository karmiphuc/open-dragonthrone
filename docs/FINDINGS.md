# Findings: the original game

Inspected 2026-12-22 from the Steam install (app 2633500), read-only. Format claims can be re-checked with `python tools/verify_formats.py`, which reads the whole install (all checks passed 2026-12-22). Each item is marked **Verified** (decoded, measured or read in the binary), **Inferred**, or **Unknown**.

## Install
- **Verified:** 692 files, 412 MB. Largest parts: `Res\` 136 MB, two AVI files 148 MB, `Dialog\` MP3s 59 MB.
- The install folder is never modified. All work happens on a copy in `work/`.

## Executable: `dragonthrone.exe`
| Fact | Status |
|---|---|
| 32-bit x86, linker version 6 (Visual C++ 6 era), MFC, timestamp 2002-02-28, 2.9 MB (2.64 MB code) | Verified |
| Sections look unpacked (code entropy 6.2) and no Steam API is imported | Verified |
| 302 imported functions. Graphics enter through one import, `DirectDrawCreate`; the display code at `0x63e11d` asks that object for **IDirectDraw4**. The version 2 and 7 IDs are used only in the DirectX version check | Verified |
| No thread-creation import. One message loop at `0x487770` calls one idle function at `0x488d60` | Verified |
| About 4,300 distinct direct call targets, 9,200 indirect calls, 420 indirect jumps (linear disassembly, so approximate). 344 of 350 jump tables resolve directly to code addresses, about 5,500 entries; the end of each table is a guess | Verified |
| No `.reloc` section, so the program must load at `0x400000` | Verified |
| Windows structured exception handling (`fs:[0]`) is used throughout; the C++ runtime is linked in | Verified |
| Contains disc-check code around `0x488400`, plus registry names such as `ObjectKey` and `NODISK`. How the Steam copy satisfies it is not known | Partly verified |
| Very little floating point. The few SSE/MMX hits look like data decoded as code | Inferred |
| `DINPUT.DLL` and `D3D8.DLL` are only loaded near the DirectX version check | Inferred |
| `wsock32.dll` is loaded at run time, so multiplayer can be left out | Inferred |
| Game speed may depend on loop rate: the Steam build caps the message loop at 40 (`DDrawCompat.ini`) | Inferred, measure it |
| Displays 800x600 and 1024x768 in 16-bit colour (bundled manual) | Verified |
| Install settings and language are read from the registry; the web port must supply those values | Verified |

`Mfx.dll` is the game's own audio/video library. The game imports 27 functions from it (WAV, MP3, CD, video), and they can be replaced as a unit. It does use a thread, but we would not run it.

The Steam release already relies on a patched `ddraw.dll` (DDrawCompat), a proxy `winmm.dll` and a Windows compatibility database.

## City management in the original
From the bundled French manual and the English game text; **Verified** as documented, not yet observed in play.
- Raw goods: corn, meat, timber, iron. Made goods: food, wine. These are stored per city; gold is shared across the realm.
- Laborers do all gathering, farming, production, building, repair and transport. Houses limit their number (8 per house). Farms and workshops take up to 5 each.
- High tax raises gold but lowers morale, then population.
- Four officer posts (Administrative, Science, Security, Sacrifice) unlock diplomacy, advanced research, public security and national sacrifices.
- Troops away from a city need food and wine from camps and Supply Wagons, or they lose strength and eventually training.
- Existing automation: laborers have Manual and Auto modes (Auto builds or repairs), and `Q` selects an idle laborer.

## File formats
| Files | Content | Status |
|---|---|---|
| `Res\res00` to `res04.dll` | Sprites and UI as PE resources, "xbm" format | **Verified:** all 8,510 images have a valid structure; samples from four libraries viewed. `res02.dll` (64 MB) holds 166 images, up to 800x600 |
| `Res\spr.dll` | 278 numbered records, probably animation tables | Count verified, layout unknown |
| `Res\adv.lib` | Terrain tiles, 32x32 | **Verified:** 8,704 of 8,704 decoded |
| `SCNS\*.map` | Terrain grid | **Verified:** all 91 files parse and every tile number is valid (82 are 128x128, 9 are 256x256). One rendered. Trust the size in the file, not its name: `cao_lev3_128_128.map` is 256x256 |
| `SCNS\*.scn` | Names the map, tileset and `.int` file | Verified: all 91 name a map that exists |
| `SCNS\*.int`, `LEVS\*.int` | Records after an `Init` header (initial placement?) | Record layout unknown |
| `LEVS\*.tsk`, `*.dmo` | Missions, objectives, scripted scenes | Layout unknown |
| `DATA\snd.lib` | Sound effects | **Verified:** 142 embedded WAVs; uncompressed, 8 or 16-bit, mono or stereo, 8,000 to 44,100 Hz |
| `DATA\*.txs`, `*.txd` | Interface text and biographies, UTF-16, 8 languages | Verified readable (English) |
| `DATA\STORYMAN.TBL` | 399 characters | Count verified, fields unknown |
| `DATA\MODEL.MDL` | 273 object definitions | Count verified, fields unknown |
| `DATA\skilltable.tbl`, `SCIENCE.*`, `obd.tbl`, `ACT.LIB` | Rules data | Fields unknown |
| `DATA\*.fnt`, `*.tib` | Bitmap fonts | Layout unknown |
| `DATA\Fod.avi`, `gpmom.avi` | Cinepak, 640x480, 2,806 and 1,236 frames | Verified; must be converted for Safari |

### "xbm" image layout
Little-endian. Header is 64 bytes: magic `xbm\0`; width at `0x14`; height at `0x18`; bits per pixel (16) at `0x1C`; colour-RLE flag at `0x1E`; transparent colour at `0x20` (`0xF81F`, except 28 images in `res00.dll` that use `0xF01F`, so read it per image); alpha-plane flag at `0x24`; alpha-RLE flag at `0x27`; alpha size at `0x28`; colour size at `0x2C`.

Data order: optional 8-bit alpha plane, then an RGB565 colour plane. An RLE plane starts with one 32-bit row offset per row, relative to the start of that plane. Each row alternates *skip* and *count* (16-bit, measured in **bytes**), with `count` bytes of data after each count, until the row width is reached.

### `adv.lib` layout
32-bit tile count, then one absolute 32-bit offset per tile, then images in the format above.

### `.map` layout
Width and height are 16-bit values at `0x22` and `0x24`. Cells start at byte 550, 8 bytes each: base tile, overlay tile, flags, unknown (16-bit each, `0xFFFF` = none). Flag values found: `0x0`, `0xF`, `0x1F`, `0x30`, `0x800F`. They probably hold passability.



## Running the program (2026-12-22)
All **Verified** on this PC unless marked. None of it has been tried on an iPad.

- **Registry:** five reads, all under `HKLM\SOFTWARE\Object Software (Beijing) Co., Ltd.\Fate of the Dragon Expansion\1.00.000`: Guid, Version, Language, Publisher, InstallType. Without `Language` it looks for `data\CHINESEPRC.txs` and faults at `0x661fa0`.
- **Disc check (`0x4882a0`):** passes as shipped. The compare fails, but an unconditional jump at `0x4885dd` goes to the success path. Inferred: the publisher neutralised it.
- **Loop:** the game polls without sleeping, so the player paces it to 60 frames a second.
- **Clock:** the suggested save name uses UTC, and typed text is shown in capitals. Both are the game's own behaviour.
- **Saves:** `C:\Save\<name>`, about 1.7 MB each.
- **`snd.lib`:** `0x20c` header, 200 sounds of `0x598` bytes, 400 names of `0x10c` bytes, then the WAVs.
- **Speed:** 50 to 56 frames a second in a live 1024x768 skirmish in desktop Chromium, with 669 MB of WebAssembly memory. Interpreter only, no translated code. See the next section for the faster engine.

## City rules and speed, measured in the running game (2026-12-22)
All **Verified** on this PC in the real program unless marked. The addresses the Steward uses are in `web/steward.js`.

- **Tax:** about 28% is the highest rate that keeps morale steady.
- **Stocks:** no storage limit below 65,535. Storehouses only shorten the walk.
- **Food:** troops in the city eat about 1 food per unit per game day (312 ticks). The 100 food at the start is gone in about 3 minutes.
- **Fields and sties** cost 40 timber each and are reused by later workers.
- **A skirmish city left alone** is starving at minute 4 and has lost all its buildings by minute 24.
- **Orders:** virtual function `0x40` of a unit; `0x14` work at a target, `0x1c` join a building site, `0xcd` repair, `0xca` transport, `0x0a` walk, `0x15` stop.
- **Placement check `0x49fdc0`** also says yes on land the player has not seen, so the Steward tests that itself.
- **Translated engine:** 15 to 25 times faster than the interpreter; 60 frames a second at 3.6 ms per frame in a live skirmish in desktop Chromium, still 669 MB. It contains translated game code, so it stays in `work/` and goes online only encrypted. Not tried in Safari.
