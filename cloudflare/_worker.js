// Password gate for the private copy on Cloudflare Pages. Every request comes
// through here. Without both secrets set, nothing is served at all.
const COOKIE = "__Host-pass";
const DAYS = 400; // The longest that browsers keep a cookie.
const MIN_PASSWORD = 12;
// The player's own art, needed by "Add to Home Screen" before signing in.
const OPEN = new Set(["/icon-180.png", "/icon-512.png", "/manifest.webmanifest"]);

const encoder = new TextEncoder();
const hex = (buffer) => [...new Uint8Array(buffer)].map((byte) => byte.toString(16).padStart(2, "0")).join("");

async function sign(env, text) {
  const secret = encoder.encode(`${env.PACK_KEY}\n${env.SITE_PASSWORD}`);
  const key = await crypto.subtle.importKey("raw", secret, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", key, encoder.encode(text)));
}
// Comparing signatures, not the values, leaks nothing useful through timing.
const same = async (env, a, b) => await sign(env, `compare ${a}`) === await sign(env, `compare ${b}`);

async function signedIn(request, env) {
  const cookie = (request.headers.get("cookie") || "").split(/;\s*/).find((part) => part.startsWith(`${COOKIE}=`));
  const [expires, signature] = (cookie || "").slice(COOKIE.length + 1).split(".");
  if (!/^\d+$/.test(expires) || !signature || Number(expires) < Date.now()) return false;
  return same(env, signature, await sign(env, `pass ${expires}`));
}

function reply(body, status, headers = {}) {
  return new Response(body, { status, headers: {
    "cache-control": "no-store", "x-robots-tag": "noindex, nofollow", "referrer-policy": "no-referrer", ...headers,
  } });
}

const loginPage = (message, status) => reply(`<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>Red Cliffs Player</title>
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-title" content="Red Cliffs">
<link rel="manifest" href="/manifest.webmanifest"><link rel="apple-touch-icon" href="/icon-180.png">
<style>
body{margin:0;min-height:100vh;display:grid;place-items:center;background:#b3261a;color:#fbeed7;font:18px/1.5 system-ui,sans-serif}
form{width:min(320px,calc(100vw - 48px));display:grid;gap:12px}
input,button{font:inherit;padding:12px 14px;border:0;border-radius:4px}
input{background:#fbeed7;color:#2a0605}button{background:#2a0605;color:#fbeed7;font-weight:600}
</style></head><body><form method="post" action="/login">
<label for="password">Password</label>
<input id="password" name="password" type="password" autocomplete="current-password" required autofocus>
<button>Sign in</button><p role="alert">${message}</p></form></body></html>`, status, {
  "content-type": "text/html; charset=utf-8",
  "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; manifest-src 'self'; form-action 'self'; frame-ancestors 'none'",
});

async function login(request, env) {
  if (Number(request.headers.get("content-length") || 0) > 4096) return reply("Too large", 413);
  let password;
  try { password = (await request.formData()).get("password"); } catch { password = null; }
  if (typeof password !== "string" || !await same(env, password, env.SITE_PASSWORD)) {
    await new Promise((resolve) => { setTimeout(resolve, 1000); });
    return loginPage("That password is not right.", 401);
  }
  const expires = String(Date.now() + DAYS * 86400e3);
  return reply(null, 303, {
    location: "/",
    "set-cookie": `${COOKIE}=${expires}.${await sign(env, `pass ${expires}`)}; Path=/; Max-Age=${DAYS * 86400}; Secure; HttpOnly; SameSite=Lax`,
  });
}

export default {
  async fetch(request, env) {
    if ((env.SITE_PASSWORD || "").length < MIN_PASSWORD || !/^[0-9a-f]{64}$/.test(env.PACK_KEY || "")) {
      return reply("This site is not set up yet.", 503);
    }
    const { pathname } = new URL(request.url);
    if (request.method === "POST" && pathname === "/login") return login(request, env);
    if (request.method !== "GET" && request.method !== "HEAD") return reply("Not allowed", 405);

    if (!OPEN.has(pathname)) {
      if (!await signedIn(request, env)) {
        const page = pathname === "/login" || request.headers.get("sec-fetch-mode") === "navigate"
          || (request.headers.get("accept") || "").includes("text/html");
        return page ? loginPage("", 401) : reply("Sign in first", 401);
      }
      if (pathname === "/login") return reply(null, 303, { location: "/" });
      if (pathname === "/pack-key") return reply(env.PACK_KEY, 200, { "content-type": "text/plain" });
    }
    const asset = await env.ASSETS.fetch(request);
    const response = new Response(asset.body, asset);
    response.headers.set("cache-control", pathname.startsWith("/pack") ? "private, no-store" : "private, no-cache");
    response.headers.set("x-robots-tag", "noindex, nofollow");
    return response;
  },
};
