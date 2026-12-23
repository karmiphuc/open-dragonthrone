# Open Dragon Throne

Play your own copy of *Dragon Throne: Battle of Red Cliffs* (2002) in a web browser, with touch or mouse, online or offline. An optional **Steward** can run the city's economy while you fight.

**This repository contains no game files.** You need your own Windows copy, for example the Steam release. This is an unofficial fan project, not connected with or endorsed by the game's developers or publishers.

## What works
Tested on one Windows PC in desktop Chromium:
- The original program runs unmodified in [wemu](https://github.com/44670/wemu), a Windows emulator built for WebAssembly: main menu, campaign, skirmish, training, saves, sound, music and video.
- The Steward has three switches, all off at first: Economy, Supply and Affairs. It gives the orders a player could give, at the same prices, and your own orders win. See [docs/STEWARD.md](docs/STEWARD.md).

Not tested: iPad, Safari, and playing the campaign from start to end. Multiplayer is not supported.

## Set up
You need Git, Bash (Git Bash on Windows), Python 3.10 or newer, Rust with the `wasm32-unknown-unknown` target, and ffmpeg.

1. Copy your installed game folder to `work/game/`. Leave out `ddraw.dll`, `winmm.dll`, `z_winmm.dll` and `DDrawCompat.ini`. Never work on the original folder.
2. Get and build the emulator:
   ```sh
   rustup target add wasm32-unknown-unknown
   bash tools/get_wemu.sh
   bash tools/build_wemu.sh
   ```
3. Build the player and pack your game:
   ```sh
   python tools/build_site.py
   python tools/make_pack.py
   ```
4. Run `python tools/serve.py` and open http://localhost:8137/.

`python tools/verify_formats.py "path/to/the/game"` checks the file-format notes against your copy.

Everything made from the game goes into `work/`, which Git ignores. **Do not share or publish it.** That includes the game pack and the optional faster engine from `build_wemu.sh fast`, which contains translated game code.

To use it on several of your own devices, [docs/CLOUDFLARE.md](docs/CLOUDFLARE.md) describes a private copy behind a password. It needs Node and Wrangler installed in `work/wrangler`.

## What is here
| Path | Content |
|---|---|
| `web/` | The player and the Steward |
| `patches/wemu/` | Changes to wemu, applied by `tools/get_wemu.sh` |
| `tools/` | Build, packing, tracing and research scripts |
| `cloudflare/` | Password gate for a private copy |
| `tests/` | Checks for saves, the fast engine and the password gate. The last two need a private Cloudflare build |
| `docs/` | Notes on the program, its file formats and the Steward |

## Licences
Copyright 2026 karmiphuc. The code and notes here are under the [Apache License 2.0](LICENSE), and so is [wemu](https://github.com/44670/wemu), which `patches/wemu/` changes. The licence does not cover the game: its program, name and content belong to their owners.
