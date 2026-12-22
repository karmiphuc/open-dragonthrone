// Emulator worker: owns the wasm module, the game files and the screen.
// Messages in and out are plain objects with a `type`. Contains no game data.

importScripts("steward.js");

const MAGIC = "DTPACK01";
const RUN = { TIMEOUT: 0, WAITING: 1, ASYNC_IO: 2, STOP_BASE: 10 };
const SLICE_MS = 12;
const FRAME_MS = 1000 / 60;
const BLOCK = 256 * 1024;
const CACHE_BLOCKS = 256; // 64 MiB
const STORED_PACK = "game.dtpack";
const SERVER_PACK = "dragonthrone.dtpack";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const post = (type, fields = {}, transfer = []) => self.postMessage({ type, ...fields }, transfer);

// ---------------------------------------------------------------- game files

/** Read-only view of a pack Blob, with a small block cache. */
class Pack {
  static async open(blob) {
    const head = new Uint8Array(await blob.slice(0, 12).arrayBuffer());
    if (decoder.decode(head.subarray(0, 8)) !== MAGIC) {
      throw new Error("This is not a Dragon Throne game file (.dtpack).");
    }
    const length = new DataView(head.buffer).getUint32(8, true);
    const index = JSON.parse(decoder.decode(await blob.slice(12, 12 + length).arrayBuffer()));
    const pack = new Pack();
    pack.blob = blob;
    pack.index = index;
    pack.base = 12 + length;
    pack.files = new Map(index.files.map((file) => [file.p.toLowerCase(), file]));
    pack.cache = new Map();
    const last = index.files[index.files.length - 1];
    if (!last || blob.size < pack.base + last.o + last.s) {
      throw new Error("The game file is incomplete. Copy it to this device again.");
    }
    return pack;
  }

  async block(number) {
    let bytes = this.cache.get(number);
    if (bytes) this.cache.delete(number);
    else bytes = new Uint8Array(await this.blob.slice(number * BLOCK, (number + 1) * BLOCK).arrayBuffer());
    this.cache.set(number, bytes);
    if (this.cache.size > CACHE_BLOCKS) this.cache.delete(this.cache.keys().next().value);
    return bytes;
  }

  async read(file, offset, length) {
    const start = this.base + file.o + Math.min(offset, file.s);
    const end = this.base + file.o + Math.min(offset + length, file.s);
    if (end - start > 4 * BLOCK) return new Uint8Array(await this.blob.slice(start, end).arrayBuffer());
    const out = new Uint8Array(end - start);
    for (let at = start; at < end;) {
      const number = Math.floor(at / BLOCK);
      const block = await this.block(number);
      const from = at - number * BLOCK;
      const part = block.subarray(from, Math.min(block.length, from + end - at));
      if (!part.length) throw new Error("The game file ended early.");
      out.set(part, at - start);
      at += part.length;
    }
    return out;
  }

  find(path) { return this.files.get(path.toLowerCase()); }

  async readAll(path) {
    const file = this.find(path);
    return file ? this.read(file, 0, file.s) : null;
  }
}

/** Files the game writes (saves, options), kept in IndexedDB. */
class Saves {
  static async open() {
    const all = new Saves();
    all.items = new Map(); // key -> { display, attrs, bytes | null, deleted }
    all.dirty = new Set();
    all.lastWrite = -Infinity;
    all.queue = Promise.resolve();
    try {
      await all.connect();
      const store = all.db.transaction("saves").objectStore("saves");
      const [keys, values] = await Promise.all([store.getAllKeys(), store.getAll()].map((request) =>
        new Promise((resolve, reject) => {
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        })));
      keys.forEach((key, index) => all.items.set(key, values[index]));
    } catch {
      all.db = null;
      all.unavailable = true;
    }
    return all;
  }

  async connect() {
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open("dragon-throne", 1);
      request.onupgradeneeded = () => request.result.createObjectStore("saves");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    db.onclose = () => { if (this.db === db) this.db = null; };
    this.db = db;
  }

  set(key, item) {
    this.items.set(key, item);
    this.dirty.add(key);
    this.lastWrite = performance.now();
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.flush(), 250);
  }

  /** Writes everything that changed. True when nothing is left unsaved. */
  flush() {
    clearTimeout(this.timer);
    this.queue = this.queue.then(() => this.write());
    return this.queue;
  }

  async write() {
    if (!this.dirty.size) return true;
    if (this.unavailable) return false;
    const keys = [...this.dirty];
    this.dirty.clear();
    // iPadOS can drop the connection while the app is in the background.
    for (let attempt = 0; ; attempt++) {
      try {
        if (!this.db) await this.connect();
        await new Promise((resolve, reject) => {
          const tx = this.db.transaction("saves", "readwrite");
          for (const key of keys) tx.objectStore("saves").put(this.items.get(key), key);
          tx.oncomplete = resolve;
          tx.onabort = tx.onerror = () => reject(tx.error);
        });
        if (this.failing) post("notice", { text: "Your saved games are safe on this device again." });
        this.failing = false;
        return true;
      } catch (error) {
        try { this.db?.close(); } catch { /* already gone */ }
        this.db = null;
        if (attempt < 1) continue;
        for (const key of keys) this.dirty.add(key);
        this.failing = true;
        post("notice", { text: `The game could not be saved on this device yet: ${error?.message || error}. Trying again.` });
        clearTimeout(this.timer);
        this.timer = setTimeout(() => this.flush(), 5000);
        return false;
      }
    }
  }

  close() { clearTimeout(this.timer); this.db?.close(); }
}

// Backup file: magic, u32 index length, JSON index, then the bytes of each item.
const SAVES_MAGIC = "DTSAVES1";

async function exportSaves() {
  const all = saves || await Saves.open(); // Memory may hold saves that storage refused.
  const items = [];
  const parts = [];
  let at = 0;
  for (const [key, { bytes, ...rest }] of all.items) {
    items.push({ key, ...rest, at, size: bytes ? bytes.length : null });
    if (bytes) { parts.push(bytes); at += bytes.length; }
  }
  if (all !== saves) all.close();
  const index = encoder.encode(JSON.stringify(items));
  const length = new Uint8Array(4);
  new DataView(length.buffer).setUint32(0, index.length, true);
  return new Blob([SAVES_MAGIC, length, index, ...parts]);
}

/** Adds the files of a backup, replacing those with the same name. Never deletes a save. */
async function importSaves(blob) {
  const raw = new Uint8Array(await blob.arrayBuffer());
  const wrong = () => new Error("This is not a complete backup of saved games.");
  if (raw.length < 12 || decoder.decode(raw.subarray(0, 8)) !== SAVES_MAGIC) throw wrong();
  const base = 12 + new DataView(raw.buffer).getUint32(8, true);
  if (base > raw.length) throw wrong();
  const items = JSON.parse(decoder.decode(raw.subarray(12, base)));
  if (items.some(({ at, size }) => size !== null && base + at + size > raw.length)) throw wrong();
  const all = await Saves.open();
  if (!all.db) throw new Error("This browser is not keeping saves for this page.");
  for (const { key, at, size, ...rest } of items) {
    if (size === null && all.items.get(key)?.bytes) continue;
    if (size === null) all.set(key, rest.deleted ? rest : { ...rest, bytes: null });
    else all.set(key, { ...rest, bytes: raw.slice(base + at, base + at + size) });
  }
  const kept = await all.flush();
  all.close();
  if (!kept) throw new Error("There is not enough free space for the saved games.");
}

async function savesState() {
  const all = await Saves.open();
  all.close();
  const saved = [...all.items].filter(([key, item]) => key.startsWith("c:\\save\\") && item.bytes).length;
  return { saves: saved, keepsSaves: !all.unavailable };
}

class StorageError extends Error {
  constructor(code) { super(`storage error ${code}`); this.code = code; }
}

/** Carries out the byte operations that the Rust VFS asks for. */
async function executeVfs(request) {
  const { kind, path, target, display, attrs, offset, len, data } = request;
  const current = () => saves.items.get(path);
  const whole = async () => {
    const item = current();
    if (item) {
      if (item.deleted || !item.bytes) throw new StorageError(2);
      return item.bytes;
    }
    const bytes = await pack.readAll(path);
    if (!bytes) throw new StorageError(2);
    return bytes;
  };
  const put = (key, bytes) => saves.set(key, { display, attrs, bytes });
  switch (kind) {
    case 1: { // read
      const item = current();
      let bytes;
      if (item) bytes = (await whole()).slice(offset, offset + len);
      else {
        const file = pack.find(path);
        if (!file) throw new StorageError(2);
        bytes = await pack.read(file, offset, len);
      }
      return { transferred: bytes.length, data: bytes };
    }
    case 2: { // write
      const source = await whole();
      const end = offset + data.length;
      let bytes = source;
      // Reuse our own copy when the write stays inside it.
      if (end > source.length || !current()) {
        bytes = new Uint8Array(Math.max(source.length, end));
        bytes.set(source);
      }
      bytes.set(data, offset);
      put(path, bytes);
      return { transferred: data.length };
    }
    case 3: put(path, new Uint8Array(0)); break; // create or truncate
    case 4: { // set length
      const bytes = new Uint8Array(offset);
      bytes.set((await whole()).subarray(0, offset));
      put(path, bytes);
      break;
    }
    case 5: { // move
      put(target, (await whole()).slice());
      if (target !== path) saves.set(path, { deleted: true });
      break;
    }
    case 6: await whole(); saves.set(path, { deleted: true }); break; // delete file
    case 7: put(path, null); break; // create directory
    case 8: saves.set(path, { deleted: true }); break; // remove directory
    case 9: { // attributes only
      const item = current();
      put(path, item ? item.bytes : attrs & 0x10 ? null : await whole());
      break;
    }
    default: throw new StorageError(50);
  }
  return { transferred: 0 };
}

// ------------------------------------------------------------------ emulator

let e; // wasm exports
let handle = 0;
let pack;
let saves;
let context;
let canvas;
let running = false;
let paused = false;
let picture = null;
let drawnFrames = -1;
let nextFrame = 0;
let stats = { frames: 0, since: 0, insns: 0, busy: 0 };

const bytesAt = (ptr, len) => new Uint8Array(e.memory.buffer, ptr >>> 0, len >>> 0);
const text = (name) => decoder.decode(bytesAt(e[`wemu_${name}_ptr`](handle), e[`wemu_${name}_len`](handle)));
const check = (code, what) => {
  if (code < 0) throw new Error(`${what}: ${text("last_error")}`);
  return code;
};
function withBytes(bytes, use) {
  const ptr = e.wemu_alloc(bytes.length);
  if (!ptr && bytes.length) throw new Error("Not enough memory on this device.");
  bytesAt(ptr, bytes.length).set(bytes);
  try { return use(ptr, bytes.length); } finally { e.wemu_free(ptr, bytes.length); }
}
const withText = (value, use) => withBytes(encoder.encode(value), use);

// Compiled while the home screen is up, so a host that blocks it shows at once.
let emulator;
let faster = Promise.resolve(null);
async function compileEmulator(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`The emulator could not be loaded (${response.status}).`);
  const bytes = await response.arrayBuffer();
  faster = fastEmulator(bytes).catch((error) => { console.warn("fast emulator", error); return null; });
  return WebAssembly.compile(bytes);
}

/**
 * The same emulator with this game's busiest code translated beforehand: identical results, many times
 * faster. It holds game code, so it is never part of the player's own files. A private copy of the site
 * has it encrypted, a local server has it as it is, and without it the plain emulator does the work.
 * `made` names the plain emulator it belongs to, `id` the fast one itself.
 */
let slowReason = ""; // why the plain emulator is in use although the site has a faster one
async function fastEmulator(plain) {
  const made = [...new Uint8Array(await crypto.subtle.digest("SHA-256", plain))].map((n) => n.toString(16).padStart(2, "0")).join("").slice(0, 16);
  const root = await navigator.storage?.getDirectory?.().catch(() => null);
  const kept = await keptFast(root, made);
  if (!kept) return newFast(root, made, "");
  // Start with the one on this device; a newer one is used from the next start on.
  newFast(root, made, kept.id).catch(() => {});
  return kept.module;
}
async function keptFast(root, made) {
  try {
    for await (const name of root.keys()) {
      const [, of, id] = /^fast-([0-9a-f]+)-([0-9a-f]+)\.wasm$/.exec(name) || [];
      if (of !== made) continue;
      const bytes = await (await (await root.getFileHandle(name)).getFile()).arrayBuffer();
      const module = await WebAssembly.compile(bytes).catch(() => null); // null: cut off while it was being written
      if (module) return { id, module };
    }
  } catch { /* no storage */ }
  return null;
}
let removals = 0; // how often the player has removed the game from this device
async function newFast(root, made, have) {
  let answer;
  try { answer = await fetchSoon("pack.json"); } catch (error) { slowReason = "offline"; throw error; }
  if (answer.status === 401) { slowReason = "login"; return null; }
  const { fast } = answer.ok && answer.type.includes("json") ? JSON.parse(decoder.decode(answer.bytes)) : {};
  if (!fast) {
    const local = await fetchSoon("fast.wasm");
    return local.ok && local.type === "application/wasm" ? WebAssembly.compile(local.bytes) : null;
  }
  if (fast.made !== made || fast.id === have) return null;
  slowReason = "loading";
  const removed = removals;
  const secret = await fetchSoon("pack-key");
  const packed = await fetchSoon(fast.file);
  if (secret.status === 401 || packed.status === 401) { slowReason = "login"; return null; }
  if (!secret.ok || !packed.ok) throw new Error(`the server answered ${secret.status} and ${packed.status}`);
  const plainBytes = await decrypt(await readKey(secret.bytes), fast.iv, packed.bytes, `fast/${made}/${fast.id}`);
  const bytes = await new Response(new Blob([plainBytes]).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer();
  const module = await WebAssembly.compile(bytes);
  slowReason = "";
  try {
    const name = `fast-${made}-${fast.id}.wasm`;
    const file = await (await root.getFileHandle(name, { create: true })).createSyncAccessHandle();
    let whole = false;
    try { file.truncate(0); whole = file.write(new Uint8Array(bytes)) === bytes.byteLength; file.flush(); } finally { file.close(); }
    if (!whole) await root.removeEntry(name); // the device is full, so keep the old one
    else await forgetFast(root, removed === removals ? name : ""); // removed by the player meanwhile: keep none
  } catch { /* fetched again next time */ }
  return module;
}
async function forgetFast(root, except) {
  const names = [];
  for await (const name of root.keys()) if (name.startsWith("fast-") && name !== except) names.push(name);
  for (const name of names) await root.removeEntry(name).catch(() => {});
}
/** Fetch that gives up once nothing has arrived for a few seconds, so that a dead network cannot hold up the game. */
async function fetchSoon(url, quiet = 5000) {
  const stop = new AbortController();
  let timer;
  const heard = () => { clearTimeout(timer); timer = setTimeout(() => stop.abort(), quiet); };
  heard();
  try {
    const response = await fetch(url, { cache: "no-store", signal: stop.signal });
    const chunks = [];
    for (const reader = response.body.getReader(); ;) {
      heard();
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
    }
    return { ok: response.ok, status: response.status, type: response.headers.get("content-type") || "", bytes: await new Blob(chunks).arrayBuffer() };
  } finally { clearTimeout(timer); }
}

async function boot(blob, screen) {
  canvas = screen;
  context = canvas.getContext("2d", { alpha: false });
  post("progress", { text: "Opening the game file" });
  pack = await Pack.open(blob);
  saves = await Saves.open();

  post("progress", { text: "Starting the emulator" });
  let panic = "";
  // A fast one that arrives later is kept for the next start.
  const fast = await Promise.race([faster, sleep(15000).then(() => null)]);
  const instance = await WebAssembly.instantiate(fast || await emulator, {
    env: {
      wemu_console_log: (ptr, len) => {
        panic = decoder.decode(bytesAt(ptr, len).slice());
        console.log(panic);
      },
      wemu_now_ms: () => performance.now(),
      wemu_canvas_text: () => 0,
    },
  });
  e = instance.exports;
  self.lastPanic = () => panic;
  handle = e.wemu_new(640, 480);
  if (!handle) throw new Error("The emulator could not start.");
  check(e.wemu_set_frontend_timing(handle, 60, 16667), "timing");
  check(e.wemu_enable_async_vfs_writes(handle), "files");
  e.wemu_media_set_host(handle, 1, 1);
  e.wemu_set_ansi_code_page(handle, 1252);
  e.wemu_set_wall_clock(handle, Date.now(), -new Date().getTimezoneOffset());

  const metadata = (path, attrs) => withText(path, (ptr, len) =>
    check(e.wemu_add_vfs_metadata(handle, ptr, len, attrs), path));
  const register = (path, size) => withText(path, (ptr, len) =>
    check(e.wemu_add_async_file(handle, ptr, len, size >>> 0, Math.floor(size / 2 ** 32), 0), path));

  metadata("C:\\", 0x10);
  for (const dir of pack.index.dirs) if (!saves.items.get(dir.toLowerCase())?.deleted) metadata(dir, 0x10);
  const names = pack.index.files.filter((file) => /^[a-z]:\\/i.test(file.p));
  let done = 0;
  for (const file of names) {
    if (++done % 20 === 0) post("progress", { text: "Loading game files", value: done / names.length });
    if (saves.items.has(file.p.toLowerCase())) continue;
    register(file.p, file.s);
    if (/\.(dll|ocx)$/i.test(file.p)) {
      // The loader needs DLL bytes at once, so hand them over now.
      const bytes = await pack.read(file, 0, file.s);
      withText(file.p, (pathPtr, pathLen) => {
        const ptr = e.wemu_alloc(bytes.length);
        if (!ptr) throw new Error("Not enough memory on this device.");
        bytesAt(ptr, bytes.length).set(bytes);
        check(e.wemu_add_file_owned(handle, pathPtr, pathLen, ptr, bytes.length), file.p);
      });
    }
    metadata(file.p, 0x80);
  }
  for (const [key, item] of saves.items) {
    if (item.deleted) continue;
    const path = item.display && /^[a-z]:\\/i.test(item.display) ? item.display : key;
    if (item.bytes) register(path, item.bytes.length);
    metadata(path, item.attrs || (item.bytes ? 0x80 : 0x10));
  }
  for (const [key, name, value] of pack.index.registry) {
    withText(key, (kp, kl) => withText(name, (np, nl) => withText(`${value}\0`, (vp, vl) =>
      check(e.wemu_registry_set(handle, kp, kl, np, nl, 1, vp, vl), name))));
  }
  const exe = await pack.readAll(pack.index.exe);
  if (!exe) throw new Error("The game program is missing from the game file.");
  withText(pack.index.exe, (pathPtr, pathLen) => withBytes(exe, (ptr, len) =>
    check(e.wemu_load_exe(handle, pathPtr, pathLen, ptr, len), "game program")));

  startSteward();
  running = true;
  stats = { frames: 0, since: performance.now(), insns: 0, busy: 0 };
  post("started");
  if (!fast && slowReason) {
    post("notice", { text: slowReason === "login" ? "Playing at the slower speed. Sign in on the start page to get the faster version."
      : slowReason === "loading" ? "Playing at the slower speed. The faster version is still arriving and will be used the next time you start."
        : "Playing at the slower speed. Start the game once with internet to get the faster version." });
  }
  loop();
}

// The game asks Windows for a message here between two updates. Only then may the Steward read and give orders.
const BETWEEN_UPDATES = 0x487820;
let steward = null;
let stewardSettings = null;
let stewardChoices = null;
let stewardTold = 0;
let lastOrder = -Infinity; // the last right click

function startSteward() {
  let view;
  const memory = () => (view?.buffer === e.memory.buffer ? view : view = new DataView(e.memory.buffer));
  const alloc = (size) => {
    const at = e.wemu_alloc(size);
    if (!at) throw new Error("Not enough memory on this device.");
    return at;
  };
  const room = alloc(64);
  steward = createSteward({
    u8: (at) => memory().getUint8(at),
    u16: (at) => memory().getUint16(at, true),
    i16: (at) => memory().getInt16(at, true),
    u32: (at) => memory().getUint32(at, true),
    i32: (at) => memory().getInt32(at, true),
    w32: (at, value) => memory().setUint32(at, value, true),
    alloc,
    sinceOrder: () => performance.now() - lastOrder,
    call(address, object, ...args) {
      args.forEach((value, i) => memory().setUint32(room + 4 + 4 * i, value, true));
      check(e.wemu_call_guest(handle, address, object >>> 0, room + 4, args.length, room), "order");
      return memory().getUint32(room, true);
    },
  });
  steward.recall(stewardChoices);
  if (stewardSettings) steward.configure(stewardSettings);
}

function askSteward() {
  if (!steward || (e.wemu_eip(handle) >>> 0) !== BETWEEN_UPDATES) return;
  try {
    if (!steward.tick()) return;
  } catch (error) {
    // Put the processor back between the two updates. What a half-given order changed stays changed.
    e.wemu_abandon_call(handle);
    console.error("steward", error);
    steward = null;
    post("steward", { areas: {}, log: [], idle: "Stopped after a fault. Save under a new name, then start the game again to bring the Steward back." });
    post("notice", { text: "The Steward has stopped after a fault. Save under a new name, then start the game again." });
    return;
  }
  const now = performance.now();
  if (now - stewardTold < 900) return;
  stewardTold = now;
  post("steward", steward.report());
}

function pendingRequest() {
  const field = (name) => text(`pending_vfs_request_${name}`);
  const number = (name) => e[`wemu_pending_vfs_request_${name}`](handle) >>> 0;
  const id = number("id");
  if (!id) throw new Error("The game asked for a file but gave no request.");
  const request = {
    id, kind: number("kind"), path: field("path"), target: field("target"), display: field("display"),
    attrs: number("attrs"), offset: number("offset_lo") + number("offset_hi") * 2 ** 32, len: number("len"),
    data: bytesAt(number("data_ptr"), number("data_len")).slice(),
  };
  check(e.wemu_start_vfs_request(handle, id), "file request");
  return request;
}

async function serviceFiles() {
  const request = pendingRequest();
  let status = 0;
  let reply = { transferred: 0 };
  try {
    reply = await executeVfs(request);
  } catch (error) {
    status = error.code || 31;
    if (!(error instanceof StorageError)) console.error("file request failed", request.kind, request.path, error);
  }
  withBytes(reply.data || new Uint8Array(0), (ptr, len) =>
    check(e.wemu_complete_vfs_request(handle, request.id, status, reply.transferred, ptr, len), "file reply"));
}

function draw(now) {
  const size = check(e.wemu_frame_rgba(handle), "screen");
  if (!size) return;
  const width = size >>> 16;
  const height = size & 0xffff;
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
    post("size", { width, height });
  }
  const at = e.wemu_surface_rgba_ptr(handle) >>> 0;
  if (picture?.data.buffer !== e.memory.buffer || picture.data.byteOffset !== at || picture.width !== width || picture.height !== height) {
    picture = new ImageData(new Uint8ClampedArray(e.memory.buffer, at, width * height * 4), width, height);
  }
  context.putImageData(picture, 0, 0);
  stats.frames++;
  if (now - stats.since >= 1000) {
    const insns = (e.wemu_insns_lo(handle) >>> 0) + e.wemu_insns_hi(handle) * 2 ** 32;
    post("stats", {
      fps: stats.frames * 1000 / (now - stats.since),
      mips: (insns - stats.insns) / (now - stats.since) / 1000,
      busy: stats.busy / stats.frames,
      memory: e.memory.buffer.byteLength,
    });
    stats = { frames: 0, since: now, insns, busy: 0 };
  }
}

function forwardMedia() {
  const length = e.wemu_media_take(handle);
  if (!length) return;
  const lines = decoder.decode(bytesAt(e.wemu_blob_ptr(handle), length)).trim().split("\n");
  post("media", { lines: lines.map((line) => line.split("\t")) });
}

const channel = new MessageChannel();
let resume = null;
channel.port1.onmessage = () => { const next = resume; resume = null; next?.(); };
const yieldNow = () => new Promise((resolve) => { resume = resolve; channel.port2.postMessage(0); });
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
// Timers oversleep by up to 16 ms, so wait for the display itself. The timer is
// a fallback for a page that is covered and gets no display ticks.
const displayTick = () => new Promise((resolve) => {
  if (!self.requestAnimationFrame) { setTimeout(resolve, 4); return; }
  const timer = setTimeout(resolve, 100);
  self.requestAnimationFrame(() => { clearTimeout(timer); resolve(); });
});
let wake = null;
let busySince = 0;

async function loop() {
  try {
    while (running) {
      if (paused) {
        await new Promise((resolve) => { wake = resolve; });
        continue;
      }
      const result = check(e.wemu_run_for(handle, 0, 0, SLICE_MS), "game");
      forwardMedia();
      askSteward();
      const frames = e.wemu_primary_frames(handle);
      const fresh = frames !== drawnFrames;
      if (fresh) {
        // The game polls without ever sleeping. Once it has a frame ready, rest
        // until that frame is due: same picture, far less heat and battery.
        stats.busy += performance.now() - busySince;
        do await displayTick(); while (performance.now() < nextFrame - FRAME_MS / 4);
        busySince = performance.now();
        nextFrame = Math.max(nextFrame, busySince - FRAME_MS) + FRAME_MS;
        drawnFrames = frames;
        draw(busySince);
      }
      if (result === RUN.ASYNC_IO) await serviceFiles();
      else if (result >= RUN.STOP_BASE) {
        running = false;
        post("exit", { saved: await saves.flush() });
      } else if (result === RUN.WAITING) {
        await sleep(Math.max(1, Math.min(e.wemu_next_wake_ms(handle) >>> 0, 10)));
      } else await yieldNow();
    }
  } catch (error) {
    running = false;
    const saved = await saves.flush();
    const detail = error instanceof WebAssembly.RuntimeError ? self.lastPanic() || error.message : error.message;
    console.error(error);
    post("crash", { text: detail, saved });
  }
}

// ---------------------------------------------------------- keeping the pack

async function storedPack() {
  try {
    const root = await navigator.storage.getDirectory();
    return await (await root.getFileHandle(STORED_PACK)).getFile();
  } catch { return null; }
}

async function finishPack(root, part) {
  const target = await root.getFileHandle(part);
  if (!target.move) throw new Error("this browser cannot keep the file");
  // Safari needs the folder as well as the name.
  try { await target.move(root, STORED_PACK); }
  catch { // Perhaps it will not replace a file. The new one is complete, so drop the old.
    await root.removeEntry(STORED_PACK).catch(() => {});
    await target.move(root, STORED_PACK);
  }
  return (await root.getFileHandle(STORED_PACK)).getFile();
}

async function storePack(blob) {
  const root = await navigator.storage.getDirectory();
  const part = `${STORED_PACK}.part`;
  try {
    const file = await (await root.getFileHandle(part, { create: true })).createSyncAccessHandle();
    try {
      file.truncate(0);
      const step = 4 * 1024 * 1024;
      for (let at = 0; at < blob.size; at += step) {
        const bytes = new Uint8Array(await blob.slice(at, at + step).arrayBuffer());
        if (file.write(bytes, { at }) !== bytes.length) throw new Error("not enough free space");
        post("progress", { text: "Copying the game to this device", value: Math.min(1, (at + step) / blob.size) });
      }
      file.flush();
    } finally { file.close(); }
    return await finishPack(root, part);
  } catch (error) {
    await root.removeEntry(part).catch(() => {});
    throw error;
  }
}

// Only a private copy of this site has the game beside the page: either whole,
// or in encrypted parts whose key needs a signed-in visitor.
let offer = "";
let manifest = null;
async function findOffer() {
  try {
    const response = await fetch("pack.json", { cache: "no-store" });
    if (response.status === 401) return "login";
    if (response.ok && (response.headers.get("content-type") || "").includes("json")) {
      manifest = await response.json();
      return "parts";
    }
    const whole = await fetch(SERVER_PACK, { method: "HEAD" });
    return whole.ok && Number(whole.headers.get("content-length")) > 1e6 ? "whole" : "";
  } catch { return ""; }
}

async function downloadWhole() {
  const response = await fetch(SERVER_PACK);
  if (!response.ok) throw new Error(`the server answered ${response.status}`);
  const total = Number(response.headers.get("content-length"));
  const parts = [];
  let done = 0;
  for (const reader = response.body.getReader(); ;) {
    const { value, done: over } = await reader.read();
    if (over) break;
    parts.push(value);
    done += value.length;
    if (parts.length === 256) parts.splice(0, 256, new Blob(parts));
    post("progress", { text: "Downloading the game", value: done / total });
  }
  return new Blob(parts);
}

async function fetchPart(url, retries = 4) {
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await fetch(url, { cache: "no-store" });
      if (response.status === 401) { offer = "login"; throw Object.assign(new Error("please sign in again"), { final: true }); }
      if (!response.ok) throw new Error(`the server answered ${response.status}`);
      return await response.arrayBuffer();
    } catch (error) {
      if (error.final || attempt === retries) throw error;
      await sleep(1000 * 2 ** attempt);
    }
  }
}

async function packKey() {
  return readKey(await fetchPart("pack-key"));
}
function readKey(bytes) {
  const secret = decoder.decode(bytes).trim();
  if (!/^[0-9a-f]{64}$/.test(secret)) throw new Error("the server gave no key");
  const raw = Uint8Array.from(secret.match(/../g), (pair) => parseInt(pair, 16));
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["decrypt"]);
}
// GCM also proves that a part is whole and is the one we asked for.
const decrypt = async (key, iv, bytes, label) => new Uint8Array(await crypto.subtle.decrypt(
  { name: "AES-GCM", iv: Uint8Array.from(atob(iv), (c) => c.charCodeAt(0)), additionalData: encoder.encode(label) }, key, bytes));
const decryptPart = async (key, { iv, file }, label) => decrypt(key, iv, await fetchPart(file), label);

/** Downloads, checks and decrypts the parts. A stopped download continues later. */
async function downloadParts() {
  const { id, size, partSize, parts } = manifest;
  const key = await packKey();
  const get = (index) => decryptPart(key, parts[index], `${id}/${index}`);
  const tell = (done) => post("progress", {
    text: `Downloading the game: ${Math.round(done / 1e6)} of ${Math.round(size / 1e6)} MB`, value: done / size,
  });

  const name = `game-${id}.part`;
  let root = null;
  let file = null;
  try {
    root = await navigator.storage.getDirectory();
    file = await (await root.getFileHandle(name, { create: true })).createSyncAccessHandle();
  } catch { file = null; }
  if (!file) { // No private file storage here: hold it for this visit only.
    const held = [];
    for (let i = 0; i < parts.length; i++) { tell(i * partSize); held.push(new Blob([await get(i)])); }
    return { blob: new Blob(held), kept: false, reason: "this browser gives the page no file storage" };
  }
  try {
    const whole = file.getSize() >= size ? parts.length : Math.floor(file.getSize() / partSize);
    for (let i = whole; i < parts.length; i++) {
      tell(i * partSize);
      const bytes = await get(i);
      let written = 0;
      try { written = file.write(bytes, { at: i * partSize }); } catch { /* reported below */ }
      if (written !== bytes.length) {
        file.truncate(0);
        throw new Error("there is not enough free space on this device");
      }
      file.flush();
    }
    file.truncate(size);
    file.flush();
  } finally { file.close(); }
  const part = await (await root.getFileHandle(name)).getFile();
  try { return { blob: await finishPack(root, name), kept: true }; }
  catch (error) { return { blob: part, kept: false, reason: error.message }; }
}

async function removeStoredPack() {
  removals++;
  const root = await navigator.storage.getDirectory();
  const names = [];
  for await (const name of root.keys()) if (name === STORED_PACK || name.endsWith(".part") || name.startsWith("fast-")) names.push(name);
  for (const name of names) await root.removeEntry(name).catch(() => {});
}

/** Reports a chosen or downloaded pack, keeping it when the browser allows. */
async function keep(blob) {
  try { await Pack.open(blob); } catch (error) { post("stored", { blob: null, reason: error.message, offer }); return; }
  try { post("stored", { blob: await storePack(blob), kept: true, offer }); }
  catch (error) { post("stored", { blob, kept: false, reason: error.message, offer }); }
}

async function reportHome(blob) {
  offer = blob ? "" : await findOffer();
  post("found", { blob, offer, ...await savesState() });
  if (blob) faster.then((module) => { if (!module && slowReason === "login") post("faster"); });
}

// Freezing the game halfway through writing a save would leave a cut-off file,
// and a save tapped just now has not even begun. So let the game settle first.
let pauseTicket = 0;
let lastInput = -Infinity;
const settled = () => performance.now() > Math.max(saves.lastWrite + 300, lastInput + 700);
async function setPaused(value) {
  const ticket = ++pauseTicket;
  if (!value) {
    paused = false;
    wake?.();
    wake = null;
    saves?.flush();
    return;
  }
  const limit = performance.now() + 2000;
  while (running && saves && !settled() && performance.now() < limit) {
    await sleep(50);
    if (ticket !== pauseTicket) return;
  }
  paused = true;
  await saves?.flush();
}

// ------------------------------------------------------------------ messages

const input = {
  move: (m) => e.wemu_mouse_move(handle, m.x, m.y),
  down: (m) => (m.right ? e.wemu_mouse_right_down : e.wemu_mouse_down)(handle, m.x, m.y),
  up: (m) => (m.right ? e.wemu_mouse_right_up : e.wemu_mouse_up)(handle, m.x, m.y),
  keydown: (m) => e.wemu_key_down(handle, m.key),
  keyup: (m) => e.wemu_key_up(handle, m.key),
  char: (m) => e.wemu_char(handle, m.key),
  text: (m) => withText(m.text, (ptr, len) => e.wemu_text(handle, ptr, len)),
};

self.onmessage = async ({ data }) => {
  try {
    switch (data.type) {
      case "find": {
        emulator = compileEmulator(data.wasm);
        await emulator;
        const root = await navigator.storage?.getDirectory?.().catch(() => null);
        await root?.removeEntry(`${STORED_PACK}.part`).catch(() => {});
        await reportHome(await storedPack());
        break;
      }
      case "download":
        try {
          if (offer === "parts") {
            const result = await downloadParts();
            await Pack.open(result.blob);
            post("stored", { ...result, offer });
          } else await keep(await downloadWhole());
        } catch (error) {
          post("stored", { blob: null, reason: `The download stopped: ${error.message}. What has arrived is kept, so you can continue.`, offer });
        }
        break;
      case "store": await keep(data.blob); break;
      case "forget": await removeStoredPack(); await reportHome(null); break;
      case "exportSaves": post("backup", { blob: await exportSaves() }); break;
      case "importSaves":
        try { await importSaves(data.blob); post("restored", await savesState()); }
        catch (error) { post("restored", { reason: error.message }); }
        break;
      case "start": await boot(data.blob, data.canvas); break;
      case "steward":
        stewardSettings = data.settings;
        if (!stewardChoices && data.choices) steward?.recall(stewardChoices = data.choices);
        steward?.configure(stewardSettings);
        break;
      case "input":
        if (!running) break;
        if (data.event !== "move") lastInput = performance.now();
        if (data.right) lastOrder = performance.now();
        input[data.event](data);
        break;
      case "mediaEvent": if (running) e.wemu_media_event(handle, data.kind, data.seconds || 0); break;
      case "file": {
        // The game often passes paths relative to its own folder.
        const path = withText(data.path, (ptr, len) => {
          check(e.wemu_guest_path_key(handle, ptr, len), "path");
          return text("blob");
        }).toLowerCase();
        const bytes = await pack.readAll(pack.index.videos[path] || path).catch((error) => {
          console.error("media file", path, error);
          return null;
        });
        post("file", { id: data.id, bytes }, bytes ? [bytes.buffer] : []);
        break;
      }
      case "pause": await setPaused(data.value); break;
    }
  } catch (error) {
    console.error(error);
    running = false;
    post("crash", { text: error.message, saved: saves ? await saves.flush() : true });
  }
};
