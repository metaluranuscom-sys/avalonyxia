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
    env.DB.prepare(
      `CREATE TABLE IF NOT EXISTS best_years (
         year INTEGER PRIMARY KEY,
         data TEXT NOT NULL DEFAULT '{}',
         updated_at TEXT NOT NULL DEFAULT ''
       )`
    ),
  ]);

  try { await env.DB.prepare("ALTER TABLE reviews ADD COLUMN slug TEXT NOT NULL DEFAULT ''").run(); } catch (e) {}
  try { await env.DB.prepare("ALTER TABLE reviews ADD COLUMN release_date TEXT NOT NULL DEFAULT ''").run(); } catch (e) {}
  for (const [y, data] of Object.entries(SEED_BEST)) {
    await env.DB.prepare("INSERT OR IGNORE INTO best_years (year, data, updated_at) VALUES (?, ?, '')")
      .bind(Number(y), JSON.stringify(data)).run();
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
const SEED_BEST = {"2004": {"albums": [[1, "ANGRA", "Temple of Shadows", null, 314], [2, "NOCTURNAL RITES", "New World Messiah", null, 292], [3, "EDGUY", "Hellfire Club", null, -1], [4, "LUNATICA", "Fables & Dreams", null, 305], [5, "WINTERSUN", "Wintersun", null, -1], [6, "HIBRIA", "Defying the Rules", null, -1], [7, "DIONYSUS", "Anima Mundi", null, 287], [8, "TWILIGHTNING", "Plague-House Puppet Show", null, 310], [9, "STORMLORD", "The Gorgon Cult", null, 303], [10, "HEAVENLY", "Dust to Dust", null, 278]], "departments": [["Best Tunes", ["No.01 : RHAPSODY / The Dark Secret / #02. Thunder's Mighty Roar", "No.02 : PRIMAL FEAR / Devil's Ground / #01. Metal is Forever", "No.03 : DREAM EVIL / The Book of Heavy Metal / #01. The Enemy", "No.04 : TURISAS / Battle Metal / #02. As Torche Rise", "No.05 : EYES OF SHIVA / Eyes of Soul / #02. Eagle of the Sun", "No.06 : ENSIFERUM / Iron / #02. Iron", "No.07 : THERION / Lemuria & Sirius B / #22. Voyage of Gurdjieff", "No.08 : THALION / Another Sun / #10. The Encounter", "No.09 : ICED EARTH / The Glorious Burden / #05. Red Baron Blue Max", "No.10 : VISION DIVINE / Stoream of Consciousness / #03. Colours of My World"]]]}, "2005": {"albums": [[1, "PLACE VENDOME", "Place Vendome", null, 360], [2, "DREAM THEATER", "Octavarium", null, 356], [3, "SHAAMAN", "Reason", null, 331], [4, "NOCTURNAL RITES", "Grand Illusion", null, 370], [5, "JUDAS PRIEST", "Angel of Retribution", null, 335], [6, "GAMMA RAY", "Majestic", null, 362], [7, "MASTERPLAN", "Aero Nautics", null, 328], [8, "ZENO", "Zenology II", null, 353], [9, "ROB ROCK", "Holy Hell", null, 369], [10, "PRIMAL FEAR", "Seven Seals", null, 371]], "departments": [["Best Tunes", ["No.01 : THE RASMUS / Hide from the Sun / #09. Keep Your Heart Broken", "No.02 : HIM / Dark Light / #05. Dark Light", "No.03 : 陰陽座 / 臥龍點睛 / #04. 甲賀忍法帖", "No.04 : STRATOVARIUS / Stratovarius / #03. Just Carry On", "No.05 : SENTENCED / The Funeral Album / #13. End of the Road", "No.06 : BIOMECHANICAL / The Empires of the Worlds / #14. Disintegration", "No.07 : OPETH / Ghost Reveries / #02. The Baying of the Hounds", "No.08 : KAMELOT / The Black Halo / #10. The Black Halo", "No.09 : BRUCE DICKINSON / Tyranny Of Souls / #03. Soul Intruders", "No.10 : AVENGED SEVENFOLD / City Of Evil / #01. Beast and the Harlot"]], ["Best Cover Songs", ["No.01 : CHILDREN OF BODOM / Are You Dead Yet? / #10. Oops!…I did it Again", "No.02 : ROB ROCK / Holy Hell / #09. Move On", "No.03 : SHAAMAN / Reason / #03. More"]], ["Best Artworks", ["No.01 : GRAVE DIGGER / The Last Supper"]]]}, "2006": {"albums": [[1, "IHSAHN", "The Adversary", null, 385], [2, "ZENO", "Runway to the Gods", null, 431], [3, "STONE SOUR", "Come What ( Ever ) May", null, 408], [4, "WIG WAM", "Wig Wamania", null, 403], [5, "LOVEX", "Divine Insanity", null, 389], [6, "MICHAEL KISKE", "Kiske", null, 409], [7, "BLACKMORE'S NIGHT", "Village Lanterne", null, 396], [8, "HEAVENLY", "Virus", null, 418], [9, "THE ANSWER", "Rise", null, 438], [10, "QUEENSR?CHE", "Operation : Mindcrime II", null, 394]], "departments": [["Best Tunes", ["No.01 : RHAPSODY OF FIRE / Triumph or Agony / #10-3. The Black Order", "No.02 : FAIR WARNING / Brother's Keeper / #06. Generation Jedi", "No.03 : MANOWAR / The Sons of Odin [EP] / #04. The Sons of Odin", "No.04 : ALMAH / Almah / #11. Almah", "No.05 : IN FLAMES / Come Clarity / #12. Vanishing Light", "No.06 : EDGUY / Rocket Ride / #08. Catch of the Century", "No.07 : MASTODON / Blood Mountain / #12. Pendulous Skin", "No.08 : SUNSTORM / Sunstorm / #05. Strenght Over Time", "No.09 : ANGRA / Aurora Consurgens / #01. The Course of Nature", "No.10 : HEARSE / In These Veins / #06. Among the Forlorn"]], ["Best Artworks", ["No.01 : BLACKMORE'S NIGHT / Winter Carols"]]]}, "2007": {"albums": [[1, "ANDRE MATOS", "Time to be Free", null, 481], [2, "MANOWAR", "Gods of War", null, 476], [3, "STAN BUSH", "In This Life", null, 465], [4, "NOCTURNAL RITES", "The 8th Sin", null, 493], [5, "ARCH ENEMY", "Rise of the Tyrant", null, 495], [6, "OZZY OSBOURNE", "Black Rain", null, 457], [7, "NIGHTWISH", "Dark Passion Play", null, 498], [8, "SYMPHONY X", "Paradise Lost", null, 496], [9, "GAMMA RAY", "Land of the Free II", null, 503], [10, "陰陽座", "魔王戴天", null, 490]], "departments": [["Best Tunes", ["No.01 : MEGADETH / United Abominations / #02. Washington is Next!", "No.01 : AVANTASIA / Lost in Space Part 2 / #02. Promised Land", "No.03 : HELLOWEEN / As long As I Fall / #04. Find My Freedom", "No.04 : TURISAS / The Varangian Way / #08. Miklagard Overture", "No.05 : ICED EARTH / Framing Armageddon / #08. Ten Thousand Strong", "No.06 : PRIDE OF LIONS / The Roaring of Dreams / #07. Defying Gravity", "No.07 : AGNES / When the Night Falls / #03. I Tought We Were Lovers", "No.08 : ROB ROCK / Garden of Chaos / #08. Millennial Reign", "No.09 : CIRCUS MAXIMUS / Isolate / #02. Abyss", "No.10 : ASTRAL DOORS / New Revelation / #01. New Revelation"]], ["Best Artworks", ["No.01：ANEKDOTEN / A Time of Day"]], ["Burrn! Style", ["GROUP ： MANOWAR", "VOCALIST ： Ronnie James Dio", "GUITARIST ： Uli Jon Roth", "BASSIST ： Mat Sinner", "DRUMMER ： Vinny Appice", "KEYBORDIST ： Tuomas Holopainen", "LIVE PERFORMANCE IN JAPAN ： HEAVEN AND HELL", "BEST ALBUM ： ANDRE MATOS / Time to be Free", "BEST TUNE ： MEGADETH / Washington is Next!", "BEST SONGWRITER ： Tobias Sammet", "BRIGHTEST HOPE ： CIRCUS MAXIMUS", "BEST ALBUM COVER ： MANOWAR / Gods of War", "BEST DVD ： DAVID GILMOUR / Live at the Royal Albert Hall", "SHINING STAR ： Zakk Wyld", "PLEASURE ： LOUDPARK'07 での Dio 期 BLACK SABBATH。", "BORN ： GUNS N' ROSES の新譜がリリースされないこと。"]]]}, "2008": {"albums": [[1, "ULI JON ROTH", "Under a Dark Sky", null, 537], [2, "IHSAHN", "AngL", null, 521], [3, "SEVENTH WONDER", "Mercy Falls", null, 570], [4, "KEEP OF KALESSIN", "Kolossus", null, 538], [5, "ECLIPSE", "Are You Ready to Rock", null, 568], [6, "MICHAEL KISKE", "Past in Different Ways", null, 529], [7, "SYMPHONITY", "Voice from the Silence", null, 547], [8, "YNGWIE MALMSTEEN'S RISING FORCE", "Perpetual Flame", null, 575], [9, "AVANTASIA", "The Scarecrow", null, 507], [10, "STURM UND DRANG", "Rock 'n' Roll Children", null, 593]], "departments": [["Best Tunes", ["No.01：HARMONY / Chapter II：Aftermath / #07. Inner Peace", "No.02：HIBRIA / The Skull Collectors / #01. Tiger Punch", "No.03：METALLICA / Death Magnetic / #05. All Nightmare Long", "No.04：TRIVIUM / Shogun / #03. Down from the Sky", "No.05：HEADHUNTER / Parasite of Society / #03. Silverskull", "No.06：AMON AMARTH / Twilight of the Thunder God / #01. Twilight of the Thunder God", "No.07：GUNS N' ROSES / Chinese Democracy / #13. This I Love", "No.08：ABIGAIL WILLIAMS / In the Shadow of A Thousand Suns / #10. The Departure", "No.09：OBSESSION / Obsession / #02. Should I Call You Judas", "No.10：DAWN OF DESTINY / Rebellion in Heaven / #03. Days of Crying"]], ["Best Artworks", ["No.01：CRADLE OF FILTH / Godspeed on the Devil's Thunder"]], ["Burrn! Style", ["GROUP ： ULI JON ROTH & SKY OF AVALON", "VOCALIST ： Daniel Heiman (Guest on HARMONY / #7.Inner Peace )", "GUITARIST ： Uli Jon Roth", "BASSIST ： Marco Panichi (HIBRIA)", "DRUMMER ： Michael Ehre (ULI JON ROTH, METALIUM)", "KEYBORDIST ： Ashley Ellyllon (ABIGAIL WILLIAMS)", "LIVE PERFORMANCE IN JAPAN ： ULI JON ROTH & SKY OF AVALON", "BEST ALBUM ： ULI JON ROTH / Under a Dark Sky", "BEST TUNE ： IHSAHN / AngL / #4.Emancipation", "BEST SONGWRITER ： Uli Jon Roth", "BRIGHTEST HOPE ： ABIGAIL WILLIAMS", "BEST ALBUM COVER ： ULI JON ROTH / Under a Dark Sky", "BEST DVD ： GAMMA RAY / Hell Yeah! Live in Montreal (これしか買ってない･･･。)", "SHINING STAR ： Uli Jon Roth", "PLEASURE ： Uli Jon Roth の東京２公演参戦。", "しかも Uli Jon Roth Official Site の写真に載ったこと。", "BORN ： Uli Jon Roth の来日公演、全公演に参戦できなかったこと。"]]]}, "2009": {"albums": [[1, "PORCUPINE TREE", "The Incident", null, 676], [2, "ANDRE MATOS", "Mentalize", null, 671], [3, "BIBLEBLACK", "The Black Swan Epilogue", null, 649], [4, "PLACE VENDOME", "Streets of Fire", null, 633], [5, "THE POODLES", "Clash of the Elements", null, 624], [6, "MEGADETH", "Endgame", null, 668], [7, "HEAVENLY", "Carpe Diem", null, 694], [8, "DARK ILLUSION", "Where the Eagles Fly", null, 690], [9, "CAIN’S OFFERING", "Gather the Faithful", null, 650], [10, "STEEL PANTHER", "Feel the Steel", null, 648]], "departments": [["Best Tunes", ["No.01 : MISSING TIDE / Follow the Dreamer / #8. Push It to the Limit", "No.02 : GEFF / Land of the Free / #4. Land of the Free", "No.03 : W.A.S.P. / Babylon / #3. Babylon's Burning", "No.04 : W.E.T. / W.E.T. / #4. Comes Down Like Rain", "No.05 : DREAM THEATER / Black Clouds & Silver Linings / #3. Wither", "No.06 : HALFORD / Winter Songs / #1. Get Into the Spirit", "No.07 : LAST AUTUMN’S DREAM / Dreamcatcher / #5. Silent Dream", "No.08 : GOTTHARD / Need to Believe / #2. Unspoken Words", "No.09 : SIRENIA / The 13th Floor / #2. Lost in Life", "No.10 : HEAVEN & HELL / The Devil You Know / #3. Bible Black"]], ["Best Cover Songs", ["No.01 : JORN / Spirit Black / #9. I Walk Alone", "No.02 : ALESTORM / Black Sails at Midnight / #10. Wolves of the Sea", "No.03 : MARTY FRIEDMAN / Tokyo Jukebox / #3. 天城越え"]], ["Best Artworks", ["No.01 : DGM / Frame", "No.02 : TIM ‘RIPPER’ OWENS / Play My Game", "No.03 : MAGNUM / Into the Valley of the Moonking"]], ["Burrn! Style", ["GROUP ： THE POODLES", "VOCALIST ： Thomas Vikström ( THERION, DARK ILLUSION )", "GUITARIST ： John Petrucci", "BASSIST ： Marcel Jacob ( R.I.P./LAST AUTUMN'S DREAM, TALISMAN )", "DRUMMER ： Daniel Erlandsson ( ARCH ENEMY )", "KEYBORDIST ： Erik Norlander ( LANA LANE, ROSWELL SIX )", "LIVE PERFORMANCE IN JAPAN ： EDGUY (03/06)", "BEST ALBUM ： PORCUPINE TREE / The Incident", "BEST TUNE ： DARK ILLUSION / Where the Eagles Fly / #3. Land of Street Survivor", "BEST SONGWRITER ： Andre Matos", "BRIGHTEST HOPE ： STEEL PANTHER", "BEST ALBUM COVER ： DGM / Frame", "BEST DVD ： EMPEROR / Live At Wacken Open Air 2006: A Night Emperial Wrath", "SHINING STAR ： Akane Liv ( LIV MOON )", "PLEASURE ： なし。", "BORN ： あまりライブに行けなかった事かな。"]]]}, "2010": {"albums": [[1, "SCORPIONS", "Sting in the Tail", null, 717], [2, "SEVENTH WONDER", "The Great Escape", null, 782], [3, "KEEP OF KALESSIN", "Reptilian", null, 744], [4, "IHSAHN", "After", null, 703], [5, "PAIN OF SALVATION", "Road Salt One", null, 741], [6, "STONE SOUR", "Audio Secrecy", null, 764], [7, "OPERA MAGNA", "Poe", null, 733], [8, "GOLDEN RESURRECTION", "Glory to My King", null, 779], [9, "RHAPSODY OF FIRE", "The Frozen Tears of Angels", null, 727], [10, "KISKE ･ SOMERVILLE", "Kiske ･ Somerville", null, 761]], "departments": [["Best Tunes", ["No.01 : FIREWIND / Days of Defiance / #6. Heading for the Dawn", "No.02 : AVANTASIA / Angel of Babylon / #1. Stargazers", "No.03 : LAST AUTUMN’S DREAM / A Touch of Heaven / #14. Jenny’s Eyes", "No.04 : THE MAN-EATING TREE / Vain / #3. This Longitude of Sleep", "No.05 : H.I.M. / Screamworks: Love in Theory and Practice / #2. Scared to Death", "No.06 : CRADLE OF FILTH / Darkly, Darkly, Venus Aversa / #6. Deceiving Eyes", "No.07 : MASTERPLAN / Time to be King / #9. Blue Europa", "No.08 : FIRST SIGNAL / First Signal / #1. The City", "No.09 : BLIND GUARDIAN / At the Edge of Time / #9. A Voice in the Dark", "No.10 : MARTY FRIEDMAN / BAD D.N.A / #7. Picture"]], ["Best Cover Songs", ["No.01 : THE MAN-EATING TREE / Vain / #7. Nights in White Satin ( THE MOODY BLUES )", "No.02 : JORN / Dio / #5. Stand Up and Shout ( DIO )"]], ["Best Artworks", ["No.01 : JEFF BECK / Emotion & Commotion", "No.02 : GAMMA RAY / To The Metal", "No.03 : IRON MAIDEN / The Final Frontier"]], ["Burrn! Style", ["GROUP ： PAIN OF SALVATION", "VOCALIST ： Michael Kiske", "GUITARIST ： Ihsahn", "BASSIST ： Joey DeMaio ( MANOWAR )", "DRUMMER ： Mike Portnoy ( ex-DREAM THEATER )", "KEYBORDIST ： ---", "LIVE PERFORMANCE IN JAPAN ： AVANTASIA", "BEST ALBUM ： SCORPIONS / Sting in the Tail", "BEST TUNE ： KEEP OF KALESSIN / #7. The Divine Land", "BEST SONGWRITER ： Tobias Sammet", "BRIGHTEST HOPE ： THE MAN-EATING TREE", "BEST ALBUM COVER ： JEFF BECK / Emotion & Commotion", "BEST DVD ： ---", "SHINING STAR ：---", "PLEASURE ： Michael Kiske と Kai Hansen の共演来日。", "BORN ： Mike Portnoy の DERAM THEATER 脱退。"]]]}, "2011": {"albums": [[1, "LIONVILLE", "Lionville", 93, 815], [2, "PAIN OF SALVATION", "Road Salt Two", 94, 830], [3, "SYMPHONY X", "Iconoclast", 91, 814], [4, "WORK OF ART", "In Progress", 92, 834], [5, "MORTON", "Come Read The Words Forbidden", 88, 838], [6, "RIOT", "Immortal Soul", 83, 841], [7, "HELL", "Human Remains", 90, 816], [8, "THE POODLES", "Performocracy", 87, 800], [9, "THE MAGNIFICENT", "The Magnificent", 90, 845], [10, "SIXX:A.M.", "This is Gonna Hurt", 85, 810]], "departments": [["Best Tunes", ["No.01 : TURISAS / Stand Up and Fight / #8. End of an Empire", "No.02 : ICED EARTH / Dystopia / #1. Dystopia", "No.03 : LIV MOON / Golden Moon / #13. 溺れる人魚", "No.04 : RHAPSODY OF FIRE / From Chaos to Eternity / #6. Aeons of Raging Darkness", "No.05 : SIRENIA / The Enigma of Life / #6. Winter Land", "No.06 : ROYAL HUNT / Show Me How to Live / #5. Half Past Loneliness", "No.07 : DREAM THEATER / A Dramatic Turn of Events / #1. On The Backs of Angels", "No.08 : MEGADETH / Th1rt3en / #2. Public Enemy No.1", "No.09 : TRIVIUM / In Waves / #2. In Waves", "No.10 : STEEL PANTHER / Balls Out / #2. Supersonic Sex Machine"]], ["Best Cover Songs", ["No.01 : ANIMETAL USA / Animetal USA / #11. 行け行け飛雄馬", "No.02 : MARTY FRIEDMAN / Tokyo Jukebox 2 / #4. 雨の慕情〜舟唄"]], ["Best Artworks", ["No.01 : STEEL PANTHER / Balls Out", "No.02 : EDEN’S CURSE / Trinity", "No.03 : ENBOUND / And She Says Gold"]], ["Burrn! Style", ["GROUP ： UNISONIC", "VOCALIST ： Lars Säfsund (WORK OF ART，ENBOUND，LIONVILLE)", "GUITARIST ： Michael Romeo (SYMPHONY X)", "BASSIST ： Mat Sinner (SINNER，PRIMAL FEAR)", "DRUMMER ： Bobby Jarzombek (HALFORD，SEBASTIAN BACK，RIOT)", "KEYBORDIST ： Jordan Rudess (DREAM THEATER)", "LIVE PERFORMANCE IN JAPAN ： UNISONIC，STRYPER", "BEST ALBUM ： LIONVILLE / Lionville", "BEST TUNE ： LIONVILLE / Lionville / #2. With You", "BEST SONGWRITER ： Daniel Gildenlöw (PAIN OF SALVATION)", "BRIGHTEST HOPE ： MORTON", "BEST ALBUM COVER ： STEEL PANTHER / Balls Out", "BEST DVD ： HALFORD /　Live at Saitama Super Arena", "SHINING STAR ： Michael Kiske", "PLEASURE ： LOUDPARK での UNISONIC と STRYPER 。", "BORN ： 震災、原発の影響で多くの公演がなくなった事か…。"]]]}, "2012": {"albums": [[1, "STONE SOUR", "House of Gold & Bones Part 1", 95, 904], [2, "KISSIN' DYNAMITE", "Money, Sex and Power", 93, 861], [3, "ACCEPT", "Stalingrad", 91, 868], [4, "LUCA TURILLI'S RHAPSODY", "Ascending to Infinity", 89, 888], [5, "AGE OF ARTEMIS", "Overcoming Limits", 84, 895], [6, "UNISONIC", "Unisonic", 86, 859], [7, "HESS", "Living in Yesterday", 87, 883], [8, "BLESSED BY A BROKEN HEART", "Feel the Power", 90, 854], [9, "KISS", "Monster", 77, 900], [10, "SOUND STORM", "Immortalia", 83, 896]], "departments": [["Best Tunes", ["No.01 : H.E.A.T / Address the Nation / #6. In And Out of Trouble", "No.02 : LOVERBOY / Rock 'N' Roll Revival / #3. Heartbreaker", "No.03 : LIV MOON / Symphonic Moon / #8. 心月世", "No.04 : GALNERYUS / Angel of Salvation / #10. Longing", "No.05 : KAMELOT / Silverthorn / #7. My Confession", "No.06 : IHSAHN / Eremita / #9. Departure", "No.07 : JIMI JAMISON / Never Too Late / #5. Bullet in the Gun", "No.08 : FREEDOM CALL / Land of the Crimson Dawn / #5. Back into the Land of Light", "No.09 : AXEWOUND / Vultures / #6. Exochrist", "No.10 : MANOWAR / The Lord of Steel / #8. El Gringo"]], ["Best Cover Songs", ["No.01 : HELP! FOR JAPAN / #1. Help!", "No.02 : THERION / Les Fleurs Du Mal / #15. Poupée de Cire, Poupée the Son", "No.03 : VISION DIVINE / Destination Set to Nowhere / 2-#10. Voices"]], ["Best Artworks", ["No.01 : THERION / Les Fleurs Du Mal [Degipack]", "No.02 : WINTERSUN / Time I", "No.03 : AGE OF ARTEMIS / Overcoming Limits"]], ["Burrn! Style", ["GROUP ： ACCEPT", "VOCALIST ： Michael Kiske", "GUITARIST ： Richie Faulkner (JUDAS PRIEST)", "BASSIST ： Felipe Andreoli (ANGRA, KIKO LOUREIRO)", "DRUMMER ： Jason Bowld (AXEWOUND, PITCHSHIFTER)", "KEYBORDIST ： Jon Lord (Organ/ex-DEEP PURPLE)", "LIVE PERFORMANCE IN JAPAN ： UNISONIC", "BEST ALBUM ： STONE SOUR / House of Gold & Bones Part 1", "BEST TUNE ： AGE OF ARTEMIS / Overcoming Limits / #2. Echoes Within", "BEST SONGWRITER ： Erik Martensson (Vo,Gt/ECLIPSE)", "BRIGHTEST HOPE ： AGE OF ARTEMIS", "BEST ALBUM COVER ： THERION / Les Fleurs Du Mal [Degipack]", "BEST DVD ： STEEL PANTHER / British Invasion", "SHINING STAR ： --", "PLEASURE ： UNISONIC の来日。", "BORN ： Mark Reale (Gt/RIOT), Jon Lord (Organ/ex-DEEP PURPLE) の急逝。"]]]}, "2013": {"albums": [[1, "STEVEN WILSON", "Raven That Refused to Sing", 92, 920], [2, "HELL", "Curse & Chapter", 92, 960], [3, "FIND ME", "Wings of Love", 91, 949], [4, "PLACE VENDOME", "Thunder in the Distance", 89, 956], [5, "STRYPER", "No More Hell to Pay", 87, 955], [6, "NAUTILUZ", "Leaving All Behind", 87, 941], [7, "STONE SOUR", "House of Gold & Bones Part 2", 95, 924], [8, "AVANTASIA", "Mystery of Time", 85, 926], [9, "GOLDEN RESURRECTION", "One Voice for the Kingdom", 88, 913], [10, "ORPHANED LAND", "All Is One", 79, 942]], "departments": [["Best Tunes", ["No.01 : BLACKMORE’S NIGHT / Dancer and the Moon / #13. Carry On... Jon", "No.02 : HELLOWEEN / Straight Out of Hell / #11. Years", "No.03 : IHSAHN / Das Seelenbrechen / #2. Regen", "No.04 : ANGELICA / Thrive / #1. Breaking My Heart", "No.05 : ALMAH / Unfold / #8. Believer", "No.06 : MASTERPLAN / Novum Initium / #4. Black Night of Magic", "No.07 : FERGIE FREDERIKSEN / Any Given Moment / #8. Any Given Moment", "No.08 : W.E.T. / Rise Up / #13. Victorius [Japanese Bonus Track]", "No.09 : DREAM THEATER / Dream Theater / #2. The Enemy Inside", "No.10 : ARC ANGEL / Harlequins of Light / #2. As Far As the Eye Can See"]], ["Best Cover Songs", ["No.01 : FERGIE FREDERIKSEN / Any Given Moment / #11. Angel Don't Cry"]], ["Best Artworks", ["No.01 : STEVEN WILSON / Raven That Refused to Sing", "No.02 : TIMO TOLKKI’S AVALON / A Metal Opera – The Land of New Hope", "No.03 : AVANTASIA / Mystery of Time"]], ["Burrn! Style", ["GROUP ： KISS", "VOCALIST ： Robbie La Blanc (FIND ME, BLANC FACES)", "GUITARIST ： John Petrucci (DREAM THEATER)", "BASSIST ： Billy Sheehan (THE WINELY DOGS)", "DRUMMER ： Mike Mangini (DREAM THEATER)", "KEYBORDIST ： Jordan Rudess (DREAM THETER and Solo)", "LIVE PERFORMANCE IN JAPAN ： KISS", "BEST ALBUM ： STEVEN WILSON / Raven That Refused to Sing", "BEST TUNE ： BLACKMORE’S NIGHT / Dancer and the Moon / #13. Carry On... Jon", "BEST SONGWRITER ： Alessandro Del Vecchio (PLACE VENDOME, FIND ME etc...)", "BRIGHTEST HOPE ： NAUTILUZ", "BEST ALBUM COVER ： CHILDREN OF BODOM / Halo of Blood", "BEST DVD ： DREAM THEATER / Live at Luna Park", "SHINING STAR ： KISS", "PLEASURE ： IHSAHN の来日。", "BORN ： Kai Hansen (GAMMA RAY, ex-HELLOWEEN) らの所有する Hammer Studio が火事で全焼。"]]]}, "2014": {"albums": [[1, "UNISONIC", "Light of Dawn", 94, -1], [2, "ACCEPT", "Blind Rage", 92, -1], [3, "SABATON", "Heroes", 89, 973], [4, "RIOT V", "Unleash the Fire", 90, -1], [5, "THREE LIONS", "Three Lions", 88, 975], [6, "WORK OF ART", "Framework", 87, -1], [7, "ARCH ENEMY", "War Eternal", 88, -1], [8, "OPETH", "Pale Communion", 85, -1], [9, "SECRET", "The End of the Road", 86, -1], [10, "ALIEN", "Eternity", 88, -1]], "departments": [["Best Tunes", ["No.01 : NIGHT RANGER / HIGH ROAD #1. High Road", "No.02 : UNISONIC / For the Kingdom / #2. You Come Undone (EP exclusive track)", "No.03 : NOTURALL / NOTURALL / #2. Nocturnal Humans Side (feat. Russell Allen)", "No.04 : GAMMA RAY / Empire of the Undead / #10. I Will Return", "No.05 : EDGUY / Space Police - Defenders of the Crown / Disc2-#1. England", "No.06 : PINK FLOYD / The Endless River / #18. Louder Than Words", "No.07 : PRIMAL FEAR / Delivering the Black / #10.Inseminoid", "No.08 : HARMONY / Theatre of Redemption / #10.In Search of", "No.09 : DRAGONFORCE / Maximum Overload / #5. Symphony of the Night", "No.10 : 橋本仁 / STAND PROUD / #1. Stand Proud"]], ["Best Cover Songs", ["No.01 : V.A. / RONNIE JAMES DIO - This is Your Life / #13. Ronnie Rising Medley [Metallica]", "No.02 : EDGUY / Space Police - Defenders of the Crown / #6. Rock Me Amadeus", "No.03 : STAN BUSH / The Ultimate / #7. Thunder in Your Heart"]], ["Best Artworks", ["No.01 : PINK FLOYD / The Endless River", "No.02 : STEEL PANTHER / All You Can Eat", "No.03 : SLIPKNOT / .5: The Gray Chapter"]], ["Burrn! Style", ["GROUP ： MANOWAR", "VOCALIST ： Daniel Heiman (HARMONY)", "GUITARIST ： Brad Gillis (NIGHT RANGER)", "BASSIST ： Joey DeMaio (MANOWAR)", "DRUMMER ： Kosta Zafiriou (UNISONIC)", "KEYBORDIST ： Jordan Rudess", "LIVE PERFORMANCE IN JAPAN ： MANOWAR", "BEST ALBUM ： UNISONIC / Light of Dawn", "BEST TUNE ： UNISONIC / Light of Dawn / #2. Your Time Has Come", "BEST SONGWRITER ： Dennis Ward (UNISONIC)", "BRIGHTEST HOPE ： ARION", "BEST ALBUM COVER ： PINK FLOYD / The Endless River", "BEST DVD ： -", "SHINING STAR ： Todd Michael Hall (RIOT V)", "PLEASURE ： MANOWAR 来日", "BORN ： -"]]]}, "2017": {"albums": [[1, "THE NIGHT FLIGHT ORCHESTRA", "Amber Galactic", null, -1], [2, "KREATOR", "Gods of Violence", null, -1], [3, "FIREWIND", "Immortals", null, -1], [4, "BEAST IN BLACK", "Berserker", null, -1], [5, "ARCH ENEMY", "Will to Power", null, -1], [6, "PANZER", "Fatal Command", null, -1], [7, "ADAGIO", "Life", null, -1], [8, "ACCEPT", "The Rise of Chaos", null, -1], [9, "NOCTURNAL RITES", "Phoenix", null, -1], [10, "ART NATION", "Liberation", null, -1]], "departments": [["Best Tunes", ["No.01 : PLACE VENDOME / Close to the Sun / #7. Light Before the Dark", "No.02 : RAGE / Seasons of the Black / #4. Time Will Tell", "No.03 : HELLOWEEN / Pumpkins United / #1. Pumpking United", "No.04 : STEEL PANTHER / Lower the Bar / #11. She's Tight", "No.05 : SECRET SPHERE / The Nature of Time / #4. Courage", "No.06 : LIONVILLE / The World of Fools / #1. I Will Wait", "No.07 : ADRENALINE RUSH / Soul Survivor / #5. Stand My Ground", "No.08 : MARTY FRIEDMAN / Wall of Sound / #10. Miracle", "No.09 : PINK CREAM69 / Headstrong / #6. Path of Destiny", "No.10 : STONR SOUR / Hydrograd / #5. Song #3"]], ["Best Cover Songs", ["No.01 : MASTERPLAN / Pumpkings / #10. The Dark Ride"]], ["Best Artworks", ["No.01 : PANZER / Fatal Command", "No.02 : PRIDE OF LIONS / Fearless"]], ["Burrn! Style", ["GROUP ： HELLOWEEN (Pumpkins United)", "VOCALIST ： Yannis Papadopoulos (BEAST IN BLACK)", "GUITARIST ： Sami Yli-Sirniö (KREATOR)", "BASSIST ： Sharlee D'Angelo (ARCH ENEMY, THE NIGHT FLIGHT ORCHESTRA)", "DRUMMER ： Trym (EMPEROR)", "KEYBORDIST ： Jens Johansson", "LIVE PERFORMANCE IN JAPAN ： FAIR WARNING", "BEST ALBUM ： THE NIGHT FLIGHT ORCHESTRA / Amber Galactic", "BEST TUNE ： PLACE VENDOME / Close to the Sun / #7. Light Before the Dark", "BEST SONGWRITER ： Anton Kabanen (BEAST IN BLACK)", "BRIGHTEST HOPE ： BEAST IN BLACK", "BEST ALBUM COVER ： PANZER / Fatal Command", "BEST DVD ： -", "SHINING STAR ： Michael Kiske", "PLEASURE ： -", "BORN ： -"]]]}};
const SLUGS = {"464":"caravan-3rd","509":"ufo-3rd","630":"scorpions-03rd","631":"scorpions-04th","632":"scorpions-05th","702":"pink_floyd-08th","956":"rainbow-2nd","957":"rainbow-2nd_os","958":"rainbow-3rd","993":"queen-01st","994":"queen-02nd","995":"queen-03rd","996":"queen-04th","997":"queen-05th","998":"queen-06th","1055":"judas_priest-03rd","1056":"judas_priest-04th","507":"praying_mantis-1st","555":"msg-1st","606":"loudness-3rd","693":"black_sabbath-9th","759":"electric_sun-1st","760":"electric_sun-2nd","915":"iron_maiden-01st","916":"iron_maiden-03rd","959":"rainbow-4th","960":"rainbow-5th","961":"rainbow-6th","999":"queen-07th","1000":"queen-08th","1001":"queen-09th","1002":"queen-10th","1043":"manowar-01st","1057":"judas_priest-05th","1058":"judas_priest-05th_live","1059":"judas_priest-06th","1060":"judas_priest-08th","368":"europe-3rd","572":"alcatrazz-1st","684":"dio-1st","685":"dio-2nd","686":"dio-3rd","761":"electric_sun-3rd","772":"pretty_maids-00th","773":"pretty_maids-01st","917":"iron_maiden-04th","918":"iron_maiden-05th","938":"yngwie-03rd","939":"yngwie-01st","962":"rainbow-7th","981":"megadeth-01st","1003":"queen-11th","1004":"queen-12th","1044":"manowar-02nd","1045":"manowar-03rd","1046":"manowar-04th","1061":"judas_priest-09th","366":"slayer-03rd","413":"x_japan-1st","485":"stryper-3rd","530":"tony_macalpine-2nd","687":"dio-4th","774":"pretty_maids-02nd","797":"blind_guardian-1st","807":"queensryche-03rd","882":"guns_n_roses-1st","919":"iron_maiden-06th","920":"iron_maiden-07th","937":"yngwie-04th","940":"helloween-01st","941":"helloween-02nd","982":"megadeth-02nd","983":"megadeth-03rd","1047":"manowar-05th","1048":"manowar-06th","1062":"judas_priest-11th","1150":"talk_of_the_town_1st","357":"riot-6th","414":"x_japan-2nd","473":"marty_friedman-1st","514":"gammaray-01st","569":"aina-3rd","607":"loudness-8th","688":"dio-5th","741":"pink_cream69-01st","775":"pretty_maids-03rd","776":"pretty_maids-04ep","893":"stratovarius-01st","921":"iron_maiden-08th","936":"yngwie-05th","942":"helloween-03rd","984":"megadeth-04th","991":"alien-1st","1005":"queen-13th","1006":"queen-14th","1032":"dream_theater-01st","1063":"judas_priest-12th","415":"x_japan-3rd","454":"warrant-3rd","459":"chroming_rose-1st","515":"gammaray-02nd","616":"fair_warning-1st","756":"robby_valentine-1st","777":"pretty_maids-04th","778":"pretty_maids-05ep","798":"blind_guardian-4th","860":"angra-1st","883":"guns_n_roses-2nd","884":"guns_n_roses-3rd","894":"stratovarius-02nd","922":"iron_maiden-09th","935":"yngwie-06th","943":"helloween-04th","944":"helloween-05th","985":"megadeth-05th","1033":"dream_theater-02nd","1049":"manowar-07th","390":"emperor-1st","416":"x_japan-aol","443":"glenn_hughes-4th","516":"gammaray-03rd","689":"dio-6th","703":"pink_floyd-14th","757":"robby_valentine-2nd","779":"pretty_maids-05th","780":"pretty_maids-06th","814":"zeno-1st","815":"zeno-1st_logy","885":"guns_n_roses-3rd_sftd","895":"stratovarius-03rd","896":"stratovarius-04th","934":"yngwie-07th","945":"helloween-06th","986":"megadeth-06th","1034":"dream_theater-03rd","1273":"thomas_vikstrom-1st","1418":"fortune-1st","7":"uli_jon_roth-1996_pttsl","417":"x_japan-4th","517":"gammaray-04th","577":"amorphis-02nd","614":"fair_warning-3rd","615":"fair_warning-2nd","628":"dark_tranquillity-2nd","690":"dio-7th","758":"robby_valentine-3rd","781":"pretty_maids-06th_live","839":"blackmores_night-1st","861":"angra-2nd","897":"stratovarius-05th","932":"yngwie-08th_inspi","933":"yngwie-08th","946":"helloween-07th","963":"rainbow-8th","1007":"queen-15th","1050":"manowar-08th","1306":"brazen_abbot-1st","391":"emperor-2nd","455":"winter_rose-1st","518":"gammaray-05th","584":"armageddon-1st","585":"artension-2nd","655":"rhapsody-1st","673":"kamelot-3rd","711":"andi_deris-1st","782":"pretty_maids-07th","816":"zeno-2nd","849":"primal_fear-01st","866":"children_of_bodom-1st","873":"arch_enemy-2nd","878":"symphony_x-4th","898":"stratovarius-06th","930":"yngwie-09th_mille","931":"yngwie-09th","947":"helloween-08th","987":"megadeth-07th","1035":"dream_theater-04th","389":"naglfar-2nd","392":"emperor-3rd","502":"dc_cooper-1st","519":"gammaray-06th","523":"freedom_call-1st","562":"sinergy-1st","656":"rhapsody-2nd","674":"kamelot-4th","724":"labyrinth-2nd","727":"in_flames-04th","783":"pretty_maids-08th","784":"pretty_maids-07th_best","790":"slipknot-1st","829":"nocturnal_rites-03rd","850":"primal_fear-02nd","862":"angra-3rd","867":"children_of_bodom-2nd","874":"arch_enemy-3rd","899":"stratovarius-07th","1292":"silent_memorial-1st","410":"sex_machineguns-2nd","586":"at_vance-2nd","612":"fair_warning-4th","613":"fair_warning-3th_ep","619":"halford-1st","657":"rhapsody-3rd","700":"pain_of_salvation-3rd","708":"luca_turilli-1st","712":"andi_deris-2nd","732":"silent_force-1st","755":"vision_divine-1st","786":"pretty_maids-09th","830":"nocturnal_rites-04th","843":"sonata_arctica-1st","879":"symphony_x-5th","900":"stratovarius-08th","923":"iron_maiden-12th","929":"yngwie-10th","948":"helloween-09th","1036":"dream_theater-05th","383":"dimmu_borgir-5th","393":"emperor-4th","431":"jessica_andrews-2nd","469":"millenium-3rd","520":"gammaray-07th","524":"freedom_call-2nd","574":"allegro-1st","578":"andromeda-1st","587":"athena-3rd","618":"halford-1st_live","636":"avantasia-1st","675":"kamelot-5th","695":"lost_horizon-1st","762":"adagio-1st","791":"slipknot-2nd","844":"sonata_arctica-2nd","851":"primal_fear-03rd","868":"children_of_bodom-3rd","875":"arch_enemy-4th","1064":"judas_priest-14th","397":"heavenly-2nd","463":"cryonic_temple-1st","483":"timo_tolkki-2nd","525":"freedom_call-3rd","617":"halford-2nd","658":"rhapsody-4th_1","659":"rhapsody-4th_2","713":"norther-1st","737":"time_requiem-1st","743":"dreamtale-1st","765":"axenstar-1st","787":"pretty_maids-10th","803":"shaman-01st","811":"dreamtide-01st","831":"nocturnal_rites-05th","863":"angra-4th","928":"yngwie-12th","1037":"dream_theater-06th","1051":"manowar-09th","1052":"manowar-09th_1_mcd","565":"supared-1st","676":"kamelot-6th","696":"lost_horizon-2nd","697":"masterplan-1st","709":"luca_turilli-2nd","719":"onmyoza-04th","725":"labyrinth-4th","739":"twilightning-1st","749":"dionysus-1st","763":"adagio-2nd","794":"rob_rock-2nd","804":"shaman-01st_dvd","812":"dreamtide-02nd","835":"dragonforce-1st","845":"sonata_arctica-3rd","869":"children_of_bodom-4th","880":"symphony_x-6th","901":"stratovarius-09th","924":"iron_maiden-13th","949":"helloween-10th","384":"dimmu_borgir-6th","396":"heavenly-3rd","445":"guardians_of_time-2nd","546":"balance_of_power-5th","550":"luciferion-2nd","568":"after_forever-3rd","570":"aina_tmo-1st","575":"altaria-1st","720":"onmyoza-05th","738":"time_requiem-2nd","750":"dionysus-2nd","754":"vision_divine-3rd","766":"axenstar-2nd","792":"slipknot-3rd","800":"dark_moor-04th","832":"nocturnal_rites-06th","836":"dragonforce-2nd","852":"primal_fear-05th","902":"stratovarius-10th","1038":"dream_theater-07th","456":"celesty-2nd","497":"eyes_of_shiva-1st","527":"thalion-1st","566":"within_temptation-3rd","579":"unearth-2nd","582":"anorexia_nervosa-4th","596":"stormlord-3rd","600":"kotipelto-2nd","608":"lunatica-2nd","660":"rhapsody-5th_ep","661":"rhapsody-5th","680":"dgm-5th","733":"silent_force-3rd","740":"twilightning-2nd","745":"dragonland-3rd","748":"divinefire-1st","846":"sonata_arctica-4th","864":"angra-5th","872":"therion-09_10th","988":"megadeth-10th","429":"iron_mask-2nd","444":"grave_digger-12th","461":"concept-2nd","512":"derdian-1st","528":"theory_of_a_deadman-2nd","529":"to_die_for-4th","563":"soilwork-6th","583":"aquaria-1st","594":"starbreaker-1st","629":"dark_tranquillity-7th","677":"kamelot-7th","698":"masterplan-2nd","726":"labyrinth-5th","744":"dreamtale-3rd","805":"shaman-02nd","855":"galneryus-2nd","927":"yngwie-13th","1040":"dream_theater-07th_notb","1065":"judas_priest-15th","1151":"john_petrucci-1st","419":"vanishing_point-3rd","436":"hawaiian6-2nd","450":"wingdom-1st","484":"tribuzy-1st","513":"double_dealer-3rd","541":"royal_hunt-08th","542":"royal_hunt-08th_live","558":"secret_sphere-4th","559":"sentenced-8th","560":"serpent-1st","588":"biomechanical-2nd","589":"blitzkrieg-7th","592":"bruce_dickinson-6th","721":"onmyoza-06th","751":"avenged_sevenfold-3rd","767":"axenstar-3rd","817":"zeno-2nd_logy","876":"arch_enemy-6th","950":"helloween-10th_ep","1039":"dream_theater-08th","344":"heed-1st","438":"him-5th","471":"michele_luppi-1st","487":"place_vendome-1st","488":"last_autumns_dream-03rd","521":"gammaray-08th","571":"akira_kajiyama_jlt-1st","635":"allen_lande-1st","647":"bon_jovi-09th","715":"opeth-08th","735":"the_rasmus-6th","764":"adagio-3rd","795":"rob_rock-3rd","833":"nocturnal_rites-07th","853":"primal_fear-06th","870":"children_of_bodom-5th","903":"stratovarius-11th","951":"helloween-11th","992":"alien-5th","1066":"judas_priest-15th_live-dvd","351":"richie_kotzen-gundam","388":"dragonlord-2nd","411":"porcupine_tree-08th","434":"kalmah-4th","440":"hyde-3rd","458":"charon-5th","470":"minds_eye-4th","474":"manigance-3rd","479":"ihsahn-1st","510":"david_gilmour-3rd","539":"rage-18th","547":"beyond_fear-1st","554":"lovex-1st","648":"bullet_for_my_valentine-1st","682":"edguy-07th","691":"the_poodles-1st","728":"in_flames-08th","808":"queensryche-09th","837":"dragonforce-3rd","840":"blackmores_night-5th","365":"disarmonia_mundi-3rd","367":"slayer-09th","423":"persefone-2nd","433":"john_west-4th","441":"fairyland-2nd","452":"wig_wam-1st","453":"wig_wam-2nd","457":"cellador-1st","462":"cori_yarckin-1st","551":"lamb_of_god-4th","580":"unearth-3rd","595":"stone_sour-2nd","604":"michael_kiske-3rd","609":"lunatica-3rd","610":"fair_warning-5th","611":"fair_warning-4th_ep","642":"almah-1st","710":"luca_turilli-3rd","717":"obsession-3rd","856":"galneryus-3rd","355":"rain-2nd","395":"heavenly-4th","398":"hearse-4th","408":"mastodon-3rd","424":"i_am_ghost-1st","451":"wuthering_heights-4th","506":"paul_stanley-2nd","553":"lacrimas_profundere-7th","598":"sunstorm-1st","602":"firewind-4th","662":"rhapsody-6th","746":"dragonland-4th","799":"blind_guardian-8th","809":"queensryche-09th_om-2cd","818":"zeno-3rd","865":"angra-6th","925":"iron_maiden-14th","952":"helloween-11th_1ep","1041":"dream_theater-08th_score","1053":"manowar-09th_2_ep","22":"uli_jon_roth-2007_best","403":"the_answer-1st","425":"ian_gillan-re_rec","442":"flyleaf-1st","486":"saxon-17th","489":"last_autumns_dream-04th","508":"pride_of_lions-3rd","549":"jorn-4th_cover","552":"lordi-3rd","567":"within_temptation-4th","650":"demon_kogure-cover","678":"kamelot-8th_live","699":"masterplan-3rd","701":"pain_of_salvation-6th","730":"sinner-14th","734":"silent_force-4th","742":"pink_cream69-10th","788":"pretty_maids-11th","841":"blackmores_night-5th_xmas","953":"helloween-11th_2live","358":"ozzy_osbourne-09th","387":"dimmu_borgir-7th","495":"ensiferum-3rd","526":"freedom_call-5th","556":"sanctity-1st","564":"skylark-8th","581":"annihilator-12th","590":"bloodbound-2nd","593":"stan_bush-10th","601":"kotipelto-3rd","634":"allen_lande-2nd","651":"nuclear_blast_allstars-1st","681":"dgm-6th","694":"black_sabbath-dio_years","801":"dark_moor-06th","847":"sonata_arctica-4th_mcd","848":"sonata_arctica-5th","989":"megadeth-11th","1042":"dream_theater-09th","1054":"manowar-10th","354":"ride_the_sky-1st","404":"agnes-1st","426":"iced_earth-08th","430":"iron_savior-6th","447":"andre_matos-1st","460":"circus_maximus-2nd","472":"los_angeles-1st","501":"david_readman-1st","576":"amarans_plight-1st","633":"scorpions-15th","644":"ari_koivunen-1st","646":"bon_jovi-10th","679":"kamelot-8th","722":"onmyoza-07th","796":"rob_rock-4th","810":"queensryche-09th_om1_2-live","834":"nocturnal_rites-08th","857":"galneryus-4th","877":"arch_enemy-7th","881":"symphony_x-7th","418":"vindictiv-1st","476":"nightwish-6th","477":"sixx_am-1st","478":"northern_kings-1st","481":"astral_doors-4th","490":"last_autumns_dream-05th","522":"gammaray-09th","557":"sebastian_bach-1st","637":"avantasia-3rd_ep-1","638":"avantasia-3rd_ep-2","639":"avantasia-3rd","649":"bullet_for_my_valentine-2nd","652":"nuclear_blast_allstars-2nd","692":"the_poodles-2nd","752":"avenged_sevenfold-4th","753":"vision_divine-5th","806":"shaman-03rd","854":"primal_fear-07th","954":"helloween-11th_3ep","955":"helloween-12th","379":"alestorm-captain-morgans-revenge","421":"stormwarrior-3rd","449":"whitesnake-10th","466":"dokken-10th","480":"ihsahn-2nd","482":"terasbetoni-3rd","499":"emir_hot-1st","505":"paul_gilbert-8th","511":"def_leppard-9th","540":"rage-19th","543":"royal_hunt-09th","573":"all_ends-1st","605":"michael_kiske-pidw","714":"norther-5th","718":"obsession-3rd_sp","729":"in_flames-09th","813":"dreamtide-03rd","858":"galneryus-4th_alsatia","871":"children_of_bodom-6th","1125":"work_of_art-1st","25":"uli_jon_roth-2008_uads","70":"keep_of_kalessin-4th","352":"revolution_renaissance-1st","353":"ross_the_boss-1st","399":"headhunter-4th","428":"incrave-2nd","435":"harem_scarem-11th","500":"dawn_of_destiny-2nd","544":"black_tide-1st","545":"blessed_by_a_broken_heart-2nd","599":"symphonity-2nd","603":"firewind-5th","716":"opeth-09th","723":"onmyoza-08th","747":"divinefire-4th","793":"slipknot-4th","838":"dragonforce-4th","842":"blackmores_night-6th","859":"galneryus-5th","1067":"judas_priest-16th","62":"abigail_williams-1st","356":"ramos_hugo-1st","382":"cradle_of_filth-08th","420":"unsun-1st","427":"in_this_moment-2nd","432":"jimi_jamison-3rd","439":"honeymoon_suite-7th","446":"guillotine-2nd","448":"metallica-9th","465":"driver-1st","467":"edens_curse-2nd","468":"eclipse-3rd","531":"trivium-4th","561":"seventh_wonder-3rd","591":"bob_catley-6th","643":"almah-2nd","731":"sinner-15th","736":"the_rasmus-7th","926":"yngwie-14th","1008":"queen-16th","258":"gwyllion-2nd","282":"astra-2nd","313":"saxon-18th","336":"last_autumns_dream-06th","339":"bad_habit-5th","340":"northern_kings-2nd","342":"adagio-4th","346":"sirenia-4th","347":"vision_divine-6th","380":"kreator-12th","400":"harmony-2nd","422":"steelheart-4th","437":"hibria-2nd","475":"nickelback-6th","496":"evil_masquerade-4th","498":"eric_martin-mrvocal","597":"sturm_und_drang-2nd","683":"edguy-08th","802":"dark_moor-07th","886":"guns_n_roses-4th","115":"hardline-3rd","203":"age_sten_nilsen-2nd","298":"kiko_loureiro-3rd","304":"the_trophy-1st","309":"dgm-7th","312":"eric_martin-mrvocal2","314":"grave_digger-14th","315":"raven-12th","316":"wolf-5th","317":"bloodbound-3rd","320":"sunstorm-2nd","322":"hammerfall-7th","329":"anubis_gate-4th","330":"crystal_viper-2nd","335":"street_legal-2nd","337":"lunatica-4th","338":"queensryche-10th","343":"revolution_renaissance-2nd","345":"impellitteri-9th","407":"mastodon-4th","156":"vindictiv-2nd","163":"saint_deamon-2nd","243":"alestorm-2nd","291":"katsu_ohta-2nd","294":"pathosray-2nd","296":"roswell_six-1st","297":"jorn-6th","303":"the_poodles-3rd","308":"killing_touch-1st","323":"lions_share-6th","324":"primal_fear-08th","325":"marty_friedman-tj","331":"fairyland-3rd","332":"stratovarius-12th","333":"tim_ripper_owens-1st","334":"heaven_and_hell-1st","341":"place_vendome-2nd","381":"lacuna_coil-5th","401":"the_answer-2nd","406":"eternal_tears_of_sorrow-6th","158":"crash_the_system-1st","254":"constancia-1st","256":"amberian_dawn-2nd","275":"heartlyne-1st","288":"the_morning_after-1st","292":"magnum-14th","293":"mind_key-2nd","295":"chickenfoot-1st","299":"amoral-4th","300":"persefone-3rd","301":"praying_mantis-8th","302":"steel_panther-1st","305":"bibleblack-1st","306":"cains_offering-1st","307":"geff-1st","318":"dream_theater-10th","319":"fair_warning-6th","321":"trick_or_treat-2nd","361":"delain-2nd","645":"ari_koivunen-2nd","96":"metalium-8th","152":"outloud-1st","167":"salute-1st","246":"arch_enemy-7th_troae","260":"dawn_of_destiny-3rd","263":"ensiferum-4th","266":"gotthard-09th","281":"ace_frehley-2nd","283":"at_vance-8th","284":"seikima_2-sots","285":"sonata_arctica-6th","286":"megadeth-12th","287":"onmyoza-09th","289":"stryper-7th","290":"andre_matos-2nd","326":"richie_kotzen-16th","364":"mean_streak-1st","405":"leaves_eyes-3rd","409":"sex_machineguns-8th","412":"porcupine_tree-10th","79":"wet-1st","112":"wasp-14th","119":"jaded_heart-9th","126":"halford-3ws","134":"europe-8th","140":"bon_jovi-11th","269":"kiss-19th","327":"slayer-10th","328":"agnes-2nd","348":"missing_tide-1st","349":"house_of_lords-7th","350":"disarmonia_mundi-4th","359":"armour-1st","360":"dark_illusion-2nd","362":"hartmann-3rd","363":"decadence-4th","369":"savage_circus-2nd","370":"heavenly-5th","394":"helloween-12th_unarmed","402":"cardiant-2nd","378":"liv_moon-1st","491":"last_autumns_dream-07th","492":"wig_wam-3rd","493":"astral_doors-5th","494":"dream_evil-5th","503":"iron_mask-3rd","504":"ihsahn-3rd","532":"blaze_bayley-5th","533":"freedom_call-6th","534":"gammaray-10th","535":"him-7th","536":"keel-7th","537":"rage-20th","538":"royal_hunt-10th","621":"white_wizzard-1st","624":"munity_within-1st","626":"giant-4th","654":"orianthi-2nd","668":"serpentine-1st","670":"sora-2nd","620":"scorpions-16th","622":"treat-6th","623":"reckless_love-1st","625":"dark_tranquillity-9th","627":"charred_walls_of_the_damned-1st","640":"avantasia-4th","641":"avantasia-5th","653":"jeff_beck-14th","665":"auras-1st","666":"bullet_for_my_valentine-3rd","667":"rhapsody_of_fire-7th","669":"sinbreed-1st","672":"wuthering_heights-5th","704":"crazy_lixx-2nd","705":"heat-2nd","707":"slash-1st","770":"opera_magna-2nd","820":"ancient_bards-1st","822":"ratt-7th","967":"audiovision-2nd","663":"annihilator-13th","664":"as_i_lay_dying-5th","671":"tarot-08th","706":"masterplan-4th","768":"pain_of_salvation-7th","789":"pretty_maids-12th","821":"ozzy_osbourne-10th","823":"keep_of_kalessin-5th","824":"liv_moon-1st_cover","825":"galneryus-6th","826":"jorn-6th_cover","827":"labyrinth-7th","887":"angra-7th","888":"blind_guardian-9th","890":"striker-1st","891":"avenged_sevenfold-5th","910":"paul_gilbert-9th","911":"shaman-4th","912":"soilwork-8th","979":"steelwing-1st","889":"iron_maiden-15th","904":"first_signal-1st","906":"grave_digger-15th","907":"kamelot-9th","908":"kiske_somerville-1st","909":"marty_friedman-9th","913":"stan_bush-11th","914":"stone_sour-3rd","964":"therion-12th","965":"helloween-13th","966":"dimmu_borgir-8th","968":"the_man-eating_tree-1st","970":"firewind-6th","971":"halford-4th","972":"blackmores_night-7th","973":"spiritual_beggars-7th","977":"aldious-1st","978":"accept-12th","980":"james_labrie-2nd","1015":"thaurorod-1st","974":"cradle_of_filth-09th","975":"yngwie-15th","976":"golden_resurrection-1st","990":"steel_seal-2nd","1010":"dark_moor-08th","1011":"seventh_wonder-4th","1012":"allen_lande-3rd","1013":"manowar-10th_bh-mmxi","1016":"hibria-3rd","1017":"stratovarius-13th","1018":"mr_big-7th","1019":"bad_habit-6th","1020":"last_autumns_dream-08th","1021":"sirenia-5th","1022":"ten-09th","1025":"scheepers-1st","1026":"turisas-3rd","1027":"children_of_bodom-7th","1076":"voodoo_circle-2nd","1079":"manigance-4th","1028":"pastore-1st","1029":"liv_moon-2nd","1030":"symfonia-1st","1031":"the_poodles-4th","1069":"divinefire-5th","1070":"bloodbound-4th","1071":"arch_enemy-8th","1072":"edens_curse-3rd","1073":"enbound-1st","1074":"stargazery-1st","1075":"stormwarrior-4th","1077":"whitesnake-11th","1078":"within_temptation-5th","1080":"sixx_am-2nd","1084":"amorphis-10th","1086":"amaranthe-1st","1088":"saxon-19th","1089":"symphony_x-8th","1100":"lionville-1st","1111":"hell-1st","1087":"rhapsody_of_fire-8th","1091":"outloud-2nd","1093":"in_flames-10th","1094":"trivium-5th","1102":"edguy-09th","1105":"sebastian_bach-2nd","1107":"animetal_usa-1st","1108":"sinner-16th","1109":"toby_hitchcock-1st","1112":"galneryus-7th","1114":"black_tide-2nd","1115":"dream_theater-11th","1116":"opeth-10th","1117":"pain_of_salvation-8th","1120":"steven_wilson-2nd","1122":"white_wizzard-2nd","1123":"wolfpakk-1st","1124":"work_of_art-2nd","1127":"almah-3rd","1129":"myrath-3rd","1110":"kimball_jamison-1st","1113":"morton-1st","1118":"megadeth-13th","1119":"steel_panther-2nd","1126":"riot-14th","1128":"royal_hunt-11th","1130":"fergie_frederiksen-2nd","1134":"golden_resurrection-2nd","1135":"the_magnificent-1st","1138":"onmyoza-10th","1139":"stephan_forte-1st","1142":"iron_savior-7th","1143":"iced_earth-10th","1148":"dragonland-5th-2","1149":"unisonic-0th_ep","1158":"nightwish-7th","1162":"primal_fear-09th","1165":"blessed_by_a_broken_heart-3rd","1199":"liv_moon-3rd","1415":"the_man-eating_tree-2nd","1152":"van_halen-12th","1159":"lavett-1st","1160":"unisonic-1st","1161":"rage-21th","1163":"kissin_dynamite-3rd","1166":"heat-3rd","1167":"jeff_loomis-2nd","1168":"jeff_scott_soto-5th","1169":"pretty_maids-12th_live","1174":"help_for_japan","1179":"dawn_of_destiny-4th","1180":"accept-13th","1182":"at_vance-9th","1183":"dragonforce-5th","1184":"dynazty-3rd","1187":"freedom_call-7th","1192":"human_temple-3rd","1198":"last_autumns_dream-09th","1208":"steelwing-2nd","1210":"storm_corrosion-1st","1171":"circus_maximus-3rd","1172":"ihsahn-4th","1181":"andre_matos-3rd","1185":"eclipse-4th","1186":"ensiferum-5th","1190":"gotthard-10th","1191":"hess-2nd","1193":"jaded_heart-10th","1196":"kiko_loureiro-4th","1200":"liv_moon-4th","1201":"loverboy_7th_rrsa","1202":"luca_turillis_rhapsody-1st","1204":"pride_of_lions-4th","1207":"slash-2nd","1211":"striker-2nd","1215":"vision_divine-7th","1228":"axewound-1st","1233":"firewind-7th","1236":"age_of_artemis-1st","1238":"sound_storm-2nd","1188":"galneryus-8th","1194":"jimi_jamison-4th","1195":"kamelot-10th","1197":"kiss-20th","1203":"obsession-4th","1205":"cradle_of_filth-10th","1206":"secret_sphere-7th","1209":"stone_sour-4th","1212":"ten-10th","1213":"therion-12th_chansons","1214":"trick_or_treat-3rd","1216":"wintersun-2nd","1218":"kotipelto_and_liimatainen-1st","1229":"manowar-11th","1234":"sturm_und_drang-3rd","1240":"helloween-14th","1241":"golden_resurrection-3rd","1242":"lionville-2nd","1250":"bullet_for_my_valentine-4th","1301":"last_autumns_dream-10th","1247":"stratovarius-14th","1248":"wet-2nd","1251":"saxon-20th","1252":"steven_wilson-3rd","1262":"fair_warning-7th","1263":"amorphis-11th","1264":"ghost_bc-2nd","1265":"stone_sour-5th","1267":"pretty_maids-13th","1268":"avantasia-6th","1269":"gammaray-10th_moc","1270":"amaranthe-2nd","1280":"chthonic-7th","1283":"dgm-8th","1284":"timo_tolkkis_avalon-1st","1285":"the_poodles-5th","1286":"megadeth-14th","1302":"leprous-3rd","1329":"him-8th","1364":"the_winery_dogs-1st","1278":"blackmores_night-8th","1279":"children_of_bodom-8th","1281":"dark_moor-09th","1300":"chasing_violets-2nd","1303":"nautiluz-1st","1304":"orphaned_land-5th","1305":"sirenia-6th","1320":"arc_angel-3rd","1322":"dream_theater-12th","1323":"fergie_frederiksen-3rd","1325":"james_labrie-3rd","1326":"turisas-4th","1327":"find_me-1st","1330":"trivium-6th","1331":"ihsahn-5th","1337":"masterplan-5th","1349":"hibria-4th","1351":"rhapsody_of_fire-9th","1353":"stryper-8th","1362":"place_vendome-3rd","1350":"angelica-1st","1361":"silent_force-5th","1363":"royal_hunt-12th","1365":"hell-2nd","1379":"primal_fear-10th","1380":"iron_savior-8th","1381":"almah-4th","1383":"ring_of_fire-4th","1384":"va_rjdtil","1398":"gammaray-11th","1399":"gotthard-11th","1400":"edguy-10th","1403":"freedom_call-8th","1404":"sinbreed-2nd","1413":"iced-earth-11th","1421":"steel_panther-3rd","1422":"sabaton-7th","1426":"stan_bush-12th","1427":"three_lions-1st","1439":"babymetal-1st","1412":"unisonic-1st_ep","1443":"uli_jon_roth-2015-sr"};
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
  const date = String(input.date != null ? input.date : (input.release_date || "")).trim();
  if (date && !/^\d{4}-(0[1-9]|1[0-2])(-(0[1-9]|[12]\d|3[01]))?$/.test(date)) {
    return { error: "date must be YYYY-MM or YYYY-MM-DD" };
  }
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


// D1無料枠の行読み上限対策: 公開一覧は2分キャッシュ
let pubCache = null;
async function publishedReviews(env, request) {
  if (pubCache && Date.now() - pubCache.at < 120000) return pubCache.rows;
  // エッジキャッシュ: isolateをまたいで共有される
  const cacheKey = new Request(new URL("/__cache/published-reviews", request.url));
  try {
    const hit = await caches.default.match(cacheKey);
    if (hit) {
      const rows = await hit.json();
      pubCache = { at: Date.now(), rows };
      return rows;
    }
  } catch (e) {}
  await ensureDb(env, request);
  // スナップショット1行だけ読む (984行読みを回避)
  let results = null;
  try {
    const snap = await env.DB.prepare("SELECT value FROM meta WHERE key = 'pub_snapshot'").first();
    if (snap && snap.value) results = JSON.parse(snap.value);
  } catch (e) {}
  if (!results) results = await rebuildSnapshot(env);
  pubCache = { at: Date.now(), rows: results };
  try {
    await caches.default.put(cacheKey, new Response(JSON.stringify(results), {
      headers: { "content-type": "application/json", "cache-control": "public, max-age=120" },
    }));
  } catch (e) {}
  return results;
}

async function rebuildSnapshot(env) {
  const { results } = await env.DB.prepare(
    `SELECT id, idx, artist, album, year, release_date, label, score, initial, artwork, slug
       FROM reviews WHERE status = 'publish' ORDER BY idx ASC`
  ).all();
  try {
    await env.DB.prepare(
      "INSERT INTO meta (key, value) VALUES ('pub_snapshot', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
    ).bind(JSON.stringify(results)).run();
  } catch (e) {}
  pubCache = { at: Date.now(), rows: results };
  return results;
}

async function publicReviews(env, request) {
  const results = await publishedReviews(env, request);
  return json(results.map(publicShape), 200, {
    "cache-control": "public, max-age=30",
  });
}

async function publicReviewBody(env, request, id) {
  if (!/^\d+$/.test(id)) return fail(400, "bad review id");
  await ensureDb(env, request);
  const row = await env.DB.prepare(
    "SELECT id, body FROM reviews WHERE id = ? AND status = 'publish'"
  ).bind(Number(id)).first();
  if (!row) return fail(404, "review not found");
  return json({ id: row.id, body: row.body }, 200, {
    "cache-control": "public, max-age=60",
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
/* Best of the Year (admin-entered years; older years are static)      */
/* ------------------------------------------------------------------ */

function bestYearLabel(year) {
  return "'" + String(year).slice(2);
}

function normalizeBest(input) {
  if (!input || typeof input !== "object") return { error: "JSON body required" };
  const albumsIn = Array.isArray(input.albums) ? input.albums : [];
  const deptsIn = Array.isArray(input.departments) ? input.departments : [];
  if (albumsIn.length > 30) return { error: "too many albums" };
  if (deptsIn.length > 30) return { error: "too many departments" };
  const albums = [];
  for (const a of albumsIn) {
    const artist = String((a && a.artist) || "").trim().slice(0, 200);
    const album = String((a && a.album) || "").trim().slice(0, 300);
    if (!artist || !album) return { error: "each album needs artist and album" };
    albums.push([albums.length + 1, artist, album, null, -1]);
  }
  const departments = [];
  for (const d of deptsIn) {
    const title = String((d && d.title) || "").trim().slice(0, 120);
    const lines = (Array.isArray(d && d.lines) ? d.lines : [])
      .map((x) => String(x || "").trim().slice(0, 500)).filter(Boolean).slice(0, 60);
    if (!title || !lines.length) return { error: "each department needs a title and lines" };
    departments.push([title, lines]);
  }
  if (!albums.length && !departments.length) return { error: "nothing to save" };
  return { value: { albums, departments } };
}

async function linkBestReviews(env, data) {
  const { results } = await env.DB.prepare(
    "SELECT idx, artist, album FROM reviews WHERE status = 'publish'"
  ).all();
  const norm = (t) => String(t || "").toLowerCase().replace(/[^a-z0-9]+/g, "");
  const byKey = new Map(results.map((r) => [norm(r.artist) + "|" + norm(r.album), r.idx]));
  for (const a of data.albums) {
    const idx = byKey.get(norm(a[1]) + "|" + norm(a[2]));
    a[4] = typeof idx === "number" ? idx : -1;
  }
  return data;
}

async function publicBest(env, request) {
  await ensureDb(env, request);
  const { results } = await env.DB.prepare(
    "SELECT year, data FROM best_years ORDER BY year ASC"
  ).all();
  const best = {};
  for (const row of results) {
    try {
      // Re-link on read so a review published after the best was saved
      // picks up its link/jacket without re-saving the best.
      best[bestYearLabel(row.year)] = await linkBestReviews(env, JSON.parse(row.data));
    } catch (e) {}
  }
  return json({ best }, 200, { "cache-control": "public, max-age=30" });
}

async function adminBestList(env, request) {
  await ensureDb(env, request);
  const { results } = await env.DB.prepare(
    "SELECT year, data, updated_at FROM best_years ORDER BY year ASC"
  ).all();
  return json({ years: results.map((row) => {
    let data = { albums: [], departments: [] };
    try { data = JSON.parse(row.data); } catch (e) {}
    return { year: row.year, data, updated_at: row.updated_at };
  }) });
}

async function adminBestSave(env, request, year) {
  if (!Number.isInteger(year) || year < 1900 || year > 2100) return fail(400, "bad year");
  const { value, error } = normalizeBest(await request.json().catch(() => null));
  if (error) return fail(400, error);
  await ensureDb(env, request);
  await linkBestReviews(env, value);
  await env.DB.prepare(
    `INSERT INTO best_years (year, data, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(year) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`
  ).bind(year, JSON.stringify(value), new Date().toISOString()).run();
  return json({ year, data: value });
}

async function adminBestDelete(env, request, year) {
  await ensureDb(env, request);
  const res = await env.DB.prepare("DELETE FROM best_years WHERE year = ?").bind(year).run();
  if (!res.meta || res.meta.changes !== 1) return fail(404, "year not found");
  return json({ deleted: year });
}


const DEFAULT_INFO_HTML = "<h3>当サイトについて</h3>\n    <h4>AvalonyxiA</h4>\n    <p>当サイト AvalonyxiA は metaluranus.com の管理人 Tk Abruzzi が自身の所有する HR/HM のディスク・レビューを行うウェブ・サイトです。</p>\n    <p>サイト名の AvalonyxiA は 'Avalon'、'Nyx'、'Gaia' の3つの単語を合わせた造語であり、既存のバンド、団体等とは一切関係ありません。Tobias Sammet's AVANTASIA と響きが似てるのは偶然です。</p>\n    <h4>管理人 Tk Abruzzi の嗜好</h4>\n    <p>HR/HM に分類され、主にメロディックなサウンドのものを好みますが、そうでない音楽性でも「カッコ良ければなんでもOK」な雑食タイプです。クラシックも好きなので、フレーズが引用されているのに気付くと大抵指摘します。</p>\n    <h3>レビューの構成・見方</h3>\n    <h4>アルバム・データ</h4>\n    <p>Label には入手した音源の発売元（レコード会社）を記入しています。ここ見れば書いたアルバムが日本盤なのか輸入盤なのか、分かる人には分かると思います。輸入盤を購入し、デジタル配信等でボーナス・トラックを入手することがありますが、その際はなるべく記載しています。ここ数年は購入するCDの大半は輸入盤です。</p>\n    <h4>レビュー本文</h4>\n    <p>気に入った曲名を挙げて印象や解説を記載した後で全体的な感想等を書くというスタイルです。</p>\n    <p>基本的には \"聴きこんでから\" 書くことにしているので、発売日の日のうちに更新したりすることはありません。また、月日を経てアルバムの評価が変化しても書き直すことはほとんどありません。</p>\n    <h4>評価</h4>\n    <p>100点満点。他のアルバムと比較しながらまず10段階で何点台にするか決め、1ケタ目で調整していく流れです。同じ年リリースのアルバムではなるべく同じ評価にならないようにしています。辛口、点数が厳しいなど言われる事が多々ありますが、それは他が高過ぎなだけだと思っています。</p>\n    <p>Uli Jon Roth、Ihsahn (EMPEROR)、Michael Kiske を始めとした、特別好きなミュージシャンが関わっていたりすると評価が高くなる傾向があります。また、アルバムへの期待値から、予期せぬ音楽性の変化があった等の理由で評価が極端に低くなることもあります。</p>\n    <p>一部 ∞ という評価がありますが、これについては極めて個人的かつ盲目的な感情によるもので、当サイトとしても「特殊な評価」という位置づけです。</p>\n    <h3>広告について</h3>\n    <h4>アフィリエイト</h4>\n    <p>レビュー記事には Apple Music、Amazon.co.jp 等へのリンクを貼っています。これらによる収益は全てサイト運営及びコンテンツ（レビュー）の充実化に使用します。</p>\n    <p>当サイトはAmazonアソシエイト・プログラムの参加者です。Amazon.co.jpを宣伝しリンクすることによってサイトが紹介料を獲得できる手段を提供することを目的に設定されたアフィリエイトプログラムです。</p>";
async function publicInfo(env, request) {
  await ensureDb(env, request);
  const row = await env.DB.prepare("SELECT value FROM meta WHERE key = 'info_html'").first();
  return json({ html: row && row.value ? row.value : DEFAULT_INFO_HTML }, 200,
    { "cache-control": "public, max-age=30" });
}
async function adminInfoSave(env, request) {
  const input = await request.json().catch(() => null);
  const html = String((input && input.html) || "");
  if (!html.trim() || html.length > 100000) return fail(400, "html required (max 100000 chars)");
  await ensureDb(env, request);
  await env.DB.prepare(
    "INSERT INTO meta (key, value) VALUES ('info_html', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
  ).bind(html).run();
  return json({ ok: true });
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
      await rebuildSnapshot(env).catch(() => {});
      return adminGet(env, request, row.id);
    } catch (e) {
      if (!/UNIQUE|PRIMARY KEY/i.test(String(e && e.message))) throw e;
    }
  }
  return fail(409, "could not allocate a new id");
}

async function adminUpdate(env, request, id) {
  await ensureDb(env, request);
  const existing = await env.DB.prepare("SELECT id, status FROM reviews WHERE id = ?").bind(id).first();
  if (!existing) return fail(404, "review not found");
  const { value, error } = normalizeReview(await request.json().catch(() => null));
  if (error) return fail(400, error);
  if (await slugTaken(env, value.slug, id)) return fail(400, "slug already in use");
  // 公開順: 下書き→公開の瞬間に末尾へ移す (idx が掲載順)
  if (existing.status !== "publish" && value.status === "publish") {
    const m = await env.DB.prepare("SELECT COALESCE(MAX(idx), -1) + 1 AS idx FROM reviews").first();
    await env.DB.prepare("UPDATE reviews SET idx = ? WHERE id = ?").bind(m.idx, id).run();
  }
  await env.DB.prepare(
    `UPDATE reviews SET artist = ?, album = ?, year = ?, release_date = ?, label = ?, score = ?,
       initial = ?, artwork = ?, body = ?, status = ?, slug = ?, updated_at = ?
     WHERE id = ?`
  ).bind(value.artist, value.album, value.year, value.date, value.label, value.score,
         value.initial, value.artwork, value.body, value.status, value.slug,
         new Date().toISOString(), id).run();
  await rebuildSnapshot(env).catch(() => {});
  return adminGet(env, request, id);
}

async function adminDelete(env, request, id) {
  await ensureDb(env, request);
  const res = await env.DB.prepare("DELETE FROM reviews WHERE id = ?").bind(id).run();
  const changed = res && res.meta ? res.meta.changes : 0;
  if (!changed) return fail(404, "review not found");
  await rebuildSnapshot(env).catch(() => {});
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
  if (await slugTaken(env, value.slug, null)) return fail(400, "slug already in use");
  if (jacket) await insertJacket(env, jacket);

  const now = new Date().toISOString();
  for (let attempt = 0; attempt < 3; attempt++) {
    const row = await env.DB.prepare(
      "SELECT COALESCE(MAX(id), 0) + 1 AS id, COALESCE(MAX(idx), -1) + 1 AS idx FROM reviews"
    ).first();
    try {
      await env.DB.prepare(
        `INSERT INTO reviews
           (id, idx, artist, album, year, release_date, label, score, initial, artwork, body, status, slug, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?)`
      ).bind(row.id, row.idx, value.artist, value.album, value.year, value.date, value.label,
             value.score, value.initial, value.artwork, value.body, value.slug, now).run();
      return json({
        id: row.id,
        slug: value.slug || slugify(value.artist + " " + value.album) + "-" + row.id,
        status: "draft",
        artwork: value.artwork,
        date: value.date,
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
  const rawDate = input.date != null ? input.date : input.release_date;
  if (rawDate != null) {
    const date = String(rawDate).trim();
    if (date && !/^\d{4}-(0[1-9]|1[0-2])(-(0[1-9]|[12]\d|3[01]))?$/.test(date)) {
      return fail(400, "date must be YYYY-MM or YYYY-MM-DD");
    }
    sets.push("release_date = ?");
    binds.push(date);
  }
  let slug = null;
  if (input.slug != null) {
    slug = String(input.slug).trim().toLowerCase();
    if (slug && !/^[a-z0-9][a-z0-9_-]{0,119}$/.test(slug)) {
      return fail(400, "slug must be lowercase letters, digits, - or _");
    }
    sets.push("slug = ?");
    binds.push(slug);
  }
  let artwork = null;
  if (input.artwork != null) {
    artwork = String(input.artwork).trim();
    if (artwork.length > 255 || /[<>"'\s]/.test(artwork) || artwork.includes("..")) {
      return fail(400, "artwork must be a plain filename or upload:<name>");
    }
  }
  let jacket = null;
  if (input.jacket != null) {
    jacket = decodeJacket(input.jacket);
    if (jacket.error) return fail(jacket.status, jacket.error);
    artwork = "upload:" + jacket.name;
  }
  if (artwork != null) {
    sets.push("artwork = ?");
    binds.push(artwork);
  }
  if (!sets.length) return fail(400, "nothing to update");
  await ensureDb(env, request);
  const draft = await env.DB.prepare(
    "SELECT id FROM reviews WHERE id = ? AND status = 'draft'"
  ).bind(id).first();
  if (!draft) return fail(404, "draft not found");
  if (slug && await slugTaken(env, slug, id)) return fail(400, "slug already in use");
  if (jacket) await insertJacket(env, jacket);
  // Drafts only: a published review can never be touched through here.
  const res = await env.DB.prepare(
    `UPDATE reviews SET ${sets.join(", ")}, updated_at = ? WHERE id = ? AND status = 'draft'`
  ).bind(...binds, new Date().toISOString(), id).run();
  if (!res.meta || res.meta.changes !== 1) return fail(404, "draft not found");
  return json({ id, status: "draft", updated: true, artwork, slug });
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
  if (path === "/api/admin/info") {
    if (method === "GET") return publicInfo(env, request);
    if (method === "PUT") return adminInfoSave(env, request);
    return fail(405, "method not allowed");
  }
  if (path === "/api/admin/best" && method === "GET") {
    return adminBestList(env, request);
  }
  const bestMatch = path.match(/^\/api\/admin\/best\/(\d{4})$/);
  if (bestMatch) {
    const year = Number(bestMatch[1]);
    if (method === "PUT") return adminBestSave(env, request, year);
    if (method === "DELETE") return adminBestDelete(env, request, year);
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

  fetch("/api/public/info", { headers: { accept: "application/json" }, cache: "no-store" })
    .then(function (res) { if (!res.ok) throw new Error(res.status); return res.json(); })
    .then(function (data) {
      var sec = document.getElementById("info");
      if (!sec || !data || !data.html) return;
      var head = sec.querySelector(".sec-head");
      var lead = sec.querySelector(".sec-lead");
      sec.innerHTML = "";
      if (head) sec.appendChild(head);
      if (lead) sec.appendChild(lead);
      var div = document.createElement("div");
      div.innerHTML = data.html;
      sec.appendChild(div);
    }).catch(function () {});

  fetch("/api/public/best", { headers: { accept: "application/json" }, cache: "no-store" })
    .then(function (res) { if (!res.ok) throw new Error(res.status); return res.json(); })
    .then(function (data) {
      var extra = (data && data.best) || {};
      var years = Object.keys(extra);
      if (!years.length || typeof BEST === "undefined") return;
      years.forEach(function (y) { BEST[y] = extra[y]; });
      var all = Object.keys(BEST).sort(function (a, b) {
        return Number(a.slice(1)) - Number(b.slice(1));
      });
      yearChips.innerHTML = "";
      all.forEach(function (y) {
        var b = document.createElement("button");
        b.type = "button"; b.className = "year-chip"; b.textContent = y; b.dataset.year = y;
        b.setAttribute("aria-label", "Best of the Year " + y);
        b.addEventListener("click", function () { currentYear = y; renderBest(); });
        yearChips.appendChild(b);
      });
      currentYear = all[all.length - 1];
      renderBest();
    })
    .catch(function () {});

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

function escAttr(t){return String(t||"").replace(/&/g,"&amp;").replace(/"/g,"&quot;").replace(/</g,"&lt;");}
async function reviewMeta(env, request) {
  const m = new URL(request.url).pathname.match(/^\/r\/([^\/]+)\/?$/);
  if (!m) return "";
  try {
    await ensureDb(env, request);
    const slug = decodeURIComponent(m[1]);
    const { results } = await env.DB.prepare(
      "SELECT id, artist, album, year, score, artwork, slug FROM reviews WHERE status = 'publish'"
    ).all();
    const r = results.find((x) => (x.slug || SLUGS[x.id] || slugify(x.artist + " " + x.album) + "-" + x.id) === slug);
    if (!r) return "";
    const origin = new URL(request.url).origin;
    const scoreLabel = (r.artist === "ULI JON ROTH" && r.album === "Prologue to the Symphonic Legends") ? "∞" : r.score;
    const title = r.artist + "『" + r.album + "』(" + r.year + ") Score " + scoreLabel + " | AvalonyxiA";
    const desc = r.artist + "『" + r.album + "』のレビュー。Score " + scoreLabel + (scoreLabel === "∞" ? "" : "/100") + "。AvalonyxiA — Slave to the Rapture of Heavy Metal";
    const img = r.artwork ? origin + (r.artwork.startsWith("upload:") ? "/api/jackets/" + r.artwork.slice(7) : "/cd_artwork/" + r.artwork) : "";
    const url = origin + "/r/" + slug;
    return "<title>" + escAttr(title) + "</title>" +
      '<meta name="description" content="' + escAttr(desc) + '">' +
      '<link rel="canonical" href="' + escAttr(url) + '">' +
      '<meta property="og:type" content="article">' +
      '<meta property="og:title" content="' + escAttr(title) + '">' +
      '<meta property="og:description" content="' + escAttr(desc) + '">' +
      '<meta property="og:url" content="' + escAttr(url) + '">' +
      (img ? '<meta property="og:image" content="' + escAttr(img) + '">' : "") +
      '<meta name="twitter:card" content="summary">';
  } catch (e) { return ""; }
}

async function serveIndex(env, request) {
  const assetUrl = new URL("/", request.url);
  const res = await env.ASSETS.fetch(new Request(assetUrl));
  const type = res.headers.get("content-type") || "";
  if (!res.ok || !type.includes("text/html")) return res;
  let html = await res.text();
  try {
    const results = await publishedReviews(env, request);
    if (results.length) {
      const raw = results.map((r) => [r.artist, r.album, r.year, r.label, r.score, r.initial, r.artwork, ""]);
      const rawJson = JSON.stringify(raw).replace(/</g, "\\u003c");
      html = html.replace(/var RAW_REVIEWS = \[[\s\S]*?\];\n(?=\/\* WordPress post_id)/, "var RAW_REVIEWS = " + rawJson + ";\n");
      html = html.replace(/var POST_IDS = \[[^\]]*\];/, "var POST_IDS = " + JSON.stringify(results.map((r) => r.id)) + ";");
      html = html.split("全979件").join("全" + results.length + "件");
    }
  } catch (e) {}
  const meta = await reviewMeta(env, request);
  if (meta) html = html.replace(/<title>[^<]*<\/title>/, meta);
  if (html.includes("<head>")) html = html.replace("<head>", '<head><base href="/"><script>setTimeout(function(){document.body&&document.body.classList.add("live")},2500)</' + 'script>');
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
      if (path.startsWith("/api/public/reviews/")) {
        if (request.method !== "GET") return fail(405, "method not allowed");
        return publicReviewBody(env, request, decodeURIComponent(path.slice("/api/public/reviews/".length)));
      }

      if (path === "/api/public/best") {
        if (request.method !== "GET") return fail(405, "method not allowed");
        return publicBest(env, request);
      }

      if (path === "/api/public/info") {
        if (request.method !== "GET") return fail(405, "method not allowed");
        return publicInfo(env, request);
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
