# Decision: which base runs the game

**Choice: wemu, interpreting the original program.** Measured 2026-12-22 on this PC; nothing has run on an iPad yet.

| | wemu | Theseus |
|---|---|---|
| Got to | Live campaign, skirmish and training; saves; sound, music, video | First DirectDraw surface and a "Please wait" frame, then stops on a null jump |
| Speed in WebAssembly | 50 to 57 frames a second at 1024x768 in desktop Chromium | Not run in a browser |
| Program size | 1.5 MB | 43.5 MB (4.3 MB with brotli) |
| Contains the translated game | No, the game file stays separate | Yes, the module is the translated program |
| Missing | Multiplayer | Resource DLLs, sound, 42 Windows functions, browser host |
| Safari needs | Nothing special | Shared memory, special headers, nightly Rust |

`tools/trace.py` agrees with wemu on the first 6,201 Windows calls. It was not compared with Theseus.

Main risk: an M1 iPad may be slower than this PC, or Safari may refuse the 669 MB of memory. Neither has been measured yet. If it is too slow, wemu can also precompile hot code (untested here), and Theseus remains as a fallback.
