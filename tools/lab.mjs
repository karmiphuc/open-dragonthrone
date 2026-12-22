// Research bench: runs the real game in Node on a virtual clock, much faster than real time, and lets a script read
// and write its memory, call its functions, click, and record which functions run.
//
//   import { boot, restore } from "./lab.mjs";
//   const g = await restore("work/lab/skirmish.snap");
//
// Guest addresses equal wasm addresses, so g.u32(0x707e2c) reads the game's own memory.
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import { NodeVfsStore, serviceNodeVfsRequest } from "../vendor/wemu/tools/wemu-node.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const LAB_WASM = path.join(ROOT, "work/wemu-lab-target/wasm32-unknown-unknown/release/wemu.wasm");
const GAME = path.join(ROOT, "work/game");
export const IDLE = 0x487820; // PeekMessage has just found nothing: the game is between two updates
const PAGE = 65536;
const COMPANY = "hklm\\Software\\Object Software (Beijing) Co., Ltd.";
const PRODUCT = `${COMPANY}\\Fate of the Dragon Expansion\\1.00.000`;
const REGISTRY = [
  [PRODUCT, "InstallType", "Maximum"], [PRODUCT, "BR", "D|2002-03-27 11:00"], [PRODUCT, "exec", "C:\\dragonthrone.exe"],
  [PRODUCT, "InstallPath", "C:"], [PRODUCT, "publisher", "Strategy First"], [PRODUCT, "language", "ENGLISH"],
  [COMPANY, "SLV", "ENGLISH"], [COMPANY, "DA565555", "6"],
];

class Game {
  constructor(e) { this.mips = 60; this.e = e; this.now = 1000; this.store = new NodeVfsStore(); this.out = []; }
  get view() { if (this.v?.buffer !== this.e.memory.buffer) this.v = new DataView(this.e.memory.buffer); return this.v; }
  u8(a) { return this.view.getUint8(a); }
  u16(a) { return this.view.getUint16(a, true); }
  i16(a) { return this.view.getInt16(a, true); }
  u32(a) { return this.view.getUint32(a, true); }
  i32(a) { return this.view.getInt32(a, true); }
  w8(a, x) { this.view.setUint8(a, x); }
  w16(a, x) { this.view.setUint16(a, x, true); }
  w32(a, x) { this.view.setUint32(a, x, true); }
  bytes(a, n) { return new Uint8Array(this.e.memory.buffer, a, n).slice(); }
  dump(a, n = 64) { const r = []; for (let i = 0; i < n; i += 4) r.push((i % 32 ? "" : `\n${(a + i).toString(16)}: `) + this.u32(a + i).toString(16).padStart(8, "0")); return r.join(" "); }
  str(p, n) { return new TextDecoder().decode(new Uint8Array(this.e.memory.buffer, p, n).slice()); }
  check(rc, what) { if (rc < 0) throw new Error(`${what}: ${this.str(this.e.wemu_last_error_ptr(this.h), this.e.wemu_last_error_len(this.h))}`); return rc; }
  put(data, fn) {
    const b = typeof data === "string" ? new TextEncoder().encode(data) : data, p = this.e.wemu_alloc(b.length);
    new Uint8Array(this.e.memory.buffer, p, b.length).set(b);
    try { return fn(p, b.length); } finally { this.e.wemu_free(p, b.length); }
  }
  get insns() { return (this.e.wemu_insns_lo(this.h) >>> 0) + this.e.wemu_insns_hi(this.h) * 2 ** 32; }
  file() {
    const e = this.e, h = this.h, id = e.wemu_pending_vfs_request_id(h);
    const f = (n) => this.str(e[`wemu_pending_vfs_request_${n}_ptr`](h), e[`wemu_pending_vfs_request_${n}_len`](h));
    const request = { id, kind: e.wemu_pending_vfs_request_kind(h), path: f("path"), target: f("target"), display: f("display"), attrs: e.wemu_pending_vfs_request_attrs(h),
      offset: (e.wemu_pending_vfs_request_offset_lo(h) >>> 0) + (e.wemu_pending_vfs_request_offset_hi(h) >>> 0) * 2 ** 32, len: e.wemu_pending_vfs_request_len(h) >>> 0,
      data: this.bytes(e.wemu_pending_vfs_request_data_ptr(h), e.wemu_pending_vfs_request_data_len(h)) };
    this.check(e.wemu_start_vfs_request(h, id), "start file request");
    serviceNodeVfsRequest(request, this.store, (i, status, n, data) => this.put(data, (p, l) => this.check(e.wemu_complete_vfs_request(h, i, status, n, p, l), "file")));
  }
  // One slice. Returns the emulator's result code.
  slice() {
    const before = this.insns;
    const r = this.check(this.e.wemu_run_for(this.h, 0, 0, 4), "run");
    this.now += Math.max(0.2, (this.insns - before) / (this.mips * 1000));
    if (r === 4 || this.e.wemu_pending_vfs_request_id(this.h)) this.file();
    if (r >= 10) throw new Error(`game stopped: ${r}`);
    const wake = this.e.wemu_next_wake_ms(this.h) >>> 0;
    if (wake !== 0xffffffff && wake > 0) this.now += wake;
    return r;
  }
  run(ms) { const end = this.now + ms; while (this.now < end) this.slice(); return this; }
  // Run on until the game is between two updates: the only place to call functions or change memory.
  idle() { for (let i = 0; i < 100000; i++) { this.slice(); if ((this.e.wemu_eip(this.h) >>> 0) === IDLE) return this; } throw new Error("never idle"); }
  call(func, ecx = 0, ...args) {
    if ((this.e.wemu_eip(this.h) >>> 0) !== IDLE) this.idle();
    const p = this.e.wemu_alloc(args.length * 4 + 4);
    args.forEach((a, i) => this.w32(p + 4 + i * 4, a >>> 0));
    try { this.check(this.e.wemu_call_guest(this.h, func, ecx >>> 0, p + 4, args.length, p), "call"); return this.u32(p); }
    finally { this.e.wemu_free(p, args.length * 4 + 4); }
  }
  move(x, y) { this.e.wemu_mouse_move(this.h, x, y); return this.run(60); }
  click(x, y, wait = 400) { this.move(x, y); this.e.wemu_mouse_down(this.h, x, y); this.run(80); this.e.wemu_mouse_up(this.h, x, y); return this.run(wait); }
  rclick(x, y, wait = 400) { this.move(x, y); this.e.wemu_mouse_right_down(this.h, x, y); this.run(80); this.e.wemu_mouse_right_up(this.h, x, y); return this.run(wait); }
  key(vk, wait = 300) { this.e.wemu_key_down(this.h, vk); this.run(80); this.e.wemu_key_up(this.h, vk); return this.run(wait); }
  shot(file) { this.check(this.e.wemu_screenshot_png(this.h), "screenshot"); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, this.bytes(this.e.wemu_blob_ptr(this.h), this.e.wemu_blob_len(this.h))); return this; }
  // Record while fn runs. probes: code addresses whose registers and stack are logged. watch: dwords whose writers are logged.
  // Returns { log: [...], calls: Map(target -> {count, order, caller, ecx, args}) }; caller is the call instruction's address.
  record(fn, { probes = [], watch = [] } = {}) {
    const lab = (o, v) => this.e.wemu_lab(this.h, o, v);
    lab(3, 0); probes.forEach((p) => lab(1, p)); watch.forEach((w) => lab(2, w)); lab(0, 1);
    try { fn(this); } finally { this.text = this.str(0, 0); const n = lab(9, 0); this.text = this.str(this.e.wemu_blob_ptr(this.h), n); lab(0, 0); lab(3, 0); }
    const log = [], calls = new Map();
    for (const l of this.text.split("\n")) {
      if (!l.startsWith("call ")) { if (l) log.push(l); continue; }
      const [, to, count, order, caller, ecx, ...args] = l.split(" ");
      calls.set(parseInt(to, 16), { count: +count, order: +order, caller: parseInt(caller, 16), ecx: parseInt(ecx, 16), args: args.map((a) => parseInt(a, 16)) });
    }
    return { log, calls };
  }
  save(file) {
    this.idle();
    const m = new Uint8Array(this.e.memory.buffer), pages = [], parts = [];
    for (let i = 0; i < m.length; i += PAGE) { const w = new Uint32Array(m.buffer, i, PAGE / 4); if (w.some((x) => x)) { pages.push(i / PAGE); parts.push(m.subarray(i, i + PAGE)); } }
    const overlay = [...this.store.overlay].map(([k, b]) => [k, b && Buffer.from(b).toString("base64")]);
    const head = Buffer.from(JSON.stringify({ h: this.h, now: this.now, size: m.length, pages, files: [...this.store.files], overlay, nodes: [...this.store.nodes] }));
    const len = Buffer.alloc(4); len.writeUInt32LE(head.length);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, zlib.gzipSync(Buffer.concat([len, head, ...parts]), { level: 1 }));
    return this;
  }
}

async function open(wasm = LAB_WASM) {
  let g;
  const { instance } = await WebAssembly.instantiate(fs.readFileSync(wasm), { env: {
    wemu_console_log(p, n) { g.out.push(g.str(p, n)); }, wemu_now_ms: () => g?.now ?? 1000, wemu_canvas_text: () => 0 } });
  return (g = new Game(instance.exports));
}

export async function boot({ wasm, seed = 0 } = {}) {
  const g = await open(wasm), e = g.e, h = (g.h = e.wemu_new(800, 600));
  g.now += seed;
  e.wemu_set_ansi_code_page(h, 1252);
  g.check(e.wemu_enable_async_vfs_writes(h), "async files");
  const walk = (dir, guest) => {
    g.put(guest, (p, n) => g.check(e.wemu_add_vfs_metadata(h, p, n, 0x10), "folder"));
    for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
      const host = path.join(dir, d.name), name = `${guest.replace(/\\$/, "")}\\${d.name}`;
      if (d.isDirectory()) { walk(host, name); continue; }
      const size = fs.statSync(host).size;
      g.put(name, (p, n) => { g.check(e.wemu_add_async_file(h, p, n, size, 0, 0), name); g.check(e.wemu_guest_path_key(h, p, n), name); });
      g.store.files.set(g.str(e.wemu_blob_ptr(h), e.wemu_blob_len(h)), host);
      if (/\.(dll|ocx)$/i.test(name)) { const data = fs.readFileSync(host), q = e.wemu_alloc(data.length); new Uint8Array(e.memory.buffer, q, data.length).set(data); g.put(name, (p, n) => g.check(e.wemu_add_file_owned(h, p, n, q, data.length), name)); }
      g.put(name, (p, n) => g.check(e.wemu_add_vfs_metadata(h, p, n, 0x80), name));
    }
  };
  walk(GAME, "C:\\");
  for (const [k, n, v] of REGISTRY) g.put(k, (a, b) => g.put(n, (c, d) => g.put(`${v}\0`, (x, y) => g.check(e.wemu_registry_set(h, a, b, c, d, 1, x, y), n))));
  g.put("C:\\dragonthrone.exe", (p, n) => g.put(fs.readFileSync(path.join(GAME, "dragonthrone.exe")), (a, b) => g.check(e.wemu_load_exe(h, p, n, a, b), "load")));
  return g;
}

export async function restore(file, wasm) {
  const g = await open(wasm), b = zlib.gunzipSync(fs.readFileSync(path.resolve(ROOT, file))), n = b.readUInt32LE(0), s = JSON.parse(b.subarray(4, 4 + n));
  const m = g.e.memory; if (m.buffer.byteLength < s.size) m.grow((s.size - m.buffer.byteLength) / PAGE);
  const to = new Uint8Array(m.buffer); to.fill(0);
  s.pages.forEach((p, i) => to.set(b.subarray(4 + n + i * PAGE, 4 + n + (i + 1) * PAGE), p * PAGE));
  Object.assign(g, { h: s.h, now: s.now });
  g.store.files = new Map(s.files); g.store.nodes = new Map(s.nodes);
  g.store.overlay = new Map(s.overlay.map(([k, x]) => [k, x && new Uint8Array(Buffer.from(x, "base64"))]));
  return g;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // node tools/lab.mjs: start a skirmish and store it as work/lab/skirmish.snap
  const t = performance.now(), g = await boot();
  g.run(4500).click(300, 200, 2500).click(300, 200, 4000).shot("work/lab/1.png").click(398, 358, 1500).click(398, 438, 2500).shot("work/lab/2.png").click(602, 517, 12000).shot("work/lab/skirmish.png");
  console.log(`game ms ${Math.round(g.now)}, real ms ${Math.round(performance.now() - t)}, insns ${g.insns}`);
  g.save("work/lab/skirmish.snap");
  console.log("saved", fs.statSync("work/lab/skirmish.snap").size);
}
