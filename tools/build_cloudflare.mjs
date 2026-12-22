// Build the private Cloudflare copy in work/cloudflare/site.
//
// Usage: node tools/build_cloudflare.mjs      (after build_site.py and make_pack.py)
// The game file goes in as AES-256-GCM parts. Their key stays in
// work/cloudflare/pack-key.txt and becomes a server secret; it is never in the site.
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { closeSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const PACK = join(ROOT, "work/pack/dragonthrone.dtpack");
const PLAYER = join(ROOT, "work/site");
const HOME = join(ROOT, "work/cloudflare");
const SITE = join(HOME, "site");
const PART = 8 * 1024 * 1024;

mkdirSync(join(SITE, "pack"), { recursive: true });
const keyFile = join(HOME, "pack-key.txt");
if (!existsSync(keyFile)) writeFileSync(keyFile, randomBytes(32).toString("hex"));
const key = Buffer.from(readFileSync(keyFile, "utf8").trim(), "hex");
if (key.length !== 32) throw new Error(`${keyFile} does not hold a 32-byte key`);

for (const name of readdirSync(SITE)) if (name !== "pack" && name !== "pack.json") rmSync(join(SITE, name));
for (const name of readdirSync(PLAYER)) {
  if (name.startsWith("zz-")) throw new Error(`${name} is a test file. Run build_site.py again.`);
  if (name.endsWith(".wasm")) {
    const bytes = readFileSync(join(PLAYER, name));
    if (name !== "wemu.wasm" || bytes.length > 3e6 || bytes.includes("wemu_check_native")) throw new Error(`${name} holds translated game code. Run build_wemu.sh and build_site.py again.`);
  }
  copyFileSync(join(PLAYER, name), join(SITE, name));
}
copyFileSync(join(ROOT, "cloudflare/_worker.js"), join(SITE, "_worker.js"));

const { size } = statSync(PACK);
const input = openSync(PACK);
const read = (at) => {
  const bytes = Buffer.alloc(Math.min(PART, size - at));
  for (let done = 0; done < bytes.length;) done += readSync(input, bytes, done, bytes.length - done, at + done);
  return bytes;
};
const digest = createHash("sha256").update(key);
for (let at = 0; at < size; at += PART) digest.update(read(at));
const id = digest.digest("hex").slice(0, 16);

const manifestFile = join(SITE, "pack.json");
const old = existsSync(manifestFile) ? JSON.parse(readFileSync(manifestFile, "utf8")) : null;
if (old?.id === id && old.parts.every((part) => existsSync(join(SITE, part.file)))) {
  console.log("Game parts are unchanged.");
} else {
  rmSync(join(SITE, "pack"), { recursive: true });
  mkdirSync(join(SITE, "pack"));
  const parts = [];
  for (let at = 0, index = 0; at < size; at += PART, index++) {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv).setAAD(Buffer.from(`${id}/${index}`));
    const file = `pack/${id}-${String(index).padStart(3, "0")}.bin`;
    // WebCrypto expects the 16-byte tag at the end.
    writeFileSync(join(SITE, file), Buffer.concat([cipher.update(read(at)), cipher.final(), cipher.getAuthTag()]));
    parts.push({ file, iv: iv.toString("base64") });
  }
  writeFileSync(manifestFile, JSON.stringify({ id, size, partSize: PART, parts }));
  console.log(`${parts.length} encrypted game parts written.`);
}
closeSync(input);

// The faster emulator holds translated game code, so it travels like the game: encrypted, behind the password.
const FAST = join(ROOT, "work/native/fast.wasm");
const manifest = JSON.parse(readFileSync(manifestFile, "utf8"));
for (const name of readdirSync(join(SITE, "pack"))) if (name.startsWith("fast-")) rmSync(join(SITE, "pack", name));
delete manifest.fast;
if (existsSync(FAST)) {
  const source = (which) => readFileSync(join(ROOT, `work/native/${which}.src`), "utf8").trim();
  if (source("fast") !== source("plain")) throw new Error("The two emulators come from different sources. Run build_wemu.sh and build_wemu.sh fast.");
  const id = createHash("sha256").update(readFileSync(FAST)).digest("hex").slice(0, 16);
  const made = createHash("sha256").update(readFileSync(join(SITE, "wemu.wasm"))).digest("hex").slice(0, 16);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv).setAAD(Buffer.from(`fast/${made}/${id}`));
  const file = `pack/fast-${id}.bin`;
  writeFileSync(join(SITE, file), Buffer.concat([cipher.update(gzipSync(readFileSync(FAST), { level: 9 })), cipher.final(), cipher.getAuthTag()]));
  manifest.fast = { made, id, file, iv: iv.toString("base64") };
}
writeFileSync(manifestFile, JSON.stringify(manifest));

let total = 0;
let count = 0;
for (const name of readdirSync(SITE, { recursive: true })) {
  const info = statSync(join(SITE, name));
  if (!info.isFile()) continue;
  if (readFileSync(join(SITE, name)).includes(key.toString("hex"))) throw new Error(`${name} contains the key`);
  total += info.size;
  count++;
}
console.log(`${count} files, ${(total / 1e6).toFixed(1)} MB in ${SITE}`);
