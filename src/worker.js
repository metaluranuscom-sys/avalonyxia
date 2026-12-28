// AvalonyxiA Worker
//
// Routes (see wrangler.jsonc: run_worker_first for /, /admin*, /api/*):
//   GET  /                        static index.html + injected script that
//                                 swaps in live data from /api/public/reviews
//   GET  /api/public/reviews      published reviews, public shape (read-only)
//   GET  /api/jackets/<name>      uploaded jacket image (public, for the site)
//   GET  /admin, /admin/          admin UI (Google login page when signed out)
//   POST /api/admin/login         Google ID token -> session cookie
//   POST /api/admin/logout        clear session cookie
//   /api/admin/*                  admin CRUD + jacket upload (session auth)
//   POST /api/agent/drafts        draft-only create (Bearer AGENT_SECRET;
//                                 401 when unset/wrong, status forced draft)
//   everything else               static assets (env.ASSETS)
//
// Auth: Google Identity Services ID token, verified RS256 against
// Google's JWKS (aud = GOOGLE_CLIENT_ID, email_verified, and email must
// equal ADMIN_EMAIL), exchanged for an HMAC-signed session cookie
// (SESSION_SECRET). No client secret, no Cloudflare Access / Zero Trust.
// If any of GOOGLE_CLIENT_ID / ADMIN_EMAIL / SESSION_SECRET is unset,
// admin stays closed (setup message on /admin, 401 on the API).
//
// Data: D1 (binding DB). Tables are created on first API use; if the
// reviews table is empty it is seeded from the /data/seed.json asset
// (built by tools/build.py from assets/seed/chunk-*.json).

const MAX_JACKET_BYTES = 2 * 1024 * 1024;
const IMAGE_TYPES = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/avif": "avif",
};

/* ------------------------------------------------------------------ */
/* small helpers                                                       */
/* ------------------------------------------------------------------ */

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...extraHeaders,
    },
  });
}

function fail(status, message) {
  return json({ error: message }, status);
}

function autoInitial(artist) {
  const a = String(artist || "").trim().toUpperCase();
  if (/^THE\s/.test(a)) return "T (THE)";
  const m = a.match(/[A-Z0-9]/);
  return m ? m[0] : "#";
}

/* ------------------------------------------------------------------ */
/* D1 setup + self-seed                                                */
/* ------------------------------------------------------------------ */

let dbReady = null;

function ensureDb(env, request) {
  if (!env.DB) return Promise.reject(new Error("D1 binding DB is not configured"));
  if (!dbReady) {
    dbReady = initDb(env, request).catch((err) => {
      dbReady = null; // allow a later request to retry
      throw err;
    });
  }
  return dbReady;
}

async function initDb(env, request) {
  await env.DB.batch([
    env.DB.prepare(
      `CREATE TABLE IF NOT EXISTS reviews (
         id INTEGER PRIMARY KEY,
         idx INTEGER NOT NULL,
         artist TEXT NOT NULL,
         album TEXT NOT NULL,
         year INTEGER,
         label TEXT NOT NULL DEFAULT '',
         score INTEGER,
         initial TEXT NOT NULL DEFAULT '',
         artwork TEXT NOT NULL DEFAULT '',
         body TEXT NOT NULL DEFAULT '',
         status TEXT NOT NULL DEFAULT 'draft',
         updated_at TEXT NOT NULL DEFAULT ''
       )`
    ),
    env.DB.prepare(
      `CREATE TABLE IF NOT EXISTS jackets (
         name TEXT PRIMARY KEY,
         content_type TEXT NOT NULL,
         data BLOB NOT NULL,
         created_at TEXT NOT NULL DEFAULT ''
       )`
    ),
    env.DB.prepare(
      `CREATE TABLE IF NOT EXISTS meta (
         key TEXT PRIMARY KEY,
         value TEXT NOT NULL DEFAULT ''
       )`
    ),
    env.DB.prepare(
      `CREATE INDEX IF NOT EXISTS reviews_status_idx ON reviews (status, idx)`
    ),
  ]);

  try { await env.DB.prepare("ALTER TABLE reviews ADD COLUMN slug TEXT NOT NULL DEFAULT ''").run(); } catch (e) {}
  try { await env.DB.prepare("ALTER TABLE reviews ADD COLUMN release_date TEXT NOT NULL DEFAULT ''").run(); } catch (e) {}
  // One-time backfill of release month/day from the old WordPress post dates
  // (which were set to album release dates). Display stays year-only.
  const bf = await env.DB.prepare("SELECT value FROM meta WHERE key = 'release_dates_v1'").first();
  if (!bf) {
    const stmt = env.DB.prepare("UPDATE reviews SET release_date = ? WHERE id = ? AND release_date = ''");
    const entries = Object.entries(RELEASE_DATES);
    for (let i = 0; i < entries.length; i += 50) {
      await env.DB.batch(entries.slice(i, i + 50).map(([id, date]) => stmt.bind(date, Number(id))));
    }
    await env.DB.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('release_dates_v1', 'done')").run();
  }
  // v2: original release dates where the old post date was the bought
  // edition's (JP/US) release date instead.
  const bf2 = await env.DB.prepare("SELECT value FROM meta WHERE key = 'release_dates_v2'").first();
  if (!bf2) {
    const fix = { "843": "1999-11-22", "851": "2001-01-29", "542": "2006-11-22", "648": "2005-10-03", "645": "2008-06-11" };
    const stmt = env.DB.prepare("UPDATE reviews SET release_date = ? WHERE id = ?");
    await env.DB.batch(Object.entries(fix).map(([id, date]) => stmt.bind(date, Number(id))));
    await env.DB.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('release_dates_v2', 'done')").run();
  }
  const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM reviews").first();
  if (row && row.n > 0) return;

  // First run: seed from the static asset assembled by tools/build.py.
  const seedUrl = new URL("/data/seed.json", request.url);
  const res = await env.ASSETS.fetch(new Request(seedUrl));
  if (!res.ok) throw new Error("seed asset /data/seed.json not found (" + res.status + ")");
  const seed = await res.json();
  const reviews = Array.isArray(seed) ? seed : seed.reviews;
  if (!Array.isArray(reviews) || reviews.length === 0) {
    throw new Error("seed asset has no reviews");
  }

  const now = new Date().toISOString();
  const stmt = env.DB.prepare(
    `INSERT OR IGNORE INTO reviews
       (id, idx, artist, album, year, label, score, initial, artwork, body, status, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  const BATCH = 50;
  for (let i = 0; i < reviews.length; i += BATCH) {
    const batch = reviews.slice(i, i + BATCH).map((r) =>
      stmt.bind(
        r.id, r.idx, r.artist || "", r.album || "",
        r.year == null ? null : r.year, r.label || "",
        r.score == null ? null : r.score, r.initial || "",
        r.artwork || "", r.body || "",
        r.status === "publish" ? "publish" : "draft", now
      )
    );
    await env.DB.batch(batch);
  }
  await env.DB.prepare(
    "INSERT OR REPLACE INTO meta (key, value) VALUES ('seeded_at', ?)"
  ).bind(now).run();
}

/* ------------------------------------------------------------------ */
/* Google login + session cookie                                       */
/* ------------------------------------------------------------------ */

const SESSION_COOKIE = "avalonyxia_admin";
const SESSION_MAX_AGE = 30 * 24 * 60 * 60; // 30 days

function authConfig(env) {
  const clientId = String(env.GOOGLE_CLIENT_ID || "").trim();
  const adminEmail = String(env.ADMIN_EMAIL || "").trim().toLowerCase();
  const secret = String(env.SESSION_SECRET || "");
  const missing = [];
  if (!clientId) missing.push("GOOGLE_CLIENT_ID");
  if (!adminEmail) missing.push("ADMIN_EMAIL");
  if (secret.length < 16) missing.push("SESSION_SECRET (16文字以上のランダム文字列)");
  return { clientId, adminEmail, secret, missing };
}

function b64urlToBytes(s) {
  s = s.replace(/-/g, "+").replace(/_/g, "/");
  while (s.length % 4) s += "=";
  const bin = atob(s);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

function bytesToB64url(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

let googleKeyCache = { keys: null, expires: 0 };

async function googleKeys() {
  const now = Date.now();
  if (googleKeyCache.keys && googleKeyCache.expires > now) return googleKeyCache.keys;
  const res = await fetch("https://www.googleapis.com/oauth2/v3/certs");
  if (!res.ok) throw new Error("Google certs fetch failed: " + res.status);
  const data = await res.json();
  const keys = Array.isArray(data.keys) ? data.keys : [];
  let ttl = 60 * 60 * 1000;
  const cc = res.headers.get("cache-control") || "";
  const m = cc.match(/max-age=(\d+)/);
  if (m) ttl = Math.min(Math.max(Number(m[1]) * 1000, 60000), 24 * 60 * 60 * 1000);
  googleKeyCache = { keys, expires: now + ttl };
  return keys;
}

async function verifyRs256(token, jwk) {
  const parts = token.split(".");
  const key = await crypto.subtle.importKey(
    "jwk",
    { kty: "RSA", n: jwk.n, e: jwk.e, alg: "RS256", ext: true },
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["verify"]
  );
  return crypto.subtle.verify(
    { name: "RSASSA-PKCS1-v1_5" },
    key,
    b64urlToBytes(parts[2]),
    new TextEncoder().encode(parts[0] + "." + parts[1])
  );
}

// Returns { email } only for a valid Google ID token issued to this
// site's client ID, with a verified email equal to ADMIN_EMAIL.
async function verifyGoogleIdToken(env, token) {
  const cfg = authConfig(env);
  if (cfg.missing.length || !token || typeof token !== "string") return null;
  try {
    const parts = token.split(".");
    if (parts.length !== 3) return null;
    const header = JSON.parse(new TextDecoder().decode(b64urlToBytes(parts[0])));
    const payload = JSON.parse(new TextDecoder().decode(b64urlToBytes(parts[1])));
    if (header.alg !== "RS256" || !header.kid) return null;
    const jwk = (await googleKeys()).find((k) => k.kid === header.kid);
    if (!jwk || !(await verifyRs256(token, jwk))) return null;

    const nowSec = Math.floor(Date.now() / 1000);
    if (payload.iss !== "https://accounts.google.com" &&
        payload.iss !== "accounts.google.com") return null;
    if (payload.aud !== cfg.clientId) return null;
    if (typeof payload.exp !== "number" || payload.exp < nowSec - 60) return null;
    if (typeof payload.iat === "number" && payload.iat > nowSec + 300) return null;
    if (payload.email_verified !== true && payload.email_verified !== "true") return null;
    const email = String(payload.email || "").trim().toLowerCase();
    if (!email || email !== cfg.adminEmail) return null;
    return { email };
  } catch (e) {
    return null;
  }
}

async function hmacKey(secret) {
  return crypto.subtle.importKey(
    "raw", new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]
  );
}

async function makeSessionCookie(env, email) {
  const cfg = authConfig(env);
  const payload = bytesToB64url(new TextEncoder().encode(JSON.stringify({
    email, exp: Math.floor(Date.now() / 1000) + SESSION_MAX_AGE,
  })));
  const sig = await crypto.subtle.sign(
    "HMAC", await hmacKey(cfg.secret), new TextEncoder().encode(payload)
  );
  const value = payload + "." + bytesToB64url(new Uint8Array(sig));
  return SESSION_COOKIE + "=" + value +
    "; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=" + SESSION_MAX_AGE;
}

// Returns { email } for a valid session cookie, else null (fail closed).
async function verifySession(env, request) {
  const cfg = authConfig(env);
  if (cfg.missing.length) return null;
  const cookie = request.headers.get("Cookie") || "";
  const m = cookie.match(new RegExp("(?:^|;\\s*)" + SESSION_COOKIE + "=([^;]+)"));
  if (!m) return null;
  try {
    const parts = decodeURIComponent(m[1]).split(".");
    if (parts.length !== 2) return null;
    const ok = await crypto.subtle.verify(
      "HMAC", await hmacKey(cfg.secret),
      b64urlToBytes(parts[1]), new TextEncoder().encode(parts[0])
    );
    if (!ok) return null;
    const payload = JSON.parse(new TextDecoder().decode(b64urlToBytes(parts[0])));
    if (typeof payload.exp !== "number" ||
        payload.exp < Math.floor(Date.now() / 1000)) return null;
    const email = String(payload.email || "").trim().toLowerCase();
    if (!email || email !== cfg.adminEmail) return null;
    return { email };
  } catch (e) {
    return null;
  }
}

// CSRF guard for cookie-authenticated writes: a present Origin must be ours.
function sameOrigin(request, url) {
  const origin = request.headers.get("Origin");
  if (!origin) return true;
  try { return new URL(origin).origin === url.origin; } catch (e) { return false; }
}

function escHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

function loginPage(env) {
  const cfg = authConfig(env);
  const setup = cfg.missing.length
    ? '<p class="err">ログイン設定が未完了です。Workerの変数 ' +
      escHtml(cfg.missing.join(" / ")) +
      ' を設定してください。</p>'
    : '<div id="gbtn"></div><p class="err" id="err"></p>' +
      '<script src="https://accounts.google.com/gsi/client" async></' + 'script>' +
      '<script>' +
      'window.onload=function(){' +
      'google.accounts.id.initialize({client_id:' + JSON.stringify(cfg.clientId) + ',' +
      'callback:function(r){' +
      'fetch("/api/admin/login",{method:"POST",headers:{"content-type":"application/json"},' +
      'body:JSON.stringify({credential:r.credential})})' +
      '.then(function(res){return res.json().catch(function(){return{}}).then(function(d){' +
      'if(res.ok){location.reload();}' +
      'else{document.getElementById("err").textContent=d.error||"ログインできませんでした。";}});})' +
      '.catch(function(){document.getElementById("err").textContent="通信エラーです。";});}});' +
      'google.accounts.id.renderButton(document.getElementById("gbtn"),' +
      '{theme:"filled_black",size:"large",text:"signin_with",locale:"ja"});};' +
      '</' + 'script>';
  const html =
    '<!DOCTYPE html><html lang="ja"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<meta name="robots" content="noindex, nofollow">' +
    '<title>AvalonyxiA 管理画面 ログイン</title>' +
    '<script>(function(){try{var t=localStorage.getItem("avalonyxia-admin-theme");' +
    'if(t==="light"||t==="dark")document.documentElement.setAttribute("data-theme",t);}catch(e){}})();</' + 'script><style>' +
    'body{background:#0b0f0e;color:#e8f0ec;font-family:sans-serif;' +
    'display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0}' +
    '.box{text-align:center;padding:24px}h1{font-size:20px;font-weight:600}' +
    '.mint{color:#7fe3c3}.err{color:#ff9d9d;font-size:14px;max-width:420px}' +
    '#gbtn{display:flex;justify-content:center;margin-top:20px}' +
    '#themeToggle{margin-top:22px;background:#17352a;color:#d9fff1;border:1px solid #2ee6a8;' +
    'border-radius:6px;padding:7px 14px;cursor:pointer;font:inherit}' +
    'html[data-theme="light"] body{background:#f5f2ea;color:#22302a}' +
    'html[data-theme="light"] .mint{color:#0a9a72}' +
    'html[data-theme="light"] .err{color:#b02a33}' +
    'html[data-theme="light"] #themeToggle{background:#e2f4ec;color:#0b4a38;border-color:#0a9a72}' +
    '</style></head><body><div class="box">' +
    '<h1>AvalonyxiA <span class="mint">管理画面</span></h1>' + setup +
    '<p><button id="themeToggle" type="button">ライト</button></p>' +
    '<script>(function(){var b=document.getElementById("themeToggle");' +
    'function cur(){return document.documentElement.getAttribute("data-theme")==="light"?"light":"dark";}' +
    'b.textContent=cur()==="light"?"ダーク":"ライト";' +
    'b.onclick=function(){var t=cur()==="light"?"dark":"light";' +
    'document.documentElement.setAttribute("data-theme",t);' +
    'try{localStorage.setItem("avalonyxia-admin-theme",t);}catch(e){}' +
    'b.textContent=t==="light"?"ダーク":"ライト";};})();</' + 'script>' +
    '</div></body></html>';
  return new Response(html, {
    status: 200,
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
  });
}

async function adminLogin(env, request, url) {
  if (!sameOrigin(request, url)) return fail(403, "bad origin");
  const cfg = authConfig(env);
  if (cfg.missing.length) {
    return fail(503, "ログイン設定が未完了です: " + cfg.missing.join(" / "));
  }
  const input = await request.json().catch(() => null);
  const auth = await verifyGoogleIdToken(env, input && input.credential);
  if (!auth) return fail(401, "このGoogleアカウントではログインできません。");
  return json({ email: auth.email }, 200, {
    "set-cookie": await makeSessionCookie(env, auth.email),
  });
}

/* ------------------------------------------------------------------ */
/* review shaping / validation                                         */
/* ------------------------------------------------------------------ */


/* Permalink slugs (original WordPress post_name) keyed by post id. */
const SLUGS = {"464":"caravan-3rd","509":"ufo-3rd","630":"scorpions-03rd","631":"scorpions-04th","632":"scorpions-05th","702":"pink_floyd-08th","956":"rainbow-2nd","957":"rainbow-2nd_os","958":"rainbow-3rd","993":"queen-01st","994":"queen-02nd","995":"queen-03rd","996":"queen-04th","997":"queen-05th","998":"queen-06th","1055":"judas_priest-03rd","1056":"judas_priest-04th","507":"praying_mantis-1st","555":"msg-1st","606":"loudness-3rd","693":"black_sabbath-9th","759":"electric_sun-1st","760":"electric_sun-2nd","915":"iron_maiden-01st","916":"iron_maiden-03rd","959":"rainbow-4th","960":"rainbow-5th","961":"rainbow-6th","999":"queen-07th","1000":"queen-08th","1001":"queen-09th","1002":"queen-10th","1043":"manowar-01st","1057":"judas_priest-05th","1058":"judas_priest-05th_live","1059":"judas_priest-06th","1060":"judas_priest-08th","368":"europe-3rd","572":"alcatrazz-1st","684":"dio-1st","685":"dio-2nd","686":"dio-3rd","761":"electric_sun-3rd","772":"pretty_maids-00th","773":"pretty_maids-01st","917":"iron_maiden-04th","918":"iron_maiden-05th","938":"yngwie-03rd","939":"yngwie-01st","962":"rainbow-7th","981":"megadeth-01st","1003":"queen-11th","1004":"queen-12th","1044":"manowar-02nd","1045":"manowar-03rd","1046":"manowar-04th","1061":"judas_priest-09th","366":"slayer-03rd","413":"x_japan-1st","485":"stryper-3rd","530":"tony_macalpine-2nd","687":"dio-4th","774":"pretty_maids-02nd","797":"blind_guardian-1st","807":"queensryche-03rd","882":"guns_n_roses-1st","919":"iron_maiden-06th","920":"iron_maiden-07th","937":"yngwie-04th","940":"helloween-01st","941":"helloween-02nd","982":"megadeth-02nd","983":"megadeth-03rd","1047":"manowar-05th","1048":"manowar-06th","1062":"judas_priest-11th","1150":"talk_of_the_town_1st","357":"riot-6th","414":"x_japan-2nd","473":"marty_friedman-1st","514":"gammaray-01st","569":"aina-3rd","607":"loudness-8th","688":"dio-5th","741":"pink_cream69-01st","775":"pretty_maids-03rd","776":"pretty_maids-04ep","893":"stratovarius-01st","921":"iron_maiden-08th","936":"yngwie-05th","942":"helloween-03rd","984":"megadeth-04th","991":"alien-1st","1005":"queen-13th","1006":"queen-14th","1032":"dream_theater-01st","1063":"judas_priest-12th","415":"x_japan-3rd","454":"warrant-3rd","459":"chroming_rose-1st","515":"gammaray-02nd","616":"fair_warning-1st","756":"robby_valentine-1st","777":"pretty_maids-04th","778":"pretty_maids-05ep","798":"blind_guardian-4th","860":"angra-1st","883":"guns_n_roses-2nd","884":"guns_n_roses-3rd","894":"stratovarius-02nd","922":"iron_maiden-09th","935":"yngwie-06th","943":"helloween-04th","944":"helloween-05th","985":"megadeth-05th","1033":"dream_theater-02nd","1049":"manowar-07th","390":"emperor-1st","416":"x_japan-aol","443":"glenn_hughes-4th","516":"gammaray-03rd","689":"dio-6th","703":"pink_floyd-14th","757":"robby_valentine-2nd","779":"pretty_maids-05th","780":"pretty_maids-06th","814":"zeno-1st","815":"zeno-1st_logy","885":"guns_n_roses-3rd_sftd","895":"stratovarius-03rd","896":"stratovarius-04th","934":"yngwie-07th","945":"helloween-06th","986":"megadeth-06th","1034":"dream_theater-03rd","1273":"thomas_vikstrom-1st","1418":"fortune-1st","7":"uli_jon_roth-1996_pttsl","417":"x_japan-4th","517":"gammaray-04th","577":"amorphis-02nd","614":"fair_warning-3rd","615":"fair_warning-2nd","628":"dark_tranquillity-2nd","690":"dio-7th","758":"robby_valentine-3rd","781":"pretty_maids-06th_live","839":"blackmores_night-1st","861":"angra-2nd","897":"stratovarius-05th","932":"yngwie-08th_inspi","933":"yngwie-08th","946":"helloween-07th","963":"rainbow-8th","1007":"queen-15th","1050":"manowar-08th","1306":"brazen_abbot-1st","391":"emperor-2nd","455":"winter_rose-1st","518":"gammaray-05th","584":"armageddon-1st","585":"artension-2nd","655":"rhapsody-1st","673":"kamelot-3rd","711":"andi_deris-1st","782":"pretty_maids-07th","816":"zeno-2nd","849":"primal_fear-01st","866":"children_of_bodom-1st","873":"arch_enemy-2nd","878":"symphony_x-4th","898":"stratovarius-06th","930":"yngwie-09th_mille","931":"yngwie-09th","947":"helloween-08th","987":"megadeth-07th","1035":"dream_theater-04th","389":"naglfar-2nd","392":"emperor-3rd","502":"dc_cooper-1st","519":"gammaray-06th","523":"freedom_call-1st","562":"sinergy-1st","656":"rhapsody-2nd","674":"kamelot-4th","724":"labyrinth-2nd","727":"in_flames-04th","783":"pretty_maids-08th","784":"pretty_maids-07th_best","790":"slipknot-1st","829":"nocturnal_rites-03rd","850":"primal_fear-02nd","862":"angra-3rd","867":"children_of_bodom-2nd","874":"arch_enemy-3rd","899":"stratovarius-07th","1292":"silent_memorial-1st","410":"sex_machineguns-2nd","586":"at_vance-2nd","612":"fair_warning-4th","613":"fair_warning-3th_ep","619":"halford-1st","657":"rhapsody-3rd","700":"pain_of_salvation-3rd","708":"luca_turilli-1st","712":"andi_deris-2nd","732":"silent_force-1st","755":"vision_divine-1st","786":"pretty_maids-09th","830":"nocturnal_rites-04th","843":"sonata_arctica-1st","879":"symphony_x-5th","900":"stratovarius-08th","923":"iron_maiden-12th","929":"yngwie-10th","948":"helloween-09th","1036":"dream_theater-05th","383":"dimmu_borgir-5th","393":"emperor-4th","431":"jessica_andrews-2nd","469":"millenium-3rd","520":"gammaray-07th","524":"freedom_call-2nd","574":"allegro-1st","578":"andromeda-1st","587":"athena-3rd","618":"halford-1st_live","636":"avantasia-1st","675":"kamelot-5th","695":"lost_horizon-1st","762":"adagio-1st","791":"slipknot-2nd","844":"sonata_arctica-2nd","851":"primal_fear-03rd","868":"children_of_bodom-3rd","875":"arch_enemy-4th","1064":"judas_priest-14th","397":"heavenly-2nd","463":"cryonic_temple-1st","483":"timo_tolkki-2nd","525":"freedom_call-3rd","617":"halford-2nd","658":"rhapsody-4th_1","659":"rhapsody-4th_2","713":"norther-1st","737":"time_requiem-1st","743":"dreamtale-1st","765":"axenstar-1st","787":"pretty_maids-10th","803":"shaman-01st","811":"dreamtide-01st","831":"nocturnal_rites-05th","863":"angra-4th","928":"yngwie-12th","1037":"dream_theater-06th","1051":"manowar-09th","1052":"manowar-09th_1_mcd","565":"supared-1st","676":"kamelot-6th","696":"lost_horizon-2nd","697":"masterplan-1st","709":"luca_turilli-2nd","719":"onmyoza-04th","725":"labyrinth-4th","739":"twilightning-1st","749":"dionysus-1st","763":"adagio-2nd","794":"rob_rock-2nd","804":"shaman-01st_dvd","812":"dreamtide-02nd","835":"dragonforce-1st","845":"sonata_arctica-3rd","869":"children_of_bodom-4th","880":"symphony_x-6th","901":"stratovarius-09th","924":"iron_maiden-13th","949":"helloween-10th","384":"dimmu_borgir-6th","396":"heavenly-3rd","445":"guardians_of_time-2nd","546":"balance_of_power-5th","550":"luciferion-2nd","568":"after_forever-3rd","570":"aina_tmo-1st","575":"altaria-1st","720":"onmyoza-05th","738":"time_requiem-2nd","750":"dionysus-2nd","754":"vision_divine-3rd","766":"axenstar-2nd","792":"slipknot-3rd","800":"dark_moor-04th","832":"nocturnal_rites-06th","836":"dragonforce-2nd","852":"primal_fear-05th","902":"stratovarius-10th","1038":"dream_theater-07th","456":"celesty-2nd","497":"eyes_of_shiva-1st","527":"thalion-1st","566":"within_temptation-3rd","579":"unearth-2nd","582":"anorexia_nervosa-4th","596":"stormlord-3rd","600":"kotipelto-2nd","608":"lunatica-2nd","660":"rhapsody-5th_ep","661":"rhapsody-5th","680":"dgm-5th","733":"silent_force-3rd","740":"twilightning-2nd","745":"dragonland-3rd","748":"divinefire-1st","846":"sonata_arctica-4th","864":"angra-5th","872":"therion-09_10th","988":"megadeth-10th","429":"iron_mask-2nd","444":"grave_digger-12th","461":"concept-2nd","512":"derdian-1st","528":"theory_of_a_deadman-2nd","529":"to_die_for-4th","563":"soilwork-6th","583":"aquaria-1st","594":"starbreaker-1st","629":"dark_tranquillity-7th","677":"kamelot-7th","698":"masterplan-2nd","726":"labyrinth-5th","744":"dreamtale-3rd","805":"shaman-02nd","855":"galneryus-2nd","927":"yngwie-13th","1040":"dream_theater-07th_notb","1065":"judas_priest-15th","1151":"john_petrucci-1st","419":"vanishing_point-3rd","436":"hawaiian6-2nd","450":"wingdom-1st","484":"tribuzy-1st","513":"double_dealer-3rd","541":"royal_hunt-08th","542":"royal_hunt-08th_live","558":"secret_sphere-4th","559":"sentenced-8th","560":"serpent-1st","588":"biomechanical-2nd","589":"blitzkrieg-7th","592":"bruce_dickinson-6th","721":"onmyoza-06th","751":"avenged_sevenfold-3rd","767":"axenstar-3rd","817":"zeno-2nd_logy","876":"arch_enemy-6th","950":"helloween-10th_ep","1039":"dream_theater-08th","344":"heed-1st","438":"him-5th","471":"michele_luppi-1st","487":"place_vendome-1st","488":"last_autumns_dream-03rd","521":"gammaray-08th","571":"akira_kajiyama_jlt-1st","635":"allen_lande-1st","647":"bon_jovi-09th","715":"opeth-08th","735":"the_rasmus-6th","764":"adagio-3rd","795":"rob_rock-3rd","833":"nocturnal_rites-07th","853":"primal_fear-06th","870":"children_of_bodom-5th","903":"stratovarius-11th","951":"helloween-11th","992":"alien-5th","1066":"judas_priest-15th_live-dvd","351":"richie_kotzen-gundam","388":"dragonlord-2nd","411":"porcupine_tree-08th","434":"kalmah-4th","440":"hyde-3rd","458":"charon-5th","470":"minds_eye-4th","474":"manigance-3rd","479":"ihsahn-1st","510":"david_gilmour-3rd","539":"rage-18th","547":"beyond_fear-1st","554":"lovex-1st","648":"bullet_for_my_valentine-1st","682":"edguy-07th","691":"the_poodles-1st","728":"in_flames-08th","808":"queensryche-09th","837":"dragonforce-3rd","840":"blackmores_night-5th","365":"disarmonia_mundi-3rd","367":"slayer-09th","423":"persefone-2nd","433":"john_west-4th","441":"fairyland-2nd","452":"wig_wam-1st","453":"wig_wam-2nd","457":"cellador-1st","462":"cori_yarckin-1st","551":"lamb_of_god-4th","580":"unearth-3rd","595":"stone_sour-2nd","604":"michael_kiske-3rd","609":"lunatica-3rd","610":"fair_warning-5th","611":"fair_warning-4th_ep","642":"almah-1st","710":"luca_turilli-3rd","717":"obsession-3rd","856":"galneryus-3rd","355":"rain-2nd","395":"heavenly-4th","398":"hearse-4th","408":"mastodon-3rd","424":"i_am_ghost-1st","451":"wuthering_heights-4th","506":"paul_stanley-2nd","553":"lacrimas_profundere-7th","598":"sunstorm-1st","602":"firewind-4th","662":"rhapsody-6th","746":"dragonland-4th","799":"blind_guardian-8th","809":"queensryche-09th_om-2cd","818":"zeno-3rd","865":"angra-6th","925":"iron_maiden-14th","952":"helloween-11th_1ep","1041":"dream_theater-08th_score","1053":"manowar-09th_2_ep","22":"uli_jon_roth-2007_best","403":"the_answer-1st","425":"ian_gillan-re_rec","442":"flyleaf-1st","486":"saxon-17th","489":"last_autumns_dream-04th","508":"pride_of_lions-3rd","549":"jorn-4th_cover","552":"lordi-3rd","567":"within_temptation-4th","650":"demon_kogure-cover","678":"kamelot-8th_live","699":"masterplan-3rd","701":"pain_of_salvation-6th","730":"sinner-14th","734":"silent_force-4th","742":"pink_cream69-10th","788":"pretty_maids-11th","841":"blackmores_night-5th_xmas","953":"helloween-11th_2live","358":"ozzy_osbourne-09th","387":"dimmu_borgir-7th","495":"ensiferum-3rd","526":"freedom_call-5th","556":"sanctity-1st","564":"skylark-8th","581":"annihilator-12th","590":"bloodbound-2nd","593":"stan_bush-10th","601":"kotipelto-3rd","634":"allen_lande-2nd","651":"nuclear_blast_allstars-1st","681":"dgm-6th","694":"black_sabbath-dio_years","801":"dark_moor-06th","847":"sonata_arctica-4th_mcd","848":"sonata_arctica-5th","989":"megadeth-11th","1042":"dream_theater-09th","1054":"manowar-10th","354":"ride_the_sky-1st","404":"agnes-1st","426":"iced_earth-08th","430":"iron_savior-6th","447":"andre_matos-1st","460":"circus_maximus-2nd","472":"los_angeles-1st","501":"david_readman-1st","576":"amarans_plight-1st","633":"scorpions-15th","644":"ari_koivunen-1st","646":"bon_jovi-10th","679":"kamelot-8th","722":"onmyoza-07th","796":"rob_rock-4th","810":"queensryche-09th_om1_2-live","834":"nocturnal_rites-08th","857":"galneryus-4th","877":"arch_enemy-7th","881":"symphony_x-7th","418":"vindictiv-1st","476":"nightwish-6th","477":"sixx_am-1st","478":"northern_kings-1st","481":"astral_doors-4th","490":"last_autumns_dream-05th","522":"gammaray-09th","557":"sebastian_bach-1st","637":"avantasia-3rd_ep-1","638":"avantasia-3rd_ep-2","639":"avantasia-3rd","649":"bullet_for_my_valentine-2nd","652":"nuclear_blast_allstars-2nd","692":"the_poodles-2nd","752":"avenged_sevenfold-4th","753":"vision_divine-5th","806":"shaman-03rd","854":"primal_fear-07th","954":"helloween-11th_3ep","955":"helloween-12th","379":"alestorm-captain-morgans-revenge","421":"stormwarrior-3rd","449":"whitesnake-10th","466":"dokken-10th","480":"ihsahn-2nd","482":"terasbetoni-3rd","499":"emir_hot-1st","505":"paul_gilbert-8th","511":"def_leppard-9th","540":"rage-19th","543":"royal_hunt-09th","573":"all_ends-1st","605":"michael_kiske-pidw","714":"norther-5th","718":"obsession-3rd_sp","729":"in_flames-09th","813":"dreamtide-03rd","858":"galneryus-4th_alsatia","871":"children_of_bodom-6th","1125":"work_of_art-1st","25":"uli_jon_roth-2008_uads","70":"keep_of_kalessin-4th","352":"revolution_renaissance-1st","353":"ross_the_boss-1st","399":"headhunter-4th","428":"incrave-2nd","435":"harem_scarem-11th","500":"dawn_of_destiny-2nd","544":"black_tide-1st","545":"blessed_by_a_broken_heart-2nd","599":"symphonity-2nd","603":"firewind-5th","716":"opeth-09th","723":"onmyoza-08th","747":"divinefire-4th","793":"slipknot-4th","838":"dragonforce-4th","842":"blackmores_night-6th","859":"galneryus-5th","1067":"judas_priest-16th","62":"abigail_williams-1st","356":"ramos_hugo-1st","382":"cradle_of_filth-08th","420":"unsun-1st","427":"in_this_moment-2nd","432":"jimi_jamison-3rd","439":"honeymoon_suite-7th","446":"guillotine-2nd","448":"metallica-9th","465":"driver-1st","467":"edens_curse-2nd","468":"eclipse-3rd","531":"trivium-4th","561":"seventh_wonder-3rd","591":"bob_catley-6th","643":"almah-2nd","731":"sinner-15th","736":"the_rasmus-7th","926":"yngwie-14th","1008":"queen-16th","258":"gwyllion-2nd","282":"astra-2nd","313":"saxon-18th","336":"last_autumns_dream-06th","339":"bad_habit-5th","340":"northern_kings-2nd","342":"adagio-4th","346":"sirenia-4th","347":"vision_divine-6th","380":"kreator-12th","400":"harmony-2nd","422":"steelheart-4th","437":"hibria-2nd","475":"nickelback-6th","496":"evil_masquerade-4th","498":"eric_martin-mrvocal","597":"sturm_und_drang-2nd","683":"edguy-08th","802":"dark_moor-07th","886":"guns_n_roses-4th","115":"hardline-3rd","203":"age_sten_nilsen-2nd","298":"kiko_loureiro-3rd","304":"the_trophy-1st","309":"dgm-7th","312":"eric_martin-mrvocal2","314":"grave_digger-14th","315":"raven-12th","316":"wolf-5th","317":"bloodbound-3rd","320":"sunstorm-2nd","322":"hammerfall-7th","329":"anubis_gate-4th","330":"crystal_viper-2nd","335":"street_legal-2nd","337":"lunatica-4th","338":"queensryche-10th","343":"revolution_renaissance-2nd","345":"impellitteri-9th","407":"mastodon-4th","156":"vindictiv-2nd","163":"saint_deamon-2nd","243":"alestorm-2nd","291":"katsu_ohta-2nd","294":"pathosray-2nd","296":"roswell_six-1st","297":"jorn-6th","303":"the_poodles-3rd","308":"killing_touch-1st","323":"lions_share-6th","324":"primal_fear-08th","325":"marty_friedman-tj","331":"fairyland-3rd","332":"stratovarius-12th","333":"tim_ripper_owens-1st","334":"heaven_and_hell-1st","341":"place_vendome-2nd","381":"lacuna_coil-5th","401":"the_answer-2nd","406":"eternal_tears_of_sorrow-6th","158":"crash_the_system-1st","254":"constancia-1st","256":"amberian_dawn-2nd","275":"heartlyne-1st","288":"the_morning_after-1st","292":"magnum-14th","293":"mind_key-2nd","295":"chickenfoot-1st","299":"amoral-4th","300":"persefone-3rd","301":"praying_mantis-8th","302":"steel_panther-1st","305":"bibleblack-1st","306":"cains_offering-1st","307":"geff-1st","318":"dream_theater-10th","319":"fair_warning-6th","321":"trick_or_treat-2nd","361":"delain-2nd","645":"ari_koivunen-2nd","96":"metalium-8th","152":"outloud-1st","167":"salute-1st","246":"arch_enemy-7th_troae","260":"dawn_of_destiny-3rd","263":"ensiferum-4th","266":"gotthard-09th","281":"ace_frehley-2nd","283":"at_vance-8th","284":"seikima_2-sots","285":"sonata_arctica-6th","286":"megadeth-12th","287":"onmyoza-09th","289":"stryper-7th","290":"andre_matos-2nd","326":"richie_kotzen-16th","364":"mean_streak-1st","405":"leaves_eyes-3rd","409":"sex_machineguns-8th","412":"porcupine_tree-10th","79":"wet-1st","112":"wasp-14th","119":"jaded_heart-9th","126":"halford-3ws","134":"europe-8th","140":"bon_jovi-11th","269":"kiss-19th","327":"slayer-10th","328":"agnes-2nd","348":"missing_tide-1st","349":"house_of_lords-7th","350":"disarmonia_mundi-4th","359":"armour-1st","360":"dark_illusion-2nd","362":"hartmann-3rd","363":"decadence-4th","369":"savage_circus-2nd","370":"heavenly-5th","394":"helloween-12th_unarmed","402":"cardiant-2nd","378":"liv_moon-1st","491":"last_autumns_dream-07th","492":"wig_wam-3rd","493":"astral_doors-5th","494":"dream_evil-5th","503":"iron_mask-3rd","504":"ihsahn-3rd","532":"blaze_bayley-5th","533":"freedom_call-6th","534":"gammaray-10th","535":"him-7th","536":"keel-7th","537":"rage-20th","538":"royal_hunt-10th","621":"white_wizzard-1st","624":"munity_within-1st","626":"giant-4th","654":"orianthi-2nd","668":"serpentine-1st","670":"sora-2nd","620":"scorpions-16th","622":"treat-6th","623":"reckless_love-1st","625":"dark_tranquillity-9th","627":"charred_walls_of_the_damned-1st","640":"avantasia-4th","641":"avantasia-5th","653":"jeff_beck-14th","665":"auras-1st","666":"bullet_for_my_valentine-3rd","667":"rhapsody_of_fire-7th","669":"sinbreed-1st","672":"wuthering_heights-5th","704":"crazy_lixx-2nd","705":"heat-2nd","707":"slash-1st","770":"opera_magna-2nd","820":"ancient_bards-1st","822":"ratt-7th","967":"audiovision-2nd","663":"annihilator-13th","664":"as_i_lay_dying-5th","671":"tarot-08th","706":"masterplan-4th","768":"pain_of_salvation-7th","789":"pretty_maids-12th","821":"ozzy_osbourne-10th","823":"keep_of_kalessin-5th","824":"liv_moon-1st_cover","825":"galneryus-6th","826":"jorn-6th_cover","827":"labyrinth-7th","887":"angra-7th","888":"blind_guardian-9th","890":"striker-1st","891":"avenged_sevenfold-5th","910":"paul_gilbert-9th","911":"shaman-4th","912":"soilwork-8th","979":"steelwing-1st","889":"iron_maiden-15th","904":"first_signal-1st","906":"grave_digger-15th","907":"kamelot-9th","908":"kiske_somerville-1st","909":"marty_friedman-9th","913":"stan_bush-11th","914":"stone_sour-3rd","964":"therion-12th","965":"helloween-13th","966":"dimmu_borgir-8th","968":"the_man-eating_tree-1st","970":"firewind-6th","971":"halford-4th","972":"blackmores_night-7th","973":"spiritual_beggars-7th","977":"aldious-1st","978":"accept-12th","980":"james_labrie-2nd","1015":"thaurorod-1st","974":"cradle_of_filth-09th","975":"yngwie-15th","976":"golden_resurrection-1st","990":"steel_seal-2nd","1010":"dark_moor-08th","1011":"seventh_wonder-4th","1012":"allen_lande-3rd","1013":"manowar-10th_bh-mmxi","1016":"hibria-3rd","1017":"stratovarius-13th","1018":"mr_big-7th","1019":"bad_habit-6th","1020":"last_autumns_dream-08th","1021":"sirenia-5th","1022":"ten-09th","1025":"scheepers-1st","1026":"turisas-3rd","1027":"children_of_bodom-7th","1076":"voodoo_circle-2nd","1079":"manigance-4th","1028":"pastore-1st","1029":"liv_moon-2nd","1030":"symfonia-1st","1031":"the_poodles-4th","1069":"divinefire-5th","1070":"bloodbound-4th","1071":"arch_enemy-8th","1072":"edens_curse-3rd","1073":"enbound-1st","1074":"stargazery-1st","1075":"stormwarrior-4th","1077":"whitesnake-11th","1078":"within_temptation-5th","1080":"sixx_am-2nd","1084":"amorphis-10th","1086":"amaranthe-1st","1088":"saxon-19th","1089":"symphony_x-8th","1100":"lionville-1st","1111":"hell-1st","1087":"rhapsody_of_fire-8th","1091":"outloud-2nd","1093":"in_flames-10th","1094":"trivium-5th","1102":"edguy-09th","1105":"sebastian_bach-2nd","1107":"animetal_usa-1st","1108":"sinner-16th","1109":"toby_hitchcock-1st","1112":"galneryus-7th","1114":"black_tide-2nd","1115":"dream_theater-11th","1116":"opeth-10th","1117":"pain_of_salvation-8th","1120":"steven_wilson-2nd","1122":"white_wizzard-2nd","1123":"wolfpakk-1st","1124":"work_of_art-2nd","1127":"almah-3rd","1129":"myrath-3rd","1110":"kimball_jamison-1st","1113":"morton-1st","1118":"megadeth-13th","1119":"steel_panther-2nd","1126":"riot-14th","1128":"royal_hunt-11th","1130":"fergie_frederiksen-2nd","1134":"golden_resurrection-2nd","1135":"the_magnificent-1st","1138":"onmyoza-10th","1139":"stephan_forte-1st","1142":"iron_savior-7th","1143":"iced_earth-10th","1148":"dragonland-5th-2","1149":"unisonic-0th_ep","1158":"nightwish-7th","1162":"primal_fear-09th","1165":"blessed_by_a_broken_heart-3rd","1199":"liv_moon-3rd","1415":"the_man-eating_tree-2nd","1152":"van_halen-12th","1159":"lavett-1st","1160":"unisonic-1st","1161":"rage-21th","1163":"kissin_dynamite-3rd","1166":"heat-3rd","1167":"jeff_loomis-2nd","1168":"jeff_scott_soto-5th","1169":"pretty_maids-12th_live","1174":"help_for_japan","1179":"dawn_of_destiny-4th","1180":"accept-13th","1182":"at_vance-9th","1183":"dragonforce-5th","1184":"dynazty-3rd","1187":"freedom_call-7th","1192":"human_temple-3rd","1198":"last_autumns_dream-09th","1208":"steelwing-2nd","1210":"storm_corrosion-1st","1171":"circus_maximus-3rd","1172":"ihsahn-4th","1181":"andre_matos-3rd","1185":"eclipse-4th","1186":"ensiferum-5th","1190":"gotthard-10th","1191":"hess-2nd","1193":"jaded_heart-10th","1196":"kiko_loureiro-4th","1200":"liv_moon-4th","1201":"loverboy_7th_rrsa","1202":"luca_turillis_rhapsody-1st","1204":"pride_of_lions-4th","1207":"slash-2nd","1211":"striker-2nd","1215":"vision_divine-7th","1228":"axewound-1st","1233":"firewind-7th","1236":"age_of_artemis-1st","1238":"sound_storm-2nd","1188":"galneryus-8th","1194":"jimi_jamison-4th","1195":"kamelot-10th","1197":"kiss-20th","1203":"obsession-4th","1205":"cradle_of_filth-10th","1206":"secret_sphere-7th","1209":"stone_sour-4th","1212":"ten-10th","1213":"therion-12th_chansons","1214":"trick_or_treat-3rd","1216":"wintersun-2nd","1218":"kotipelto_and_liimatainen-1st","1229":"manowar-11th","1234":"sturm_und_drang-3rd","1240":"helloween-14th","1241":"golden_resurrection-3rd","1242":"lionville-2nd","1250":"bullet_for_my_valentine-4th","1301":"last_autumns_dream-10th","1247":"stratovarius-14th","1248":"wet-2nd","1251":"saxon-20th","1252":"steven_wilson-3rd","1262":"fair_warning-7th","1263":"amorphis-11th","1264":"ghost_bc-2nd","1265":"stone_sour-5th","1267":"pretty_maids-13th","1268":"avantasia-6th","1269":"gammaray-10th_moc","1270":"amaranthe-2nd","1280":"chthonic-7th","1283":"dgm-8th","1284":"timo_tolkkis_avalon-1st","1285":"the_poodles-5th","1286":"megadeth-14th","1302":"leprous-3rd","1329":"him-8th","1364":"the_winery_dogs-1st","1278":"blackmores_night-8th","1279":"children_of_bodom-8th","1281":"dark_moor-09th","1300":"chasing_violets-2nd","1303":"nautiluz-1st","1304":"orphaned_land-5th","1305":"sirenia-6th","1320":"arc_angel-3rd","1322":"dream_theater-12th","1323":"fergie_frederiksen-3rd","1325":"james_labrie-3rd","1326":"turisas-4th","1327":"find_me-1st","1330":"trivium-6th","1331":"ihsahn-5th","1337":"masterplan-5th","1349":"hibria-4th","1351":"rhapsody_of_fire-9th","1353":"stryper-8th","1362":"place_vendome-3rd","1350":"angelica-1st","1361":"silent_force-5th","1363":"royal_hunt-12th","1365":"hell-2nd","1379":"primal_fear-10th","1380":"iron_savior-8th","1381":"almah-4th","1383":"ring_of_fire-4th","1384":"va_rjdtil","1398":"gammaray-11th","1399":"gotthard-11th","1400":"edguy-10th","1403":"freedom_call-8th","1404":"sinbreed-2nd","1413":"iced-earth-11th","1421":"steel_panther-3rd","1422":"sabaton-7th","1426":"stan_bush-12th","1427":"three_lions-1st","1439":"babymetal-1st","1412":"unisonic-1st_ep","1443":"uli_jon_roth-2015-sr"};
const RELEASE_DATES = {"464":"1971-04-08","509":"1974-03-01","630":"1975-09-17","631":"1976-03-24","632":"1977-11-28","702":"1973-03-24","956":"1976-05-17","957":"1977-06-07","958":"1978-04-09","993":"1973-07-13","994":"1974-03-08","995":"1974-11-08","996":"1975-11-21","997":"1976-12-10","998":"1977-10-28","1055":"1977-04-23","1056":"1978-02-10","507":"1981-03-21","555":"1980-09-29","606":"1983-01-27","693":"1980-04-25","759":"1978-11-04","760":"1980-03-05","915":"1980-04-14","916":"1982-03-29","959":"1979-07-28","960":"1981-02-08","961":"1982-06-10","999":"1978-11-10","1000":"1980-06-30","1001":"1980-12-08","1002":"1982-05-21","1043":"1982-08-03","1057":"1978-11-13","1058":"1979-10-11","1059":"1980-04-14","1060":"1982-07-17","368":"1986-05-26","572":"1983-08-21","684":"1983-05-25","685":"1984-07-13","686":"1985-08-15","761":"1985-04-04","772":"1984-08-22","773":"1984-08-22","917":"1983-05-16","918":"1984-09-03","938":"1986-03-09","939":"1984-01-28","962":"1983-08-24","981":"1985-05-31","1003":"1984-02-27","1004":"1986-06-02","1044":"1983-07-04","1045":"1984-07-05","1046":"1984-10-15","1061":"1984-01-04","366":"1986-10-10","413":"1988-04-14","485":"1987-07-07","530":"1987-11-29","687":"1987-07-21","774":"1987-08-22","797":"1988-03-18","807":"1988-05-03","882":"1987-08-21","919":"1986-09-29","920":"1988-04-11","937":"1988-03-28","940":"1986-08-21","941":"1987-04-21","982":"1986-10-30","983":"1988-01-19","1047":"1987-02-17","1048":"1988-05-06","1062":"1988-05-17","1150":"1988-03-13","357":"1988-06-29","414":"1989-04-21","473":"1988-08-08","514":"1990-02-19","569":"1988-11-20","607":"1989-09-17","688":"1990-05-15","741":"1989-08-23","775":"1990-05-21","776":"1990-12-13","893":"1989-05-21","921":"1990-10-01","936":"1990-05-08","942":"1988-09-21","984":"1990-09-24","991":"1988-08-19","1005":"1989-05-22","1006":"1991-02-05","1032":"1989-03-06","1063":"1990-09-18","415":"1991-07-01","454":"1992-08-25","459":"1993-02-24","515":"1991-10-19","616":"1992-09-25","756":"1992-03-25","777":"1992-03-26","778":"1992-09-14","798":"1992-06-29","860":"1993-02-21","883":"1991-09-17","884":"1991-09-17","894":"1992-06-23","922":"1992-05-11","935":"1992-06-30","943":"1992-03-27","944":"1993-06-02","985":"1992-07-14","1033":"1992-07-07","1049":"1992-05-07","390":"1994-02-21","416":"1993-08-25","443":"1994-03-17","516":"1993-07-07","689":"1993-10-25","703":"1994-03-30","757":"1994-03-25","779":"1993-10-21","780":"1994-10-13","814":"1993-10-20","815":"1995-03-08","885":"1994-12-13","895":"1994-02-09","896":"1995-02-08","934":"1994-02-18","945":"1994-08-24","986":"1994-10-31","1034":"1994-10-04","1273":"1993-12-02","1418":"1993-08-18","7":"1996-01-24","417":"1996-11-04","517":"1995-05-20","577":"1995-06-21","614":"1997-02-26","615":"1995-04-10","628":"1996-02-21","690":"1996-05-17","758":"1995-10-25","781":"1995-11-16","839":"1997-02-20","861":"1996-03-23","897":"1996-04-24","932":"1996-09-20","933":"1995-06-21","946":"1996-03-01","963":"1995-08-21","1007":"1995-11-06","1050":"1996-05-08","1306":"1995-08-23","391":"1997-07-08","455":"1997-06-19","518":"1997-08-21","584":"1997-11-24","585":"1997-10-21","655":"1997-10-22","673":"1998-06-10","711":"1997-03-29","782":"1997-04-09","816":"1998-01-28","849":"1997-12-17","866":"1997-04-22","873":"1998-03-21","878":"1998-02-25","898":"1997-04-27","930":"1998-02-18","931":"1997-09-03","947":"1998-03-03","987":"1997-06-17","1035":"1997-09-23","389":"1998-07-23","392":"1999-04-27","502":"1998-12-09","519":"1999-03-20","523":"1999-05-21","562":"1999-06-01","656":"1998-11-11","674":"1999-08-22","724":"1998-08-25","727":"1999-05-21","783":"1999-02-27","784":"1998-09-09","790":"1999-06-29","829":"1999-02-26","850":"1999-06-23","862":"1998-08-21","867":"1999-04-21","874":"1999-05-21","899":"1998-07-14","1292":"1999-08-25","410":"1999-11-26","586":"2000-05-24","612":"2000-02-23","613":"2000-01-19","619":"2000-08-23","657":"2000-11-16","700":"2000-10-18","708":"1999-09-22","712":"1999-11-20","732":"2000-06-21","755":"1999-12-20","786":"2000-11-01","830":"2000-09-01","843":"2000-03-23","879":"2000-07-26","900":"2000-09-19","923":"2000-05-29","929":"1999-09-17","948":"2000-10-21","1036":"1999-10-26","383":"2001-04-25","393":"2001-10-23","431":"2001-02-27","469":"2000-11-22","520":"2001-09-12","524":"2001-02-21","574":"2001-03-05","578":"2001-05-29","587":"2001-04-02","618":"2001-03-28","636":"2001-01-24","675":"2001-10-24","695":"2001-03-23","762":"2001-05-23","791":"2001-08-28","844":"2001-06-21","851":"2000-12-16","868":"2000-12-20","875":"2001-04-25","1064":"2001-07-31","397":"2001-11-21","463":"2002-03-04","483":"2002-01-23","525":"2002-07-02","617":"2002-06-24","658":"2001-10-31","659":"2002-03-27","713":"2002-05-22","737":"2002-10-23","743":"2002-06-21","765":"2002-10-02","787":"2002-03-27","803":"2002-06-21","811":"2001-11-21","831":"2002-08-21","863":"2001-10-24","928":"2002-09-04","1037":"2002-01-29","1051":"2002-06-04","1052":"2002-09-20","565":"2003-06-21","676":"2003-02-19","696":"2003-01-22","697":"2003-01-22","709":"2002-11-07","719":"2003-01-22","725":"2003-06-25","739":"2003-08-21","749":"2002-10-23","763":"2003-07-23","794":"2003-07-23","804":"2003-06-23","812":"2003-09-21","835":"2003-05-17","845":"2003-02-21","869":"2003-02-05","880":"2002-12-18","901":"2003-01-22","924":"2003-09-08","949":"2003-05-17","384":"2003-09-21","396":"2004-01-19","445":"2003-12-17","546":"2003-12-17","550":"2003-10-22","568":"2004-04-21","570":"2003-11-21","575":"2003-10-20","720":"2004-03-03","738":"2004-01-21","750":"2004-02-21","754":"2004-04-21","766":"2003-11-06","792":"2004-03-25","800":"2003-12-17","832":"2004-03-10","836":"2004-03-24","852":"2004-02-21","902":"2003-10-27","1038":"2003-11-14","456":"2004-05-21","497":"2004-06-23","527":"2004-11-21","566":"2004-11-25","579":"2004-06-29","582":"2004-11-08","596":"2004-05-20","600":"2004-05-21","608":"2004-09-22","660":"2004-06-23","661":"2004-09-29","680":"2004-12-16","733":"2004-11-26","740":"2004-10-13","745":"2004-10-27","748":"2004-12-22","846":"2004-10-06","864":"2004-09-08","872":"2004-05-26","988":"2004-09-14","429":"2005-03-24","444":"2005-01-26","461":"2005-02-23","512":"2005-02-16","528":"2005-03-29","529":"2005-03-15","563":"2005-02-23","583":"2005-03-24","594":"2005-03-24","629":"2005-01-19","677":"2005-02-16","698":"2005-01-21","726":"2005-04-06","744":"2005-02-23","805":"2005-03-24","855":"2005-03-23","927":"2005-02-23","1040":"2005-01-14","1065":"2005-02-28","1151":"2005-03-08","419":"2005-08-24","436":"2005-08-06","450":"2005-05-21","484":"2005-06-22","513":"2005-08-03","541":"2005-06-22","542":"2005-06-22","558":"2005-04-21","559":"2005-07-21","560":"2005-05-25","588":"2005-08-01","589":"2005-07-12","592":"2005-06-16","721":"2005-06-22","751":"2005-07-12","767":"2005-05-05","817":"2005-07-21","876":"2005-07-21","950":"2005-07-21","1039":"2005-06-07","344":"2005-10-21","438":"2005-10-26","471":"2005-09-22","487":"2005-09-22","488":"2005-12-16","521":"2005-09-22","571":"2005-12-07","635":"2005-09-19","647":"2005-09-14","715":"2005-09-07","735":"2005-09-14","764":"2005-12-16","795":"2005-09-22","833":"2005-09-28","853":"2005-10-05","870":"2005-09-14","903":"2005-10-27","951":"2005-10-31","992":"2005-10-21","1066":"2005-11-08","351":"2006-03-22","388":"2006-01-25","411":"2006-03-24","434":"2006-04-26","440":"2006-04-26","458":"2006-03-10","470":"2006-02-27","474":"2006-04-21","479":"2006-04-10","510":"2006-03-24","539":"2006-03-24","547":"2006-05-09","554":"2006-03-01","648":"2006-02-14","682":"2006-01-21","691":"2006-05-10","728":"2006-02-01","808":"2006-03-29","837":"2005-12-28","840":"2006-01-25","365":"2006-05-24","367":"2006-08-08","423":"2006-08-23","433":"2006-06-09","441":"2006-08-23","452":"2006-08-23","453":"2006-07-26","457":"2006-06-27","462":"2006-05-30","551":"2006-08-23","580":"2006-08-08","595":"2006-08-02","604":"2006-05-24","609":"2006-07-26","610":"2006-07-26","611":"2006-06-21","642":"2006-07-26","710":"2006-05-29","717":"2006-05-24","856":"2006-07-12","355":"2006-10-24","395":"2006-09-21","398":"2006-11-22","408":"2006-10-11","424":"2006-10-11","451":"2006-10-25","506":"2006-10-24","553":"2006-08-29","598":"2006-09-21","602":"2006-08-23","662":"2006-10-25","746":"2006-11-10","799":"2006-08-30","809":"2006-11-15","818":"2006-09-06","865":"2006-10-25","925":"2006-08-28","952":"2006-11-01","1041":"2006-08-29","1053":"2006-10-31","22":"2007-01-24","403":"2006-12-05","425":"2007-01-10","442":"2007-01-10","486":"2007-03-05","489":"2006-12-20","508":"2007-02-21","549":"2007-01-24","552":"2007-01-24","567":"2007-03-12","650":"2007-01-24","678":"2006-11-22","699":"2007-04-04","701":"2007-02-21","730":"2007-01-24","734":"2007-01-11","742":"2007-03-23","788":"2006-11-29","841":"2006-11-29","953":"2007-02-21","358":"2007-05-23","387":"2007-04-30","495":"2007-05-02","526":"2007-04-23","556":"2007-04-09","564":"2007-05-23","581":"2007-04-16","590":"2007-05-23","593":"2007-04-20","601":"2007-04-30","634":"2007-05-11","651":"2007-05-30","681":"2007-05-23","694":"2007-04-25","801":"2007-05-29","847":"2007-04-25","848":"2007-05-23","989":"2007-05-27","1042":"2007-06-04","1054":"2007-04-25","354":"2007-07-25","404":"2007-06-06","426":"2007-09-10","430":"2007-06-11","447":"2007-08-27","460":"2007-09-04","472":"2007-07-06","501":"2007-08-31","576":"2007-07-25","633":"2007-06-20","644":"2007-06-26","646":"2007-06-15","679":"2007-06-05","722":"2007-07-25","796":"2007-08-22","810":"2007-06-23","834":"2007-06-16","857":"2007-08-22","877":"2007-09-19","881":"2007-07-25","418":"2008-01-21","476":"2007-10-01","477":"2007-10-22","478":"2007-10-31","481":"2007-10-24","490":"2007-12-19","522":"2007-11-21","557":"2007-11-26","637":"2007-11-19","638":"2007-11-19","639":"2008-01-23","649":"2008-01-23","652":"2007-10-24","692":"2007-11-02","752":"2007-10-30","753":"2007-10-02","806":"2007-10-24","854":"2007-09-26","954":"2007-09-27","955":"2007-10-24","379":"2008-01-28","421":"2008-04-22","449":"2008-04-23","466":"2008-05-09","480":"2008-05-26","482":"2008-05-20","499":"2008-05-21","505":"2008-01-23","511":"2008-04-30","540":"2008-02-20","543":"2008-02-20","573":"2008-02-20","605":"2008-05-12","714":"2008-01-28","718":"2008-04-23","729":"2008-03-26","813":"2008-05-21","858":"2008-03-19","871":"2008-04-09","1125":"2008-02-22","25":"2008-08-20","70":"2008-06-10","352":"2008-06-06","353":"2008-08-27","399":"2008-07-09","428":"2008-07-23","435":"2008-07-04","500":"2008-08-22","544":"2008-06-04","545":"2008-09-02","599":"2008-08-18","603":"2008-06-25","716":"2008-05-28","723":"2008-09-10","747":"2008-06-23","793":"2008-08-20","838":"2008-08-26","842":"2008-07-15","859":"2008-09-10","1067":"2008-06-17","62":"2008-10-28","356":"2008-10-10","382":"2008-10-22","420":"2008-10-14","427":"2008-09-30","432":"2008-11-07","439":"2008-10-10","446":"2008-11-03","448":"2008-09-12","465":"2008-09-26","467":"2008-10-15","468":"2008-10-21","531":"2008-09-24","561":"2008-09-15","591":"2008-09-19","643":"2008-09-24","731":"2008-09-17","736":"2008-09-30","926":"2008-10-14","1008":"2008-09-27","258":"2009-02-16","282":"2009-02-20","313":"2009-01-13","336":"2009-01-26","339":"2009-01-23","340":"2009-01-20","342":"2009-01-31","346":"2009-02-15","347":"2009-01-21","380":"2009-01-15","400":"2008-11-24","422":"2008-11-11","437":"2008-12-10","475":"2008-11-18","496":"2008-12-24","498":"2008-11-26","597":"2008-12-03","683":"2008-11-19","802":"2008-11-19","886":"2008-11-23","115":"2009-04-17","203":"2009-02-24","298":"2009-03-25","304":"2009-04-17","309":"2009-02-23","312":"2009-03-04","314":"2009-03-25","315":"2009-03-25","316":"2009-03-24","317":"2009-03-25","320":"2009-04-17","322":"2009-03-05","329":"2009-03-23","330":"2009-02-27","335":"2009-04-05","337":"2009-03-03","338":"2009-04-07","343":"2009-03-23","345":"2009-02-25","407":"2009-03-24","156":"2009-05-28","163":"2009-05-22","243":"2009-06-02","291":"2009-04-22","294":"2009-05-22","296":"2009-06-02","297":"2009-06-05","303":"2009-05-26","308":"2009-05-20","323":"2009-04-23","324":"2009-05-27","325":"2009-05-20","331":"2009-05-19","332":"2009-05-20","333":"2009-05-25","334":"2009-04-28","341":"2009-04-22","381":"2009-04-21","401":"2009-04-20","406":"2009-05-15","158":"2009-07-03","254":"2009-07-03","256":"2009-07-07","275":"2009-06-30","288":"2009-07-06","292":"2009-06-15","293":"2009-07-03","295":"2009-06-09","299":"2009-06-09","300":"2009-07-22","301":"2009-06-05","302":"2009-07-14","305":"2009-06-24","306":"2009-07-22","307":"2009-07-24","318":"2009-06-23","319":"2009-06-24","321":"2009-08-10","361":"2009-06-30","645":"2009-06-16","96":"2009-09-29","152":"2009-08-28","167":"2009-09-25","246":"2009-10-06","260":"2009-09-21","263":"2009-09-08","266":"2009-09-07","281":"2009-09-15","283":"2009-09-21","284":"2009-09-16","285":"2009-09-22","286":"2009-09-15","287":"2009-09-09","289":"2009-08-21","290":"2009-08-26","326":"2009-09-09","364":"2009-09-11","405":"2009-09-29","409":"2009-10-07","412":"2009-09-14","79":"2009-11-09","112":"2009-10-13","119":"2009-11-10","126":"2009-10-27","134":"2009-10-21","140":"2009-11-07","269":"2009-11-07","327":"2009-11-03","328":"2009-11-25","348":"2009-11-06","349":"2009-10-26","350":"2009-12-07","359":"2009-12-15","360":"2009-10-30","362":"2009-11-13","363":"2009-10-14","369":"2009-10-26","370":"2009-12-16","394":"2009-11-17","402":"2009-11-25","378":"2009-12-16","491":"2010-01-22","492":"2010-02-01","493":"2010-01-25","494":"2010-01-26","503":"2010-01-25","504":"2010-01-25","532":"2010-02-01","533":"2010-02-01","534":"2010-02-17","535":"2010-02-09","536":"2010-02-01","537":"2010-02-05","538":"2010-01-20","621":"2010-02-05","624":"2010-02-23","626":"2010-02-25","654":"2010-01-27","668":"2010-02-24","670":"2010-03-08","620":"2010-03-23","622":"2010-03-19","623":"2010-03-19","625":"2010-03-09","627":"2010-03-10","640":"2010-03-31","641":"2010-03-31","653":"2010-03-23","665":"2010-03-19","666":"2010-04-27","667":"2010-04-28","669":"2010-03-26","672":"2010-04-12","704":"2010-03-22","705":"2010-04-21","707":"2010-04-02","770":"2010-04-28","820":"2010-03-15","822":"2010-04-20","967":"2010-04-19","663":"2010-05-17","664":"2010-05-11","671":"2010-05-05","706":"2010-05-19","768":"2010-05-17","789":"2010-05-14","821":"2010-06-22","823":"2010-06-08","824":"2010-06-23","825":"2010-06-23","826":"2010-07-15","827":"2010-06-23","887":"2010-08-11","888":"2010-08-05","890":"2010-06-04","891":"2010-07-27","910":"2010-08-03","911":"2010-06-23","912":"2010-07-05","979":"2010-05-03","889":"2010-08-16","904":"2010-08-30","906":"2010-10-04","907":"2010-09-14","908":"2010-09-24","909":"2010-08-25","913":"2010-08-30","914":"2010-09-07","964":"2010-09-20","965":"2010-10-27","966":"2010-09-30","968":"2010-09-17","970":"2010-10-25","971":"2010-10-04","972":"2010-09-14","973":"2010-10-12","977":"2010-10-13","978":"2010-09-14","980":"2010-09-28","1015":"2010-09-27","974":"2010-11-01","975":"2010-11-27","976":"2010-12-06","990":"2010-12-21","1010":"2010-11-15","1011":"2010-12-06","1012":"2010-11-08","1013":"2010-12-06","1016":"2011-01-26","1017":"2011-01-12","1018":"2011-01-21","1019":"2011-01-24","1020":"2011-01-21","1021":"2011-02-04","1022":"2011-02-15","1025":"2011-02-15","1026":"2011-02-23","1027":"2011-03-08","1076":"2011-02-28","1079":"2011-01-31","1028":"2011-03-09","1029":"2011-03-16","1030":"2011-03-30","1031":"2011-04-15","1069":"2011-03-28","1070":"2011-03-31","1071":"2011-05-18","1072":"2011-04-07","1073":"2011-05-02","1074":"2011-03-25","1075":"2011-04-30","1077":"2011-03-29","1078":"2011-03-31","1080":"2011-05-03","1084":"2011-05-30","1086":"2011-04-19","1088":"2011-06-06","1089":"2011-06-21","1100":"2011-06-20","1111":"2011-05-31","1087":"2011-06-22","1091":"2011-07-31","1093":"2011-06-21","1094":"2011-08-23","1102":"2011-08-24","1105":"2011-09-26","1107":"2011-10-12","1108":"2011-09-20","1109":"2011-08-29","1112":"2011-10-05","1114":"2011-08-23","1115":"2011-09-23","1116":"2011-10-04","1117":"2011-09-26","1120":"2011-09-26","1122":"2011-09-30","1123":"2011-08-31","1124":"2011-08-29","1127":"2011-10-14","1129":"2011-09-26","1110":"2011-10-18","1113":"2011-11-01","1118":"2011-11-01","1119":"2011-11-01","1126":"2011-10-31","1128":"2011-12-05","1130":"2011-10-17","1134":"2011-11-07","1135":"2011-11-07","1138":"2011-12-13","1139":"2011-11-21","1142":"2011-11-21","1143":"2011-10-17","1148":"2011-11-21","1149":"2012-01-25","1158":"2012-01-21","1162":"2012-01-30","1165":"2012-01-24","1199":"2012-01-18","1415":"2011-11-24","1152":"2012-02-14","1159":"2012-03-07","1160":"2012-03-30","1161":"2012-02-27","1163":"2012-03-26","1166":"2012-03-26","1167":"2012-04-09","1168":"2012-03-26","1169":"2012-04-10","1174":"2012-03-09","1179":"2012-05-04","1180":"2012-04-10","1182":"2012-04-27","1183":"2012-04-17","1184":"2012-03-21","1187":"2012-02-27","1192":"2012-02-29","1198":"2012-02-13","1208":"2012-02-13","1210":"2012-05-12","1171":"2012-06-05","1172":"2012-06-19","1181":"2012-08-22","1185":"2012-08-18","1186":"2012-08-24","1190":"2012-09-10","1191":"2012-08-18","1193":"2012-05-23","1196":"2012-06-20","1200":"2012-09-26","1201":"2012-08-27","1202":"2012-08-20","1204":"2012-09-24","1207":"2012-05-22","1211":"2012-07-30","1215":"2012-09-17","1228":"2012-10-02","1233":"2012-05-22","1236":"2012-08-08","1238":"2012-08-31","1188":"2012-10-10","1194":"2012-11-05","1195":"2012-10-29","1197":"2012-10-13","1203":"2012-10-09","1205":"2012-10-30","1206":"2012-11-27","1209":"2012-10-23","1212":"2012-10-22","1213":"2012-10-19","1214":"2012-11-17","1216":"2012-10-31","1218":"2012-10-29","1229":"2012-10-29","1234":"2012-12-15","1240":"2013-01-22","1241":"2013-01-28","1242":"2013-01-15","1250":"2013-02-12","1301":"2013-02-25","1247":"2013-02-26","1248":"2013-02-25","1251":"2013-03-04","1252":"2013-02-27","1262":"2013-04-24","1263":"2013-04-30","1264":"2013-04-16","1265":"2013-04-09","1267":"2013-03-25","1268":"2013-03-27","1269":"2013-03-26","1270":"2013-03-29","1280":"2013-06-03","1283":"2013-03-26","1284":"2013-05-20","1285":"2013-05-20","1286":"2013-06-04","1302":"2013-05-28","1329":"2013-05-01","1364":"2013-05-15","1278":"2013-06-17","1279":"2013-06-11","1281":"2013-06-17","1300":"2013-06-17","1303":"2013-08-14","1304":"2013-06-25","1305":"2013-07-01","1320":"2013-08-26","1322":"2013-09-24","1323":"2013-08-26","1325":"2013-08-06","1326":"2013-08-29","1327":"2013-11-14","1330":"2013-10-15","1331":"2013-10-21","1337":"2013-06-13","1349":"2013-09-10","1351":"2013-11-21","1353":"2013-11-04","1362":"2013-11-04","1350":"2013-12-02","1361":"2013-12-13","1363":"2013-12-03","1365":"2013-11-25","1379":"2014-01-24","1380":"2014-02-28","1381":"2013-11-25","1383":"2014-01-27","1384":"2014-04-01","1398":"2014-04-08","1399":"2014-04-04","1400":"2014-04-21","1403":"2014-02-24","1404":"2014-04-14","1413":"2014-01-03","1421":"2014-03-27","1422":"2014-05-15","1426":"2014-03-01","1427":"2014-04-21","1439":"2014-02-26","1412":"2014-05-21","1443":"2015-01-14","1444":"2021-06-18","1445":"2026-01-23","1447":"2023-03-10"};
function slugify(t){return String(t||"").toLowerCase().replace(/[^a-z0-9]+/g,"-").replace(/^-+|-+$/g,"")||"review";}

function publicShape(r) {
  return {
    idx: r.idx,
    artist: r.artist,
    album: r.album,
    year: r.year,
    date: r.release_date || "",
    label: r.label,
    score: r.score,
    initial: r.initial,
    artwork: r.artwork,
    body: r.body,
    postId: r.id,
    slug: r.slug || SLUGS[r.id] || slugify(r.artist + " " + r.album) + "-" + r.id,
  };
}

function adminShape(r, withBody) {
  const out = {
    id: r.id,
    postId: r.id,
    idx: r.idx,
    artist: r.artist,
    album: r.album,
    year: r.year,
    date: r.release_date || "",
    label: r.label,
    score: r.score,
    initial: r.initial,
    artwork: r.artwork,
    status: r.status,
    slug: r.slug || SLUGS[r.id] || slugify(r.artist + " " + r.album) + "-" + r.id,
    updated_at: r.updated_at,
  };
  if (withBody) out.body = r.body;
  return out;
}

// Returns { value } or { error }.
function normalizeReview(input) {
  if (!input || typeof input !== "object") return { error: "JSON body required" };
  const artist = String(input.artist || "").trim();
  const album = String(input.album || "").trim();
  if (!artist) return { error: "artist is required" };
  if (!album) return { error: "album is required" };
  if (artist.length > 200 || album.length > 300) return { error: "artist/album too long" };

  let year = input.year;
  if (year === "" || year == null) year = null;
  else {
    year = Number(year);
    if (!Number.isInteger(year) || year < 1900 || year > 2100) {
      return { error: "year must be an integer between 1900 and 2100" };
    }
  }

  let date = String(input.date || input.release_date || "").trim();
  if (date && !/^\d{4}-\d{2}(-\d{2})?$/.test(date)) return { error: "date must be YYYY-MM or YYYY-MM-DD" };
  if (date && year == null) year = Number(date.slice(0, 4));

  let score = input.score;
  if (score === "" || score == null) score = null;
  else {
    score = Number(score);
    if (!Number.isFinite(score) || score < 0 || score > 100) {
      return { error: "score must be between 0 and 100" };
    }
    score = Math.round(score);
  }

  const status = input.status === "publish" ? "publish" : "draft";
  if (status === "publish") {
    // The public page sorts/averages numeric scores and years; a published
    // review without them would break ordering and statistics.
    if (score == null) return { error: "score is required to publish" };
    if (year == null) return { error: "year is required to publish" };
  }

  let initial = String(input.initial || "").trim();
  if (!initial) initial = autoInitial(artist);
  if (initial.length > 12) return { error: "initial too long" };

  const artwork = String(input.artwork || "").trim();
  if (artwork.length > 255 || /[<>"'\s]/.test(artwork) || artwork.includes("..")) {
    return { error: "artwork must be a plain filename or upload:<name>" };
  }

  const label = String(input.label || "").trim().slice(0, 200);
  let slug = String(input.slug || "").trim().toLowerCase();
  if (slug && !/^[a-z0-9][a-z0-9_-]{0,119}$/.test(slug)) {
    return { error: "slug must be lowercase letters, digits, - or _" };
  }
  const body = String(input.body || "");
  if (body.length > 200000) return { error: "body too long" };

  return { value: { artist, album, year, date, label, score, initial, artwork, body, status, slug } };
}

/* ------------------------------------------------------------------ */
/* public API                                                          */
/* ------------------------------------------------------------------ */

async function publicReviews(env, request) {
  await ensureDb(env, request);
  const { results } = await env.DB.prepare(
    `SELECT id, idx, artist, album, year, release_date, label, score, initial, artwork, body, slug
       FROM reviews WHERE status = 'publish' ORDER BY idx ASC`
  ).all();
  return json(results.map(publicShape), 200, {
    "cache-control": "public, max-age=30",
  });
}

async function serveJacket(env, request, name) {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) || name.includes("..")) {
    return fail(400, "bad jacket name");
  }
  await ensureDb(env, request);
  const row = await env.DB.prepare(
    "SELECT content_type, data FROM jackets WHERE name = ?"
  ).bind(name).first();
  if (!row) return fail(404, "jacket not found");
  const bytes = row.data instanceof ArrayBuffer ? row.data
    : Array.isArray(row.data) ? new Uint8Array(row.data)
    : row.data;
  return new Response(bytes, {
    headers: {
      "content-type": row.content_type,
      "cache-control": "public, max-age=31536000, immutable",
    },
  });
}

/* ------------------------------------------------------------------ */
/* admin API                                                           */
/* ------------------------------------------------------------------ */

async function adminList(env, request, url) {
  await ensureDb(env, request);
  const q = (url.searchParams.get("q") || "").trim();
  const status = url.searchParams.get("status") || "";
  const where = [];
  const binds = [];
  if (status === "publish" || status === "draft") {
    where.push("status = ?");
    binds.push(status);
  }
  if (q) {
    where.push("(artist LIKE ? OR album LIKE ? OR label LIKE ?)");
    const like = "%" + q.replace(/[%_]/g, "") + "%";
    binds.push(like, like, like);
  }
  const sql =
    `SELECT id, idx, artist, album, year, release_date, label, score, initial, artwork, status, slug, updated_at
       FROM reviews` +
    (where.length ? " WHERE " + where.join(" AND ") : "") +
    " ORDER BY idx ASC LIMIT 2000";
  const { results } = await env.DB.prepare(sql).bind(...binds).all();
  return json({ reviews: results.map((r) => adminShape(r, false)) });
}

async function adminGet(env, request, id) {
  await ensureDb(env, request);
  const row = await env.DB.prepare("SELECT * FROM reviews WHERE id = ?").bind(id).first();
  if (!row) return fail(404, "review not found");
  return json({ review: adminShape(row, true) });
}


async function slugTaken(env, slug, exceptId) {
  if (!slug) return false;
  for (const [id, v] of Object.entries(SLUGS)) {
    if (v === slug && Number(id) !== exceptId) {
      const row = await env.DB.prepare("SELECT slug FROM reviews WHERE id = ?").bind(Number(id)).first();
      if (!row || !row.slug) return true;
    }
  }
  const row = await env.DB.prepare("SELECT id FROM reviews WHERE slug = ? AND id != ?").bind(slug, exceptId || -1).first();
  return !!row;
}

async function adminCreate(env, request) {
  await ensureDb(env, request);
  const { value, error } = normalizeReview(await request.json().catch(() => null));
  if (error) return fail(400, error);
  if (await slugTaken(env, value.slug, null)) return fail(400, "slug already in use");
  const now = new Date().toISOString();
  for (let attempt = 0; attempt < 3; attempt++) {
    const row = await env.DB.prepare(
      "SELECT COALESCE(MAX(id), 0) + 1 AS id, COALESCE(MAX(idx), -1) + 1 AS idx FROM reviews"
    ).first();
    try {
      await env.DB.prepare(
        `INSERT INTO reviews
           (id, idx, artist, album, year, release_date, label, score, initial, artwork, body, status, slug, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(row.id, row.idx, value.artist, value.album, value.year, value.date, value.label,
             value.score, value.initial, value.artwork, value.body, value.status, value.slug, now).run();
      return adminGet(env, request, row.id);
    } catch (e) {
      if (!/UNIQUE|PRIMARY KEY/i.test(String(e && e.message))) throw e;
    }
  }
  return fail(409, "could not allocate a new id");
}

async function adminUpdate(env, request, id) {
  await ensureDb(env, request);
  const existing = await env.DB.prepare("SELECT id FROM reviews WHERE id = ?").bind(id).first();
  if (!existing) return fail(404, "review not found");
  const { value, error } = normalizeReview(await request.json().catch(() => null));
  if (error) return fail(400, error);
  if (await slugTaken(env, value.slug, id)) return fail(400, "slug already in use");
  await env.DB.prepare(
    `UPDATE reviews SET artist = ?, album = ?, year = ?, release_date = ?, label = ?, score = ?,
       initial = ?, artwork = ?, body = ?, status = ?, slug = ?, updated_at = ?
     WHERE id = ?`
  ).bind(value.artist, value.album, value.year, value.date, value.label, value.score,
         value.initial, value.artwork, value.body, value.status, value.slug,
         new Date().toISOString(), id).run();
  return adminGet(env, request, id);
}

async function adminDelete(env, request, id) {
  await ensureDb(env, request);
  const res = await env.DB.prepare("DELETE FROM reviews WHERE id = ?").bind(id).run();
  const changed = res && res.meta ? res.meta.changes : 0;
  if (!changed) return fail(404, "review not found");
  // Note: an uploaded jacket blob, if any, is left in the jackets table.
  return json({ deleted: id });
}

function looksLikeImage(bytes, contentType) {
  const b = bytes;
  switch (contentType) {
    case "image/jpeg": return b[0] === 0xff && b[1] === 0xd8;
    case "image/png":
      return b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47;
    case "image/gif":
      return b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38;
    case "image/webp":
      return b.length > 12 &&
        String.fromCharCode(b[0], b[1], b[2], b[3]) === "RIFF" &&
        String.fromCharCode(b[8], b[9], b[10], b[11]) === "WEBP";
    case "image/avif":
      return b.length > 12 &&
        String.fromCharCode(b[4], b[5], b[6], b[7]) === "ftyp";
    default: return false;
  }
}

// Validate + decode a jacket payload { filename, contentType, dataBase64 }.
// Returns { name, contentType, bytes } or { status, error }.
function decodeJacket(input) {
  if (!input || typeof input !== "object") {
    return { status: 400, error: "jacket object required" };
  }
  const contentType = String(input.contentType || "").toLowerCase();
  const ext = IMAGE_TYPES[contentType];
  if (!ext) return { status: 400, error: "contentType must be jpeg/png/webp/gif/avif" };

  let b64 = String(input.dataBase64 || "");
  const comma = b64.indexOf(",");
  if (b64.startsWith("data:") && comma !== -1) b64 = b64.slice(comma + 1);
  b64 = b64.replace(/\s/g, "");
  if (!b64) return { status: 400, error: "dataBase64 is required" };
  if (b64.length > Math.ceil(MAX_JACKET_BYTES / 3) * 4 + 4) {
    return { status: 413, error: "jacket image must be <= 2MB" };
  }
  let bytes;
  try {
    const bin = atob(b64);
    bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  } catch (e) {
    return { status: 400, error: "dataBase64 is not valid base64" };
  }
  if (bytes.length > MAX_JACKET_BYTES) {
    return { status: 413, error: "jacket image must be <= 2MB" };
  }
  if (!looksLikeImage(bytes, contentType)) {
    return { status: 400, error: "file content does not match contentType" };
  }

  const base = String(input.filename || "jacket")
    .replace(/\.[^.]*$/, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60) || "jacket";
  const name =
    base + "-" + Date.now().toString(36) +
    Math.random().toString(36).slice(2, 8) + "." + ext;
  return { name, contentType, bytes };
}

async function insertJacket(env, jacket) {
  await env.DB.prepare(
    "INSERT INTO jackets (name, content_type, data, created_at) VALUES (?, ?, ?, ?)"
  ).bind(jacket.name, jacket.contentType, jacket.bytes.buffer,
         new Date().toISOString()).run();
}

async function adminUploadJacket(env, request) {
  await ensureDb(env, request);
  const input = await request.json().catch(() => null);
  if (!input) return fail(400, "JSON body required");
  const jacket = decodeJacket(input);
  if (jacket.error) return fail(jacket.status, jacket.error);
  await insertJacket(env, jacket);
  return json({
    name: jacket.name,
    artwork: "upload:" + jacket.name,
    url: "/api/jackets/" + jacket.name,
    size: jacket.bytes.length,
  }, 201);
}

/* ------------------------------------------------------------------ */
/* agent API: draft-only create for Muse (Bearer AGENT_SECRET)         */
/*                                                                     */
/* Deliberately minimal: create a draft (optionally with a jacket)     */
/* and nothing else. No publish, edit, delete, or read endpoints, so   */
/* a leaked secret can only spam drafts. Fail-closed: 401 when         */
/* AGENT_SECRET is unset/short or the Bearer token does not match.     */
/* ------------------------------------------------------------------ */

function agentAuthorized(env, request) {
  const secret = String(env.AGENT_SECRET || "");
  if (secret.length < 16) return false;
  const header = request.headers.get("authorization") || "";
  const m = header.match(/^Bearer\s+(.+)$/i);
  if (!m) return false;
  const given = m[1].trim();
  // Constant-time-ish compare (lengths first, then XOR accumulate).
  if (given.length !== secret.length) return false;
  let diff = 0;
  for (let i = 0; i < secret.length; i++) {
    diff |= given.charCodeAt(i) ^ secret.charCodeAt(i);
  }
  return diff === 0;
}

async function agentCreateDraft(env, request) {
  if (!agentAuthorized(env, request)) return fail(401, "unauthorized");
  if (request.method !== "POST") return fail(405, "method not allowed");
  const input = await request.json().catch(() => null);
  if (!input) return fail(400, "JSON body required");

  // Status is always draft, whatever the caller sends.
  const { value, error } = normalizeReview({ ...input, status: "draft" });
  if (error) return fail(400, error);

  let jacket = null;
  if (input.jacket != null) {
    jacket = decodeJacket(input.jacket);
    if (jacket.error) return fail(jacket.status, jacket.error);
    value.artwork = "upload:" + jacket.name;
  }

  await ensureDb(env, request);
  if (jacket) await insertJacket(env, jacket);

  const now = new Date().toISOString();
  for (let attempt = 0; attempt < 3; attempt++) {
    const row = await env.DB.prepare(
      "SELECT COALESCE(MAX(id), 0) + 1 AS id, COALESCE(MAX(idx), -1) + 1 AS idx FROM reviews"
    ).first();
    try {
      await env.DB.prepare(
        `INSERT INTO reviews
           (id, idx, artist, album, year, release_date, label, score, initial, artwork, body, status, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', ?)`
      ).bind(row.id, row.idx, value.artist, value.album, value.year, value.date, value.label,
             value.score, value.initial, value.artwork, value.body, now).run();
      return json({
        id: row.id,
        slug: slugify(value.artist + " " + value.album) + "-" + row.id,
        status: "draft",
        artwork: value.artwork,
      }, 201);
    } catch (e) {
      if (!/UNIQUE|PRIMARY KEY/i.test(String(e && e.message))) throw e;
    }
  }
  return fail(409, "could not allocate a new id");
}

async function agentUpdateDraft(env, request, id) {
  if (!agentAuthorized(env, request)) return fail(401, "unauthorized");
  if (request.method !== "PUT") return fail(405, "method not allowed");
  const input = await request.json().catch(() => null);
  if (!input) return fail(400, "JSON body required");
  const sets = [];
  const binds = [];
  if (input.body != null) {
    if (typeof input.body !== "string" || input.body.length > 100000) {
      return fail(400, "body must be a string up to 100000 chars");
    }
    sets.push("body = ?");
    binds.push(input.body);
  }
  if (input.score != null) {
    const s = Number(input.score);
    if (!Number.isInteger(s) || s < 0 || s > 100) return fail(400, "score must be 0-100");
    sets.push("score = ?");
    binds.push(s);
  }
  if (input.date != null || input.release_date != null) {
    const dt = String(input.date || input.release_date || "").trim();
    if (dt && !/^\d{4}-\d{2}(-\d{2})?$/.test(dt)) return fail(400, "date must be YYYY-MM or YYYY-MM-DD");
    sets.push("release_date = ?");
    binds.push(dt);
  }
  if (!sets.length) return fail(400, "nothing to update");
  await ensureDb(env, request);
  // Drafts only: a published review can never be touched through here.
  const res = await env.DB.prepare(
    `UPDATE reviews SET ${sets.join(", ")}, updated_at = ? WHERE id = ? AND status = 'draft'`
  ).bind(...binds, new Date().toISOString(), id).run();
  if (!res.meta || res.meta.changes !== 1) return fail(404, "draft not found");
  return json({ id, status: "draft", updated: true });
}

async function adminApi(env, request, url, auth) {
  const path = url.pathname;
  const method = request.method;

  if (path === "/api/admin/me" && method === "GET") {
    return json({ email: auth.email });
  }
  if (path === "/api/admin/reviews") {
    if (method === "GET") return adminList(env, request, url);
    if (method === "POST") return adminCreate(env, request);
    return fail(405, "method not allowed");
  }
  if (path === "/api/admin/jackets" && method === "POST") {
    return adminUploadJacket(env, request);
  }
  const m = path.match(/^\/api\/admin\/reviews\/(\d+)$/);
  if (m) {
    const id = Number(m[1]);
    if (method === "GET") return adminGet(env, request, id);
    if (method === "PUT" || method === "PATCH") return adminUpdate(env, request, id);
    if (method === "DELETE") return adminDelete(env, request, id);
    return fail(405, "method not allowed");
  }
  return fail(404, "not found");
}

/* ------------------------------------------------------------------ */
/* public page injection                                               */
/*                                                                     */
/* The static index.html carries the full review data inline, so the   */
/* page renders instantly (and still works if the API is down). This   */
/* injected script then fetches the live published reviews, replaces   */
/* the global REVIEWS array, and re-renders. It relies on the page's   */
/* globals: REVIEWS, jacketSrc, updateCount, render, renderLatest,     */
/* renderBest, renderArtist, state, alphaSelector, yearSelect,         */
/* LIST_META, esc, initialLabel, PAGE_SIZE, currentList, resultCount,  */
/* loadMoreRow, loadMoreBtn, currentArtist.                            */
/*                                                                     */
/* REVIEWS is rebuilt as a sparse array indexed by each review's idx:  */
/* card clicks look up REVIEWS[idx] and Best-of-the-Year entries store */
/* original indices, so positions must not shift when a review is      */
/* deleted or a draft is published. Array filter/forEach/some skip     */
/* holes, which is exactly what the page code needs.                   */
/* ------------------------------------------------------------------ */

function avalonyxiaInject() {
  var PLACEHOLDER = "data:image/svg+xml;utf8," + encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="120">' +
    '<rect width="120" height="120" fill="#222"/>' +
    '<text x="60" y="72" font-size="44" text-anchor="middle" fill="#888">♪</text></svg>'
  );

  // Uploaded jackets live in D1; artwork "upload:<name>" maps to the API.
  jacketSrc = function (r) {
    var a = (r && r.artwork) || "";
    if (!a) return PLACEHOLDER;
    if (a.indexOf("upload:") === 0) return "/api/jackets/" + encodeURIComponent(a.slice(7));
    if (/^(https?:)?\/\//.test(a) || a.charAt(0) === "/") return a;
    return "/assets/cd_artwork/" + a;
  };

  function realReviews() {
    return REVIEWS.filter(function (r) { return !!r; });
  }

  // Same as the page's updateCount, but the total is live, not hardcoded.
  updateCount = function () {
    var total = currentList.length;
    var shown = Math.min(state.shown, total);
    if (state.mode === "alpha" && !state.q.trim()) {
      resultCount.innerHTML = esc(initialLabel(state.initial)) +
        " のアーティスト <b>" + total + "件</b>（" + shown + "件を表示中）";
    } else if (state.mode === "release" && state.year && !state.q.trim()) {
      resultCount.innerHTML = state.year +
        "年 のレビュー <b>" + total + "件</b>（" + shown + "件を表示中）";
    } else if (state.mode === "release" && state.year) {
      resultCount.innerHTML = state.year +
        "年で <b>" + total + "件</b> が該当（" + shown + "件を表示中）";
    } else {
      resultCount.innerHTML = "全" + realReviews().length +
        "件中 <b>" + total + "件</b> が該当（" + shown + "件を表示中）";
    }
    if (shown < total) {
      loadMoreRow.hidden = false;
      loadMoreBtn.textContent = "さらに" + Math.min(PAGE_SIZE, total - shown) +
        "件表示する（残り" + (total - shown) + "件）";
    } else {
      loadMoreRow.hidden = true;
    }
  };

  function rebuildAlpha() {
    var counts = {};
    REVIEWS.forEach(function (r) { counts[r.initial] = (counts[r.initial] || 0) + 1; });
    alphaSelector.innerHTML = Object.keys(counts).sort().map(function (initial) {
      var letter = initial.charAt(0);
      var label = (initial === "T (THE)") ? "T（THEを含む）" : letter;
      return '<button class="alpha-chip" type="button" data-initial="' + esc(initial) +
        '" aria-pressed="false" aria-label="' + esc(label) + " のアーティスト " +
        counts[initial] + '件"><span class="l">' + esc(letter) +
        '</span><span class="c">' + counts[initial] + "件</span></button>";
    }).join("");
  }

  function rebuildYears() {
    var counts = {};
    REVIEWS.forEach(function (r) { counts[r.year] = (counts[r.year] || 0) + 1; });
    var years = Object.keys(counts).map(Number).sort(function (a, b) { return a - b; });
    yearSelect.innerHTML = '<option value="">すべて（' + realReviews().length + "件）</option>" +
      years.map(function (year) {
        return '<option value="' + year + '">' + year + "年（" + counts[year] + "件）</option>";
      }).join("");
    yearSelect.value = state.year ? String(state.year) : "";
  }

  function rebuildStats() {
    var list = realReviews();
    var scores = list.map(function (r) { return r.score; })
      .filter(function (s) { return typeof s === "number"; });
    if (!scores.length) return;
    var sorted = scores.slice().sort(function (a, b) { return a - b; });
    var sum = scores.reduce(function (a, b) { return a + b; }, 0);
    var mid = Math.floor(sorted.length / 2);
    var median = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
    var summary = [
      ["平均", (sum / scores.length).toFixed(1)],
      ["中央値", median],
      ["最高", sorted[sorted.length - 1]],
      ["最低", sorted[0]],
    ];
    var el = document.getElementById("scoreSummary");
    if (el) el.innerHTML = summary.map(function (pair) {
      return '<div class="score-stat"><span class="k">' + pair[0] +
        '</span><span class="v">' + pair[1] + "</span></div>";
    }).join("");

    var buckets = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
    scores.forEach(function (s) { buckets[s >= 100 ? 10 : Math.floor(s / 10)]++; });
    var maxBucket = Math.max.apply(null, buckets);
    var rows = "";
    for (var i = 10; i >= 0; i--) {
      var label = (i === 10) ? "100点" : (i * 10) + "点台";
      var pct = Math.max(3, Math.round(buckets[i] / maxBucket * 100));
      var share = (buckets[i] / scores.length * 100).toFixed(1);
      rows += '<div class="bar-row' + (buckets[i] === maxBucket ? " big" : "") +
        '"><span class="letter">' + label + '</span><span class="bar-track">' +
        '<span class="bar-fill" style="display:block;width:' + pct + '%"></span></span>' +
        '<span class="count"><b>' + buckets[i] + '</b>件 <span class="share">' +
        share + "%</span></span></div>";
    }
    el = document.getElementById("scoreBars");
    if (el) el.innerHTML = rows;

    var counts = {};
    list.forEach(function (r) { counts[r.initial] = (counts[r.initial] || 0) + 1; });
    var pairs = Object.keys(counts).map(function (k) { return [k, counts[k]]; });
    pairs.sort(function (a, b) { return b[1] - a[1] || a[0].localeCompare(b[0]); });
    var max = pairs[0][1];
    el = document.getElementById("bars");
    if (el) el.innerHTML = pairs.map(function (pair) {
      var pct = Math.max(3, Math.round(pair[1] / max * 100));
      return '<div class="bar-row' + (pair[1] >= 90 ? " big" : "") +
        '"><span class="letter">' + esc(pair[0]) + '</span><span class="bar-track">' +
        '<span class="bar-fill" style="display:block;width:' + pct + '%"></span></span>' +
        '<span class="count"><b>' + pair[1] + "</b>件</span></div>";
    }).join("");
  }

  function updateCountsText(n) {
    Object.keys(LIST_META).forEach(function (k) {
      LIST_META[k].lead = LIST_META[k].lead.replace(/全\d+件/g, "全" + n + "件");
    });
    var lead = document.getElementById("listLead");
    if (lead && LIST_META[state.mode]) lead.textContent = LIST_META[state.mode].lead;
    var group = document.querySelector(".drawer-group");
    if (group) group.textContent = group.textContent.replace(/全\d+件/, "全" + n + "件");
    var btn = document.querySelector('#latest [data-view="posted"]');
    if (btn) btn.textContent = btn.textContent.replace(/全\d+件/, "全" + n + "件");
    var label = document.querySelector(".search-row .field");
    if (label && label.firstChild) {
      label.firstChild.textContent =
        label.firstChild.textContent.replace(/全\d+件/, "全" + n + "件");
    }
    var statsLead = document.querySelector("#archive .sec-lead");
    if (statsLead) statsLead.textContent =
      statsLead.textContent.replace(/全\d+件/, "全" + n + "件");
  }


  /* ---------- per-review permalinks: /r/<slug> ---------- */
  var SLUG_BY_ID = {"464":"caravan-3rd","509":"ufo-3rd","630":"scorpions-03rd","631":"scorpions-04th","632":"scorpions-05th","702":"pink_floyd-08th","956":"rainbow-2nd","957":"rainbow-2nd_os","958":"rainbow-3rd","993":"queen-01st","994":"queen-02nd","995":"queen-03rd","996":"queen-04th","997":"queen-05th","998":"queen-06th","1055":"judas_priest-03rd","1056":"judas_priest-04th","507":"praying_mantis-1st","555":"msg-1st","606":"loudness-3rd","693":"black_sabbath-9th","759":"electric_sun-1st","760":"electric_sun-2nd","915":"iron_maiden-01st","916":"iron_maiden-03rd","959":"rainbow-4th","960":"rainbow-5th","961":"rainbow-6th","999":"queen-07th","1000":"queen-08th","1001":"queen-09th","1002":"queen-10th","1043":"manowar-01st","1057":"judas_priest-05th","1058":"judas_priest-05th_live","1059":"judas_priest-06th","1060":"judas_priest-08th","368":"europe-3rd","572":"alcatrazz-1st","684":"dio-1st","685":"dio-2nd","686":"dio-3rd","761":"electric_sun-3rd","772":"pretty_maids-00th","773":"pretty_maids-01st","917":"iron_maiden-04th","918":"iron_maiden-05th","938":"yngwie-03rd","939":"yngwie-01st","962":"rainbow-7th","981":"megadeth-01st","1003":"queen-11th","1004":"queen-12th","1044":"manowar-02nd","1045":"manowar-03rd","1046":"manowar-04th","1061":"judas_priest-09th","366":"slayer-03rd","413":"x_japan-1st","485":"stryper-3rd","530":"tony_macalpine-2nd","687":"dio-4th","774":"pretty_maids-02nd","797":"blind_guardian-1st","807":"queensryche-03rd","882":"guns_n_roses-1st","919":"iron_maiden-06th","920":"iron_maiden-07th","937":"yngwie-04th","940":"helloween-01st","941":"helloween-02nd","982":"megadeth-02nd","983":"megadeth-03rd","1047":"manowar-05th","1048":"manowar-06th","1062":"judas_priest-11th","1150":"talk_of_the_town_1st","357":"riot-6th","414":"x_japan-2nd","473":"marty_friedman-1st","514":"gammaray-01st","569":"aina-3rd","607":"loudness-8th","688":"dio-5th","741":"pink_cream69-01st","775":"pretty_maids-03rd","776":"pretty_maids-04ep","893":"stratovarius-01st","921":"iron_maiden-08th","936":"yngwie-05th","942":"helloween-03rd","984":"megadeth-04th","991":"alien-1st","1005":"queen-13th","1006":"queen-14th","1032":"dream_theater-01st","1063":"judas_priest-12th","415":"x_japan-3rd","454":"warrant-3rd","459":"chroming_rose-1st","515":"gammaray-02nd","616":"fair_warning-1st","756":"robby_valentine-1st","777":"pretty_maids-04th","778":"pretty_maids-05ep","798":"blind_guardian-4th","860":"angra-1st","883":"guns_n_roses-2nd","884":"guns_n_roses-3rd","894":"stratovarius-02nd","922":"iron_maiden-09th","935":"yngwie-06th","943":"helloween-04th","944":"helloween-05th","985":"megadeth-05th","1033":"dream_theater-02nd","1049":"manowar-07th","390":"emperor-1st","416":"x_japan-aol","443":"glenn_hughes-4th","516":"gammaray-03rd","689":"dio-6th","703":"pink_floyd-14th","757":"robby_valentine-2nd","779":"pretty_maids-05th","780":"pretty_maids-06th","814":"zeno-1st","815":"zeno-1st_logy","885":"guns_n_roses-3rd_sftd","895":"stratovarius-03rd","896":"stratovarius-04th","934":"yngwie-07th","945":"helloween-06th","986":"megadeth-06th","1034":"dream_theater-03rd","1273":"thomas_vikstrom-1st","1418":"fortune-1st","7":"uli_jon_roth-1996_pttsl","417":"x_japan-4th","517":"gammaray-04th","577":"amorphis-02nd","614":"fair_warning-3rd","615":"fair_warning-2nd","628":"dark_tranquillity-2nd","690":"dio-7th","758":"robby_valentine-3rd","781":"pretty_maids-06th_live","839":"blackmores_night-1st","861":"angra-2nd","897":"stratovarius-05th","932":"yngwie-08th_inspi","933":"yngwie-08th","946":"helloween-07th","963":"rainbow-8th","1007":"queen-15th","1050":"manowar-08th","1306":"brazen_abbot-1st","391":"emperor-2nd","455":"winter_rose-1st","518":"gammaray-05th","584":"armageddon-1st","585":"artension-2nd","655":"rhapsody-1st","673":"kamelot-3rd","711":"andi_deris-1st","782":"pretty_maids-07th","816":"zeno-2nd","849":"primal_fear-01st","866":"children_of_bodom-1st","873":"arch_enemy-2nd","878":"symphony_x-4th","898":"stratovarius-06th","930":"yngwie-09th_mille","931":"yngwie-09th","947":"helloween-08th","987":"megadeth-07th","1035":"dream_theater-04th","389":"naglfar-2nd","392":"emperor-3rd","502":"dc_cooper-1st","519":"gammaray-06th","523":"freedom_call-1st","562":"sinergy-1st","656":"rhapsody-2nd","674":"kamelot-4th","724":"labyrinth-2nd","727":"in_flames-04th","783":"pretty_maids-08th","784":"pretty_maids-07th_best","790":"slipknot-1st","829":"nocturnal_rites-03rd","850":"primal_fear-02nd","862":"angra-3rd","867":"children_of_bodom-2nd","874":"arch_enemy-3rd","899":"stratovarius-07th","1292":"silent_memorial-1st","410":"sex_machineguns-2nd","586":"at_vance-2nd","612":"fair_warning-4th","613":"fair_warning-3th_ep","619":"halford-1st","657":"rhapsody-3rd","700":"pain_of_salvation-3rd","708":"luca_turilli-1st","712":"andi_deris-2nd","732":"silent_force-1st","755":"vision_divine-1st","786":"pretty_maids-09th","830":"nocturnal_rites-04th","843":"sonata_arctica-1st","879":"symphony_x-5th","900":"stratovarius-08th","923":"iron_maiden-12th","929":"yngwie-10th","948":"helloween-09th","1036":"dream_theater-05th","383":"dimmu_borgir-5th","393":"emperor-4th","431":"jessica_andrews-2nd","469":"millenium-3rd","520":"gammaray-07th","524":"freedom_call-2nd","574":"allegro-1st","578":"andromeda-1st","587":"athena-3rd","618":"halford-1st_live","636":"avantasia-1st","675":"kamelot-5th","695":"lost_horizon-1st","762":"adagio-1st","791":"slipknot-2nd","844":"sonata_arctica-2nd","851":"primal_fear-03rd","868":"children_of_bodom-3rd","875":"arch_enemy-4th","1064":"judas_priest-14th","397":"heavenly-2nd","463":"cryonic_temple-1st","483":"timo_tolkki-2nd","525":"freedom_call-3rd","617":"halford-2nd","658":"rhapsody-4th_1","659":"rhapsody-4th_2","713":"norther-1st","737":"time_requiem-1st","743":"dreamtale-1st","765":"axenstar-1st","787":"pretty_maids-10th","803":"shaman-01st","811":"dreamtide-01st","831":"nocturnal_rites-05th","863":"angra-4th","928":"yngwie-12th","1037":"dream_theater-06th","1051":"manowar-09th","1052":"manowar-09th_1_mcd","565":"supared-1st","676":"kamelot-6th","696":"lost_horizon-2nd","697":"masterplan-1st","709":"luca_turilli-2nd","719":"onmyoza-04th","725":"labyrinth-4th","739":"twilightning-1st","749":"dionysus-1st","763":"adagio-2nd","794":"rob_rock-2nd","804":"shaman-01st_dvd","812":"dreamtide-02nd","835":"dragonforce-1st","845":"sonata_arctica-3rd","869":"children_of_bodom-4th","880":"symphony_x-6th","901":"stratovarius-09th","924":"iron_maiden-13th","949":"helloween-10th","384":"dimmu_borgir-6th","396":"heavenly-3rd","445":"guardians_of_time-2nd","546":"balance_of_power-5th","550":"luciferion-2nd","568":"after_forever-3rd","570":"aina_tmo-1st","575":"altaria-1st","720":"onmyoza-05th","738":"time_requiem-2nd","750":"dionysus-2nd","754":"vision_divine-3rd","766":"axenstar-2nd","792":"slipknot-3rd","800":"dark_moor-04th","832":"nocturnal_rites-06th","836":"dragonforce-2nd","852":"primal_fear-05th","902":"stratovarius-10th","1038":"dream_theater-07th","456":"celesty-2nd","497":"eyes_of_shiva-1st","527":"thalion-1st","566":"within_temptation-3rd","579":"unearth-2nd","582":"anorexia_nervosa-4th","596":"stormlord-3rd","600":"kotipelto-2nd","608":"lunatica-2nd","660":"rhapsody-5th_ep","661":"rhapsody-5th","680":"dgm-5th","733":"silent_force-3rd","740":"twilightning-2nd","745":"dragonland-3rd","748":"divinefire-1st","846":"sonata_arctica-4th","864":"angra-5th","872":"therion-09_10th","988":"megadeth-10th","429":"iron_mask-2nd","444":"grave_digger-12th","461":"concept-2nd","512":"derdian-1st","528":"theory_of_a_deadman-2nd","529":"to_die_for-4th","563":"soilwork-6th","583":"aquaria-1st","594":"starbreaker-1st","629":"dark_tranquillity-7th","677":"kamelot-7th","698":"masterplan-2nd","726":"labyrinth-5th","744":"dreamtale-3rd","805":"shaman-02nd","855":"galneryus-2nd","927":"yngwie-13th","1040":"dream_theater-07th_notb","1065":"judas_priest-15th","1151":"john_petrucci-1st","419":"vanishing_point-3rd","436":"hawaiian6-2nd","450":"wingdom-1st","484":"tribuzy-1st","513":"double_dealer-3rd","541":"royal_hunt-08th","542":"royal_hunt-08th_live","558":"secret_sphere-4th","559":"sentenced-8th","560":"serpent-1st","588":"biomechanical-2nd","589":"blitzkrieg-7th","592":"bruce_dickinson-6th","721":"onmyoza-06th","751":"avenged_sevenfold-3rd","767":"axenstar-3rd","817":"zeno-2nd_logy","876":"arch_enemy-6th","950":"helloween-10th_ep","1039":"dream_theater-08th","344":"heed-1st","438":"him-5th","471":"michele_luppi-1st","487":"place_vendome-1st","488":"last_autumns_dream-03rd","521":"gammaray-08th","571":"akira_kajiyama_jlt-1st","635":"allen_lande-1st","647":"bon_jovi-09th","715":"opeth-08th","735":"the_rasmus-6th","764":"adagio-3rd","795":"rob_rock-3rd","833":"nocturnal_rites-07th","853":"primal_fear-06th","870":"children_of_bodom-5th","903":"stratovarius-11th","951":"helloween-11th","992":"alien-5th","1066":"judas_priest-15th_live-dvd","351":"richie_kotzen-gundam","388":"dragonlord-2nd","411":"porcupine_tree-08th","434":"kalmah-4th","440":"hyde-3rd","458":"charon-5th","470":"minds_eye-4th","474":"manigance-3rd","479":"ihsahn-1st","510":"david_gilmour-3rd","539":"rage-18th","547":"beyond_fear-1st","554":"lovex-1st","648":"bullet_for_my_valentine-1st","682":"edguy-07th","691":"the_poodles-1st","728":"in_flames-08th","808":"queensryche-09th","837":"dragonforce-3rd","840":"blackmores_night-5th","365":"disarmonia_mundi-3rd","367":"slayer-09th","423":"persefone-2nd","433":"john_west-4th","441":"fairyland-2nd","452":"wig_wam-1st","453":"wig_wam-2nd","457":"cellador-1st","462":"cori_yarckin-1st","551":"lamb_of_god-4th","580":"unearth-3rd","595":"stone_sour-2nd","604":"michael_kiske-3rd","609":"lunatica-3rd","610":"fair_warning-5th","611":"fair_warning-4th_ep","642":"almah-1st","710":"luca_turilli-3rd","717":"obsession-3rd","856":"galneryus-3rd","355":"rain-2nd","395":"heavenly-4th","398":"hearse-4th","408":"mastodon-3rd","424":"i_am_ghost-1st","451":"wuthering_heights-4th","506":"paul_stanley-2nd","553":"lacrimas_profundere-7th","598":"sunstorm-1st","602":"firewind-4th","662":"rhapsody-6th","746":"dragonland-4th","799":"blind_guardian-8th","809":"queensryche-09th_om-2cd","818":"zeno-3rd","865":"angra-6th","925":"iron_maiden-14th","952":"helloween-11th_1ep","1041":"dream_theater-08th_score","1053":"manowar-09th_2_ep","22":"uli_jon_roth-2007_best","403":"the_answer-1st","425":"ian_gillan-re_rec","442":"flyleaf-1st","486":"saxon-17th","489":"last_autumns_dream-04th","508":"pride_of_lions-3rd","549":"jorn-4th_cover","552":"lordi-3rd","567":"within_temptation-4th","650":"demon_kogure-cover","678":"kamelot-8th_live","699":"masterplan-3rd","701":"pain_of_salvation-6th","730":"sinner-14th","734":"silent_force-4th","742":"pink_cream69-10th","788":"pretty_maids-11th","841":"blackmores_night-5th_xmas","953":"helloween-11th_2live","358":"ozzy_osbourne-09th","387":"dimmu_borgir-7th","495":"ensiferum-3rd","526":"freedom_call-5th","556":"sanctity-1st","564":"skylark-8th","581":"annihilator-12th","590":"bloodbound-2nd","593":"stan_bush-10th","601":"kotipelto-3rd","634":"allen_lande-2nd","651":"nuclear_blast_allstars-1st","681":"dgm-6th","694":"black_sabbath-dio_years","801":"dark_moor-06th","847":"sonata_arctica-4th_mcd","848":"sonata_arctica-5th","989":"megadeth-11th","1042":"dream_theater-09th","1054":"manowar-10th","354":"ride_the_sky-1st","404":"agnes-1st","426":"iced_earth-08th","430":"iron_savior-6th","447":"andre_matos-1st","460":"circus_maximus-2nd","472":"los_angeles-1st","501":"david_readman-1st","576":"amarans_plight-1st","633":"scorpions-15th","644":"ari_koivunen-1st","646":"bon_jovi-10th","679":"kamelot-8th","722":"onmyoza-07th","796":"rob_rock-4th","810":"queensryche-09th_om1_2-live","834":"nocturnal_rites-08th","857":"galneryus-4th","877":"arch_enemy-7th","881":"symphony_x-7th","418":"vindictiv-1st","476":"nightwish-6th","477":"sixx_am-1st","478":"northern_kings-1st","481":"astral_doors-4th","490":"last_autumns_dream-05th","522":"gammaray-09th","557":"sebastian_bach-1st","637":"avantasia-3rd_ep-1","638":"avantasia-3rd_ep-2","639":"avantasia-3rd","649":"bullet_for_my_valentine-2nd","652":"nuclear_blast_allstars-2nd","692":"the_poodles-2nd","752":"avenged_sevenfold-4th","753":"vision_divine-5th","806":"shaman-03rd","854":"primal_fear-07th","954":"helloween-11th_3ep","955":"helloween-12th","379":"alestorm-captain-morgans-revenge","421":"stormwarrior-3rd","449":"whitesnake-10th","466":"dokken-10th","480":"ihsahn-2nd","482":"terasbetoni-3rd","499":"emir_hot-1st","505":"paul_gilbert-8th","511":"def_leppard-9th","540":"rage-19th","543":"royal_hunt-09th","573":"all_ends-1st","605":"michael_kiske-pidw","714":"norther-5th","718":"obsession-3rd_sp","729":"in_flames-09th","813":"dreamtide-03rd","858":"galneryus-4th_alsatia","871":"children_of_bodom-6th","1125":"work_of_art-1st","25":"uli_jon_roth-2008_uads","70":"keep_of_kalessin-4th","352":"revolution_renaissance-1st","353":"ross_the_boss-1st","399":"headhunter-4th","428":"incrave-2nd","435":"harem_scarem-11th","500":"dawn_of_destiny-2nd","544":"black_tide-1st","545":"blessed_by_a_broken_heart-2nd","599":"symphonity-2nd","603":"firewind-5th","716":"opeth-09th","723":"onmyoza-08th","747":"divinefire-4th","793":"slipknot-4th","838":"dragonforce-4th","842":"blackmores_night-6th","859":"galneryus-5th","1067":"judas_priest-16th","62":"abigail_williams-1st","356":"ramos_hugo-1st","382":"cradle_of_filth-08th","420":"unsun-1st","427":"in_this_moment-2nd","432":"jimi_jamison-3rd","439":"honeymoon_suite-7th","446":"guillotine-2nd","448":"metallica-9th","465":"driver-1st","467":"edens_curse-2nd","468":"eclipse-3rd","531":"trivium-4th","561":"seventh_wonder-3rd","591":"bob_catley-6th","643":"almah-2nd","731":"sinner-15th","736":"the_rasmus-7th","926":"yngwie-14th","1008":"queen-16th","258":"gwyllion-2nd","282":"astra-2nd","313":"saxon-18th","336":"last_autumns_dream-06th","339":"bad_habit-5th","340":"northern_kings-2nd","342":"adagio-4th","346":"sirenia-4th","347":"vision_divine-6th","380":"kreator-12th","400":"harmony-2nd","422":"steelheart-4th","437":"hibria-2nd","475":"nickelback-6th","496":"evil_masquerade-4th","498":"eric_martin-mrvocal","597":"sturm_und_drang-2nd","683":"edguy-08th","802":"dark_moor-07th","886":"guns_n_roses-4th","115":"hardline-3rd","203":"age_sten_nilsen-2nd","298":"kiko_loureiro-3rd","304":"the_trophy-1st","309":"dgm-7th","312":"eric_martin-mrvocal2","314":"grave_digger-14th","315":"raven-12th","316":"wolf-5th","317":"bloodbound-3rd","320":"sunstorm-2nd","322":"hammerfall-7th","329":"anubis_gate-4th","330":"crystal_viper-2nd","335":"street_legal-2nd","337":"lunatica-4th","338":"queensryche-10th","343":"revolution_renaissance-2nd","345":"impellitteri-9th","407":"mastodon-4th","156":"vindictiv-2nd","163":"saint_deamon-2nd","243":"alestorm-2nd","291":"katsu_ohta-2nd","294":"pathosray-2nd","296":"roswell_six-1st","297":"jorn-6th","303":"the_poodles-3rd","308":"killing_touch-1st","323":"lions_share-6th","324":"primal_fear-08th","325":"marty_friedman-tj","331":"fairyland-3rd","332":"stratovarius-12th","333":"tim_ripper_owens-1st","334":"heaven_and_hell-1st","341":"place_vendome-2nd","381":"lacuna_coil-5th","401":"the_answer-2nd","406":"eternal_tears_of_sorrow-6th","158":"crash_the_system-1st","254":"constancia-1st","256":"amberian_dawn-2nd","275":"heartlyne-1st","288":"the_morning_after-1st","292":"magnum-14th","293":"mind_key-2nd","295":"chickenfoot-1st","299":"amoral-4th","300":"persefone-3rd","301":"praying_mantis-8th","302":"steel_panther-1st","305":"bibleblack-1st","306":"cains_offering-1st","307":"geff-1st","318":"dream_theater-10th","319":"fair_warning-6th","321":"trick_or_treat-2nd","361":"delain-2nd","645":"ari_koivunen-2nd","96":"metalium-8th","152":"outloud-1st","167":"salute-1st","246":"arch_enemy-7th_troae","260":"dawn_of_destiny-3rd","263":"ensiferum-4th","266":"gotthard-09th","281":"ace_frehley-2nd","283":"at_vance-8th","284":"seikima_2-sots","285":"sonata_arctica-6th","286":"megadeth-12th","287":"onmyoza-09th","289":"stryper-7th","290":"andre_matos-2nd","326":"richie_kotzen-16th","364":"mean_streak-1st","405":"leaves_eyes-3rd","409":"sex_machineguns-8th","412":"porcupine_tree-10th","79":"wet-1st","112":"wasp-14th","119":"jaded_heart-9th","126":"halford-3ws","134":"europe-8th","140":"bon_jovi-11th","269":"kiss-19th","327":"slayer-10th","328":"agnes-2nd","348":"missing_tide-1st","349":"house_of_lords-7th","350":"disarmonia_mundi-4th","359":"armour-1st","360":"dark_illusion-2nd","362":"hartmann-3rd","363":"decadence-4th","369":"savage_circus-2nd","370":"heavenly-5th","394":"helloween-12th_unarmed","402":"cardiant-2nd","378":"liv_moon-1st","491":"last_autumns_dream-07th","492":"wig_wam-3rd","493":"astral_doors-5th","494":"dream_evil-5th","503":"iron_mask-3rd","504":"ihsahn-3rd","532":"blaze_bayley-5th","533":"freedom_call-6th","534":"gammaray-10th","535":"him-7th","536":"keel-7th","537":"rage-20th","538":"royal_hunt-10th","621":"white_wizzard-1st","624":"munity_within-1st","626":"giant-4th","654":"orianthi-2nd","668":"serpentine-1st","670":"sora-2nd","620":"scorpions-16th","622":"treat-6th","623":"reckless_love-1st","625":"dark_tranquillity-9th","627":"charred_walls_of_the_damned-1st","640":"avantasia-4th","641":"avantasia-5th","653":"jeff_beck-14th","665":"auras-1st","666":"bullet_for_my_valentine-3rd","667":"rhapsody_of_fire-7th","669":"sinbreed-1st","672":"wuthering_heights-5th","704":"crazy_lixx-2nd","705":"heat-2nd","707":"slash-1st","770":"opera_magna-2nd","820":"ancient_bards-1st","822":"ratt-7th","967":"audiovision-2nd","663":"annihilator-13th","664":"as_i_lay_dying-5th","671":"tarot-08th","706":"masterplan-4th","768":"pain_of_salvation-7th","789":"pretty_maids-12th","821":"ozzy_osbourne-10th","823":"keep_of_kalessin-5th","824":"liv_moon-1st_cover","825":"galneryus-6th","826":"jorn-6th_cover","827":"labyrinth-7th","887":"angra-7th","888":"blind_guardian-9th","890":"striker-1st","891":"avenged_sevenfold-5th","910":"paul_gilbert-9th","911":"shaman-4th","912":"soilwork-8th","979":"steelwing-1st","889":"iron_maiden-15th","904":"first_signal-1st","906":"grave_digger-15th","907":"kamelot-9th","908":"kiske_somerville-1st","909":"marty_friedman-9th","913":"stan_bush-11th","914":"stone_sour-3rd","964":"therion-12th","965":"helloween-13th","966":"dimmu_borgir-8th","968":"the_man-eating_tree-1st","970":"firewind-6th","971":"halford-4th","972":"blackmores_night-7th","973":"spiritual_beggars-7th","977":"aldious-1st","978":"accept-12th","980":"james_labrie-2nd","1015":"thaurorod-1st","974":"cradle_of_filth-09th","975":"yngwie-15th","976":"golden_resurrection-1st","990":"steel_seal-2nd","1010":"dark_moor-08th","1011":"seventh_wonder-4th","1012":"allen_lande-3rd","1013":"manowar-10th_bh-mmxi","1016":"hibria-3rd","1017":"stratovarius-13th","1018":"mr_big-7th","1019":"bad_habit-6th","1020":"last_autumns_dream-08th","1021":"sirenia-5th","1022":"ten-09th","1025":"scheepers-1st","1026":"turisas-3rd","1027":"children_of_bodom-7th","1076":"voodoo_circle-2nd","1079":"manigance-4th","1028":"pastore-1st","1029":"liv_moon-2nd","1030":"symfonia-1st","1031":"the_poodles-4th","1069":"divinefire-5th","1070":"bloodbound-4th","1071":"arch_enemy-8th","1072":"edens_curse-3rd","1073":"enbound-1st","1074":"stargazery-1st","1075":"stormwarrior-4th","1077":"whitesnake-11th","1078":"within_temptation-5th","1080":"sixx_am-2nd","1084":"amorphis-10th","1086":"amaranthe-1st","1088":"saxon-19th","1089":"symphony_x-8th","1100":"lionville-1st","1111":"hell-1st","1087":"rhapsody_of_fire-8th","1091":"outloud-2nd","1093":"in_flames-10th","1094":"trivium-5th","1102":"edguy-09th","1105":"sebastian_bach-2nd","1107":"animetal_usa-1st","1108":"sinner-16th","1109":"toby_hitchcock-1st","1112":"galneryus-7th","1114":"black_tide-2nd","1115":"dream_theater-11th","1116":"opeth-10th","1117":"pain_of_salvation-8th","1120":"steven_wilson-2nd","1122":"white_wizzard-2nd","1123":"wolfpakk-1st","1124":"work_of_art-2nd","1127":"almah-3rd","1129":"myrath-3rd","1110":"kimball_jamison-1st","1113":"morton-1st","1118":"megadeth-13th","1119":"steel_panther-2nd","1126":"riot-14th","1128":"royal_hunt-11th","1130":"fergie_frederiksen-2nd","1134":"golden_resurrection-2nd","1135":"the_magnificent-1st","1138":"onmyoza-10th","1139":"stephan_forte-1st","1142":"iron_savior-7th","1143":"iced_earth-10th","1148":"dragonland-5th-2","1149":"unisonic-0th_ep","1158":"nightwish-7th","1162":"primal_fear-09th","1165":"blessed_by_a_broken_heart-3rd","1199":"liv_moon-3rd","1415":"the_man-eating_tree-2nd","1152":"van_halen-12th","1159":"lavett-1st","1160":"unisonic-1st","1161":"rage-21th","1163":"kissin_dynamite-3rd","1166":"heat-3rd","1167":"jeff_loomis-2nd","1168":"jeff_scott_soto-5th","1169":"pretty_maids-12th_live","1174":"help_for_japan","1179":"dawn_of_destiny-4th","1180":"accept-13th","1182":"at_vance-9th","1183":"dragonforce-5th","1184":"dynazty-3rd","1187":"freedom_call-7th","1192":"human_temple-3rd","1198":"last_autumns_dream-09th","1208":"steelwing-2nd","1210":"storm_corrosion-1st","1171":"circus_maximus-3rd","1172":"ihsahn-4th","1181":"andre_matos-3rd","1185":"eclipse-4th","1186":"ensiferum-5th","1190":"gotthard-10th","1191":"hess-2nd","1193":"jaded_heart-10th","1196":"kiko_loureiro-4th","1200":"liv_moon-4th","1201":"loverboy_7th_rrsa","1202":"luca_turillis_rhapsody-1st","1204":"pride_of_lions-4th","1207":"slash-2nd","1211":"striker-2nd","1215":"vision_divine-7th","1228":"axewound-1st","1233":"firewind-7th","1236":"age_of_artemis-1st","1238":"sound_storm-2nd","1188":"galneryus-8th","1194":"jimi_jamison-4th","1195":"kamelot-10th","1197":"kiss-20th","1203":"obsession-4th","1205":"cradle_of_filth-10th","1206":"secret_sphere-7th","1209":"stone_sour-4th","1212":"ten-10th","1213":"therion-12th_chansons","1214":"trick_or_treat-3rd","1216":"wintersun-2nd","1218":"kotipelto_and_liimatainen-1st","1229":"manowar-11th","1234":"sturm_und_drang-3rd","1240":"helloween-14th","1241":"golden_resurrection-3rd","1242":"lionville-2nd","1250":"bullet_for_my_valentine-4th","1301":"last_autumns_dream-10th","1247":"stratovarius-14th","1248":"wet-2nd","1251":"saxon-20th","1252":"steven_wilson-3rd","1262":"fair_warning-7th","1263":"amorphis-11th","1264":"ghost_bc-2nd","1265":"stone_sour-5th","1267":"pretty_maids-13th","1268":"avantasia-6th","1269":"gammaray-10th_moc","1270":"amaranthe-2nd","1280":"chthonic-7th","1283":"dgm-8th","1284":"timo_tolkkis_avalon-1st","1285":"the_poodles-5th","1286":"megadeth-14th","1302":"leprous-3rd","1329":"him-8th","1364":"the_winery_dogs-1st","1278":"blackmores_night-8th","1279":"children_of_bodom-8th","1281":"dark_moor-09th","1300":"chasing_violets-2nd","1303":"nautiluz-1st","1304":"orphaned_land-5th","1305":"sirenia-6th","1320":"arc_angel-3rd","1322":"dream_theater-12th","1323":"fergie_frederiksen-3rd","1325":"james_labrie-3rd","1326":"turisas-4th","1327":"find_me-1st","1330":"trivium-6th","1331":"ihsahn-5th","1337":"masterplan-5th","1349":"hibria-4th","1351":"rhapsody_of_fire-9th","1353":"stryper-8th","1362":"place_vendome-3rd","1350":"angelica-1st","1361":"silent_force-5th","1363":"royal_hunt-12th","1365":"hell-2nd","1379":"primal_fear-10th","1380":"iron_savior-8th","1381":"almah-4th","1383":"ring_of_fire-4th","1384":"va_rjdtil","1398":"gammaray-11th","1399":"gotthard-11th","1400":"edguy-10th","1403":"freedom_call-8th","1404":"sinbreed-2nd","1413":"iced-earth-11th","1421":"steel_panther-3rd","1422":"sabaton-7th","1426":"stan_bush-12th","1427":"three_lions-1st","1439":"babymetal-1st","1412":"unisonic-1st_ep","1443":"uli_jon_roth-2015-sr"};
  var ID_BY_SLUG = {};
  Object.keys(SLUG_BY_ID).forEach(function(id){ ID_BY_SLUG[SLUG_BY_ID[id]] = Number(id); });
  var baseTitle = document.title;
  var currentDetail = null;
  function slugOf(r){
    if (!r) return "";
    if (r.slug) return r.slug;
    if (SLUG_BY_ID[r.postId]) return SLUG_BY_ID[r.postId];
    return String((r.artist||"")+" "+(r.album||"")).toLowerCase()
      .replace(/[^a-z0-9]+/g,"-").replace(/^-+|-+$/g,"") + "-" + r.postId;
  }
  function findBySlug(slug){
    var found = null;
    REVIEWS.forEach(function(r){ if (!found && slugOf(r) === slug) found = r; });
    if (!found && ID_BY_SLUG[slug] != null) {
      REVIEWS.forEach(function(r){ if (!found && r.postId === ID_BY_SLUG[slug]) found = r; });
    }
    return found;
  }
  function pathSlug(){
    var m = location.pathname.match(/^\/r\/([^\/]+)\/?$/);
    if (!m) return null;
    try { return decodeURIComponent(m[1]); } catch(e){ return m[1]; }
  }
  var origOpenDetail = openDetail;
  var origCloseDetail = closeDetail;
  function addCopyLink(r){
    var body = modalContent.querySelector(".modal-body");
    if (!body || body.querySelector(".permalink-copy")) return;
    var p = document.createElement("p");
    p.className = "permalink-copy";
    p.style.cssText = "margin:14px 0 0;font-size:13px";
    var a = document.createElement("a");
    a.href = "/r/" + slugOf(r);
    a.textContent = "このレビューのリンクをコピー";
    a.addEventListener("click", function(e){
      e.preventDefault();
      var url = location.origin + "/r/" + slugOf(r);
      function done(){ a.textContent = "コピーしました"; setTimeout(function(){ a.textContent = "このレビューのリンクをコピー"; }, 2000); }
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(url).then(done, function(){ prompt("リンク", url); });
      } else { prompt("リンク", url); }
    });
    p.appendChild(a);
    body.appendChild(p);
  }
  openDetail = function(r, noPush){
    if (!r) return;
    currentDetail = r;
    origOpenDetail(r);
    addCopyLink(r);
    document.title = r.artist + " / " + r.album + " — AvalonyxiA";
    var target = "/r/" + slugOf(r);
    if (!noPush && location.pathname !== target) {
      try { history.pushState({review: slugOf(r)}, "", target); } catch(e){}
    }
  };
  closeDetail = function(){
    if (pathSlug() && history.length > 1) { history.back(); return; }
    if (pathSlug()) { try { history.replaceState(null, "", "/"); } catch(e){} }
    currentDetail = null;
    document.title = baseTitle;
    origCloseDetail();
  };
  var liveLoaded = false;
  function syncFromPath(){
    var slug = pathSlug();
    if (slug) {
      var r = findBySlug(slug);
      if (r) { if (!currentDetail || slugOf(currentDetail) !== slug || !backdrop.classList.contains("open")) openDetail(r, true); return; }
      if (!liveLoaded) return;
      try { history.replaceState(null, "", "/"); } catch(e){}
      currentDetail = null; document.title = baseTitle; origCloseDetail();
      return;
    }
    if (backdrop.classList.contains("open")) {
      currentDetail = null; document.title = baseTitle; origCloseDetail();
    }
  }

  /* index.html bound close handlers to the original closeDetail; rebind */
  var closeBtnEl = document.getElementById("closeBtn");
  if (closeBtnEl) {
    var clone = closeBtnEl.cloneNode(true);
    closeBtnEl.parentNode.replaceChild(clone, closeBtnEl);
    clone.addEventListener("click", function(){ closeDetail(); });
  }
  backdrop.addEventListener("click", function(e){
    if (e.target === backdrop) { e.stopPropagation(); closeDetail(); }
  }, true);
  document.addEventListener("keydown", function(e){
    if (e.key === "Escape" && backdrop.classList.contains("open")) {
      e.stopPropagation(); closeDetail();
    }
  }, true);
  modalContent.addEventListener("click", function(e){
    if (e.target.closest && e.target.closest(".artist-link") && pathSlug()) {
      currentDetail = null; document.title = baseTitle;
      try { history.replaceState(null, "", "/"); } catch(err){}
    }
  }, true);
  window.addEventListener("popstate", syncFromPath);
  syncFromPath();

  fetch("/api/public/reviews", { headers: { accept: "application/json" }, cache: "no-store" })
    .then(function (res) { if (!res.ok) throw new Error(res.status); return res.json(); })
    .then(function (data) {
      if (!Array.isArray(data) || data.length === 0) { liveLoaded = true; document.body.classList.add('live'); syncFromPath(); return; }
      var next = [];
      data.forEach(function (r, i) {
        var idx = (typeof r.idx === "number" && r.idx >= 0) ? r.idx : i;
        r.idx = idx;
        next[idx] = r;
      });
      REVIEWS = next;
      rebuildAlpha();
      rebuildYears();
      if (typeof buildScoreOptions === "function") buildScoreOptions();
      rebuildStats();
      updateCountsText(data.length);
      renderLatest();
      render();
      renderBest();
      if (currentArtist) renderArtist(currentArtist);
      liveLoaded = true; document.body.classList.add('live');
      syncFromPath();
    })
    .catch(function () { liveLoaded = true; document.body.classList.add('live'); syncFromPath(); });
}

const INJECT_SCRIPT = "<script>var __name=function(f){return f;};(" + avalonyxiaInject.toString() + ")();</" + "script>";

async function serveIndex(env, request) {
  const assetUrl = new URL("/", request.url);
  const res = await env.ASSETS.fetch(new Request(assetUrl));
  const type = res.headers.get("content-type") || "";
  if (!res.ok || !type.includes("text/html")) return res;
  let html = await res.text();
  if (html.includes("<head>")) html = html.replace("<head>", '<head><base href="/"><style>body:not(.live) #latestGrid,body:not(.live) .result-count{visibility:hidden}</style><script>setTimeout(function(){document.body&&document.body.classList.add("live")},2500)</' + 'script>');
  if (html.includes("</body>")) {
    html = html.replace("</body>", INJECT_SCRIPT + "\n</body>");
  } else {
    html += INJECT_SCRIPT;
  }
  const headers = new Headers(res.headers);
  headers.delete("content-length");
  headers.delete("etag");
  headers.set("cache-control", "no-cache");
  return new Response(html, { status: res.status, headers });
}

async function serveAdmin(env, request) {
  const assetUrl = new URL("/admin/index.html", request.url);
  const res = await env.ASSETS.fetch(new Request(assetUrl));
  if (!res.ok) return new Response("admin UI asset missing", { status: 500 });
  const headers = new Headers(res.headers);
  headers.set("cache-control", "no-store");
  return new Response(res.body, { status: 200, headers });
}

/* ------------------------------------------------------------------ */

async function serveSitemap(env, request) {
  await ensureDb(env, request);
  const { results } = await env.DB.prepare(
    "SELECT id, artist, album, slug FROM reviews WHERE status = 'publish' ORDER BY idx ASC"
  ).all();
  const origin = new URL(request.url).origin;
  const esc = (t) => String(t).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const urls = [origin + "/"].concat(results.map((r) =>
    origin + "/r/" + (r.slug || SLUGS[r.id] || slugify(r.artist + " " + r.album) + "-" + r.id)));
  const xml = '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
    urls.map((u) => "  <url><loc>" + esc(u) + "</loc></url>").join("\n") +
    "\n</urlset>\n";
  return new Response(xml, { headers: { "content-type": "application/xml; charset=utf-8", "cache-control": "public, max-age=3600" } });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    try {
      if (path === "/" || path === "/index.html" || path.startsWith("/r/")) {
        if (request.method !== "GET" && request.method !== "HEAD") {
          return fail(405, "method not allowed");
        }
        return serveIndex(env, request);
      }

      if (path === "/sitemap.xml") {
        if (request.method !== "GET" && request.method !== "HEAD") return fail(405, "method not allowed");
        return serveSitemap(env, request);
      }
      if (path === "/robots.txt") {
        const origin = url.origin;
        return new Response("User-agent: *\nAllow: /\nDisallow: /admin/\nSitemap: " + origin + "/sitemap.xml\n",
          { headers: { "content-type": "text/plain; charset=utf-8" } });
      }

      if (path === "/api/public/reviews") {
        if (request.method !== "GET") return fail(405, "method not allowed");
        return publicReviews(env, request);
      }

      if (path.startsWith("/api/jackets/")) {
        if (request.method !== "GET") return fail(405, "method not allowed");
        return serveJacket(env, request, decodeURIComponent(path.slice("/api/jackets/".length)));
      }

      if (path === "/api/agent/drafts") {
        return agentCreateDraft(env, request);
      }
      const agentDraft = path.match(/^\/api\/agent\/drafts\/(\d+)$/);
      if (agentDraft) {
        return agentUpdateDraft(env, request, Number(agentDraft[1]));
      }
      if (path.startsWith("/api/agent/")) return fail(404, "not found");

      if (path === "/api/admin/login") {
        if (request.method !== "POST") return fail(405, "method not allowed");
        return adminLogin(env, request, url);
      }

      if (path === "/api/admin/logout") {
        if (request.method !== "POST") return fail(405, "method not allowed");
        if (!sameOrigin(request, url)) return fail(403, "bad origin");
        return json({ ok: true }, 200, {
          "set-cookie": SESSION_COOKIE +
            "=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0",
        });
      }

      if (path === "/admin" || path.startsWith("/admin/") ||
          path.startsWith("/api/admin/")) {
        const auth = await verifySession(env, request);
        if (!auth) {
          if (path.startsWith("/api/")) {
            return fail(401, "unauthorized: Google login required");
          }
          if (path === "/admin" || path === "/admin/" || path === "/admin/index.html") {
            return loginPage(env);
          }
          return new Response("not found", { status: 404 });
        }
        if (path.startsWith("/api/admin/")) {
          if (request.method !== "GET" && !sameOrigin(request, url)) {
            return fail(403, "bad origin");
          }
          return adminApi(env, request, url, auth);
        }
        if (path === "/admin" || path === "/admin/" || path === "/admin/index.html") {
          return serveAdmin(env, request);
        }
        return new Response("not found", { status: 404 });
      }

      if (path.startsWith("/api/")) return fail(404, "not found");

      return env.ASSETS.fetch(request);
    } catch (err) {
      console.error(err);
      return fail(500, "internal error: " + (err && err.message ? err.message : err));
    }
  },
};
