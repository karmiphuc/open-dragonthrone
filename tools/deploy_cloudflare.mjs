// Upload work/cloudflare/site to your own Cloudflare Pages account.
//
// Usage: node tools/deploy_cloudflare.mjs [--new-password] [--name NAME]
// --name starts a new project at NAME.pages.dev. The old one stays until you delete it.
// Cloudflare's Wrangler handles the sign-in and asks for the password itself;
// this script never sees either. Afterwards it checks that the site is closed
// to visitors who have not signed in.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const HOME = join(ROOT, "work/cloudflare");
const SITE = join(HOME, "site");
const WRANGLER = join(ROOT, "work/wrangler/node_modules/wrangler/bin/wrangler.js");
const env = { ...process.env, WRANGLER_SEND_METRICS: "false" };

function wrangler(args, options = {}) {
  return spawnSync(process.execPath, [WRANGLER, ...args], { cwd: HOME, env, stdio: "inherit", encoding: "utf8", ...options });
}
function must(result, what) {
  if (result.status !== 0) {
    if (result.stderr) console.error(result.stderr);
    console.error(`\nStopped: ${what} did not work.`);
    process.exit(1);
  }
  return result;
}

for (const file of [WRANGLER, join(SITE, "_worker.js"), join(SITE, "pack.json")]) {
  if (!existsSync(file)) { console.error(`Missing ${file}. Build the Cloudflare copy first.`); process.exit(1); }
}

if (/not authenticated/i.test(wrangler(["whoami"], { stdio: "pipe" }).stdout)) must(wrangler(["login"]), "signing in to Cloudflare");

const nameFile = join(HOME, "project.txt");
const asked = process.argv.includes("--name") ? process.argv[process.argv.indexOf("--name") + 1] || "" : null;
if (asked !== null && !/^[a-z0-9][a-z0-9-]{0,56}[a-z0-9]$/.test(asked)) {
  console.error("A name has 2 to 58 small letters, digits or dashes, and no dash at either end.");
  process.exit(1);
}
const current = existsSync(nameFile) ? readFileSync(nameFile, "utf8").trim() : null;
if (!current || (asked && asked !== current)) {
  const name = asked || `player-${randomBytes(4).toString("hex")}`;
  must(wrangler(["pages", "project", "create", name, "--production-branch", "main"]), "creating the project");
  writeFileSync(nameFile, name);
}
const project = readFileSync(nameFile, "utf8").trim();
const target = ["--project-name", project];

// Secrets go first, so there is never a deployment that lacks them.
must(wrangler(["pages", "secret", "put", "PACK_KEY", ...target],
  { stdio: ["pipe", "inherit", "inherit"], input: readFileSync(join(HOME, "pack-key.txt"), "utf8").trim() }), "storing the game key");
const secrets = must(wrangler(["pages", "secret", "list", ...target], { stdio: "pipe" }), "listing the secrets").stdout;
if (process.argv.includes("--new-password") || !secrets.includes("SITE_PASSWORD")) {
  console.log("\nChoose the password for your site: at least 12 characters, not used anywhere else.");
  must(wrangler(["pages", "secret", "put", "SITE_PASSWORD", ...target]), "storing the password");
}

const deploy = must(wrangler(["pages", "deploy", SITE, ...target, "--branch", "main", "--commit-dirty=true", "--commit-message", "player"],
  { stdio: ["inherit", "pipe", "inherit"] }), "the upload").stdout;
console.log(deploy);
const own = deploy.match(/https:\/\/[0-9a-f]+\.([a-z0-9-]+\.pages\.dev)/);
if (!own) { console.error("Could not read the address from Wrangler, so the site was NOT checked."); process.exit(1); }

console.log("Checking that nobody gets in without the password...");
const paths = ["", "index.html", "app.js", "engine.js", "wemu.wasm", "sw.js", "pack.json", "pack-key", "_worker.js",
  ...readdirSync(join(SITE, "pack")).map((name) => `pack/${name}`)];
let open = 0;
let unset = false;
for (const base of [own[0], `https://${own[1]}`]) {
  for (const path of paths) {
    let status = 0;
    for (let attempt = 0; attempt < 10 && (status === 0 || status === 522 || status === 404); attempt++) {
      if (attempt) await new Promise((resolve) => { setTimeout(resolve, 3000); });
      try {
        const response = await fetch(`${base}/${path}`, { method: "HEAD", redirect: "manual", cache: "no-store" });
        status = response.status;
      } catch { status = 0; }
    }
    if (status === 503) unset = true;
    if (status !== 401 && status !== 503) { open++; console.error(`  ${status} ${base}/${path}`); }
  }
}
if (open) {
  console.error(`\nWARNING: ${open} addresses did not answer "sign in first". Delete the project in the Cloudflare dashboard until this is understood.`);
  process.exit(1);
}
if (unset) {
  console.error("\nThe site is closed to everyone: the password is shorter than 12 characters. Run this again with --new-password.");
  process.exit(1);
}
console.log(`\nReady. Open this on any device and sign in: https://${own[1]}/`);
