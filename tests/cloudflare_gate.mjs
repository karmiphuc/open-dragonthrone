import { readFileSync } from "node:fs";
const vars = Object.fromEntries(readFileSync("work/cloudflare/.dev.vars","utf8").trim().split("\n").map(l=>l.split("=")));
const B="http://localhost:8138", m=JSON.parse(readFileSync("work/cloudflare/site/pack.json","utf8"));
const get=(p,h={},o={})=>fetch(B+p,{headers:h,redirect:"manual",...o});
const login=(pw)=>get("/login",{"content-type":"application/x-www-form-urlencoded"},{method:"POST",body:new URLSearchParams({password:pw})});
let bad=0; const t=(n,ok,x="")=>{ if(!ok) bad++; console.log(ok?"ok  ":"FAIL",n,x); };
const list=["/","/index","/index.html","/app.js","/engine.js","/wemu.wasm","/sw.js","/pack.json","/pack-key","/_worker.js","/"+m.parts[0].file,"//pack.json","/%70ack.json","/pack.json/","/icon-180.png/../pack.json","/icon-180.png/","/PACK.JSON","/nothing"];
for (const p of list){ const r=await get(p); const b=new Uint8Array(await r.arrayBuffer()); t("closed "+p, r.status===401||(p==="/icon-180.png/"&&b.length<20000), r.status+" "+b.length); }
const nav=await get("/",{accept:"text/html"}); t("login page", nav.status===401 && (await nav.text()).includes("password"));
for (const p of ["/icon-180.png","/manifest.webmanifest"]) t("open "+p,(await get(p)).status===200);
t("wrong password",(await login("wrong-password-123")).status===401); t("empty password",(await login("")).status===401);
t("json body",(await get("/login",{"content-type":"application/json"},{method:"POST",body:"{}"})).status===401);
const good=await login(vars.SITE_PASSWORD); const set=good.headers.get("set-cookie")||""; t("right password",good.status===303&&/Secure; HttpOnly; SameSite=Lax/.test(set)); const c=set.split(";")[0];
for (const bc of ["__Host-pass=","__Host-pass=9999999999999.","__Host-pass=9999999999999.abcd",c.replace(/=(\d)/,"=9"),"__Host-pass=1."+c.split(".")[1],"x"+c]) t("forged cookie",(await get("/pack-key",{cookie:bc})).status===401);
const h={cookie:"a=b; "+c};
t("key",(await (await get("/pack-key",h)).text())===vars.PACK_KEY);
for (const p of ["/","/engine.js","/wemu.wasm","/pack.json"]) {const r=await get(p,h); t("signed in "+p,r.status===200,r.headers.get("content-type")+" "+r.headers.get("cache-control"));}
const r=await get("/"+m.parts[0].file,h); t("part size",(await r.arrayBuffer()).byteLength===m.partSize+16);
const un=await get("/nothing",h); console.log("unknown path when signed in:",un.status,un.headers.get("content-type"));
t("DELETE refused",(await get("/",h,{method:"DELETE"})).status===405);
console.log(bad?bad+" FAILED":"all passed");
