// The faster emulator on a device: first visit, later visits, offline, a new version, a dead network, signed out.
// Runs the player's own functions against the encrypted files in work/cloudflare/site. Needs build_cloudflare.mjs.
import { existsSync, readFileSync } from "node:fs";
const src = readFileSync("web/engine.js", "utf8"), SITE = "work/cloudflare/site/";
const cut = (from, to) => src.slice(src.indexOf(from), src.indexOf(to));
const code = cut('let slowReason = ""', "async function boot(") + cut("function readKey(", "// GCM also proves") + cut("const decrypt = ", "const decryptPart");
const disk = new Map(); let asked = [], room = Infinity, net = "on", patch = (m) => m;
const root = { async *keys() { yield* [...disk.keys()]; }, removeEntry: async (n) => { disk.delete(n); },
  getFileHandle: async (name, o) => { if (!disk.has(name) && !o?.create) throw new Error("not there"); return {
    getFile: async () => new Blob([disk.get(name)]),
    createSyncAccessHandle: async () => ({ truncate() { disk.set(name, new Uint8Array()); }, write(b) { const n = Math.min(room, b.length); disk.set(name, b.slice(0, n)); return n; }, flush() {}, close() {} }) }; } };
const fetch = async (url, { signal } = {}) => {
  asked.push(url);
  if (net === "off") throw new TypeError("offline");
  if (net === "dead") return new Promise((_, no) => signal.addEventListener("abort", () => no(signal.reason)));
  if (net === "out") return new Response("sign in", { status: 401 });
  if (url === "pack-key") return new Response(readFileSync("work/cloudflare/pack-key.txt"));
  if (url === "pack.json") return new Response(JSON.stringify(patch(JSON.parse(readFileSync(SITE + url)))), { headers: { "content-type": "application/json" } });
  return existsSync(SITE + url) ? new Response(readFileSync(SITE + url)) : new Response("", { status: 404 });
};
const make = () => new Function("navigator", "fetch", "decoder", "encoder", "root", code + "; return { fastEmulator, why: () => slowReason, remove: () => { removals++; return forgetFast(root()); } };")(
  { storage: { getDirectory: async () => root } }, fetch, new TextDecoder(), new TextEncoder(), () => root);
const plain = readFileSync(SITE + "wemu.wasm"); let bad = 0;
const ok = (name, good, more = "") => { console.log(good ? "ok  " : "FAIL", name, more); if (!good) bad++; };
const visit = async () => { asked = []; const f = make(), t = performance.now(); const m = await f.fastEmulator(plain).catch((e) => { if (net === "on") console.log("    ", e); return null; }); const ms = performance.now() - t; await new Promise((r) => setTimeout(r, 1500)); return { m, ms, why: f.why() }; };
let v = await visit(); const name = [...disk.keys()][0];
ok("first visit downloads and keeps it", v.m instanceof WebAssembly.Module && disk.size === 1 && !v.why, name);
v = await visit(); ok("next visit uses the kept one", v.m && asked.join() === "pack.json", asked.join());
net = "off"; v = await visit(); ok("offline uses the kept one", Boolean(v.m));
net = "dead"; v = await visit(); ok("a dead network does not hold up a kept one", v.m && v.ms < 3000, `${v.ms | 0} ms`);
net = "on"; const [, made] = name.split("-"); disk.set(`fast-${made}-00.wasm`, disk.get(name)); disk.delete(name);
v = await visit(); ok("a newer one replaces the kept one", v.m && disk.size === 1 && disk.has(name), [...disk.keys()].join());
disk.set(name, disk.get(name).slice(0, 5000)); v = await visit(); ok("a damaged one is fetched again", v.m && disk.get(name).length > 1e6);
disk.clear(); net = "dead"; v = await visit(); ok("nothing kept and a dead network gives up soon", !v.m && v.ms < 6000 && v.why === "offline", `${v.ms | 0} ms`);
net = "on"; { const f = make(), going = f.fastEmulator(plain); await new Promise((r) => setTimeout(r, 5)); await f.remove(); await going; await new Promise((r) => setTimeout(r, 300)); ok("removed during the download stays removed", disk.size === 0); }
disk.set(`fast-${made}-00.wasm`, readFileSync("work/native/fast.wasm")); room = 20; v = await visit(); ok("a full device keeps the old one", v.m && [...disk.keys()].join() === `fast-${made}-00.wasm`); room = Infinity; disk.clear();
net = "out"; v = await visit(); ok("signed out is noticed", !v.m && v.why === "login");
net = "on"; patch = (m) => ({ ...m, fast: { ...m.fast, made: "0".repeat(16) } }); v = await visit(); ok("one for another version is refused", !v.m && disk.size === 0);
patch = ({ fast, ...m }) => m; v = await visit(); ok("a site without one is fine", !v.m && !v.why);
console.log(bad ? `${bad} FAILED` : "All checks passed"); process.exit(bad ? 1 : 0);
