"""Serve work/site on this computer, together with the private game pack.

Usage: python tools/serve.py [--port 8137]
Listens on 127.0.0.1 only, because the pack holds game files.
"""
import argparse
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


class Handler(SimpleHTTPRequestHandler):
    extensions_map = {**SimpleHTTPRequestHandler.extensions_map, ".wasm": "application/wasm",
                      ".js": "text/javascript", ".webmanifest": "application/manifest+json"}

    def translate_path(self, path):
        if path.split("?")[0] == "/dragonthrone.dtpack":
            return str(ROOT / "work/pack/dragonthrone.dtpack")
        if path.split("?")[0] == "/fast.wasm":
            native = ROOT / "work/native"
            same = all((native / f).exists() for f in ("plain.src", "fast.src")) and \
                (native / "plain.src").read_text() == (native / "fast.src").read_text()
            return str(native / ("fast.wasm" if same else "none"))
        return super().translate_path(path)

    def end_headers(self):
        self.send_header("Cache-Control", "no-cache")
        super().end_headers()

    def log_message(self, *args):
        pass


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=8137)
    port = parser.parse_args().port
    print(f"http://localhost:{port}/", flush=True)
    ThreadingHTTPServer(("127.0.0.1", port), partial(Handler, directory=str(ROOT / "work/site"))).serve_forever()
