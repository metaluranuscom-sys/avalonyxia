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

function publicShape(r) {
  return {
    idx: r.idx,
    artist: r.artist,
    album: r.album,
    year: r.year,
    label: r.label,
    score: r.score,
    initial: r.initial,
    artwork: r.artwork,
    body: r.body,
    postId: r.id,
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
    label: r.label,
    score: r.score,
    initial: r.initial,
    artwork: r.artwork,
    status: r.status,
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
  const body = String(input.body || "");
  if (body.length > 200000) return { error: "body too long" };

  return { value: { artist, album, year, label, score, initial, artwork, body, status } };
}

/* ------------------------------------------------------------------ */
/* public API                                                          */
/* ------------------------------------------------------------------ */

async function publicReviews(env, request) {
  await ensureDb(env, request);
  const { results } = await env.DB.prepare(
    `SELECT id, idx, artist, album, year, label, score, initial, artwork, body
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
  return new Response(row.data, {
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
    `SELECT id, idx, artist, album, year, label, score, initial, artwork, status, updated_at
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

async function adminCreate(env, request) {
  await ensureDb(env, request);
  const { value, error } = normalizeReview(await request.json().catch(() => null));
  if (error) return fail(400, error);
  const now = new Date().toISOString();
  for (let attempt = 0; attempt < 3; attempt++) {
    const row = await env.DB.prepare(
      "SELECT COALESCE(MAX(id), 0) + 1 AS id, COALESCE(MAX(idx), -1) + 1 AS idx FROM reviews"
    ).first();
    try {
      await env.DB.prepare(
        `INSERT INTO reviews
           (id, idx, artist, album, year, label, score, initial, artwork, body, status, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(row.id, row.idx, value.artist, value.album, value.year, value.label,
             value.score, value.initial, value.artwork, value.body, value.status, now).run();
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
  await env.DB.prepare(
    `UPDATE reviews SET artist = ?, album = ?, year = ?, label = ?, score = ?,
       initial = ?, artwork = ?, body = ?, status = ?, updated_at = ?
     WHERE id = ?`
  ).bind(value.artist, value.album, value.year, value.label, value.score,
         value.initial, value.artwork, value.body, value.status,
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

async function adminUploadJacket(env, request) {
  await ensureDb(env, request);
  const input = await request.json().catch(() => null);
  if (!input) return fail(400, "JSON body required");
  const contentType = String(input.contentType || "").toLowerCase();
  const ext = IMAGE_TYPES[contentType];
  if (!ext) return fail(400, "contentType must be jpeg/png/webp/gif/avif");

  let b64 = String(input.dataBase64 || "");
  const comma = b64.indexOf(",");
  if (b64.startsWith("data:") && comma !== -1) b64 = b64.slice(comma + 1);
  b64 = b64.replace(/\s/g, "");
  if (!b64) return fail(400, "dataBase64 is required");
  if (b64.length > Math.ceil(MAX_JACKET_BYTES / 3) * 4 + 4) {
    return fail(413, "jacket image must be <= 2MB");
  }
  let bytes;
  try {
    const bin = atob(b64);
    bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  } catch (e) {
    return fail(400, "dataBase64 is not valid base64");
  }
  if (bytes.length > MAX_JACKET_BYTES) return fail(413, "jacket image must be <= 2MB");
  if (!looksLikeImage(bytes, contentType)) {
    return fail(400, "file content does not match contentType");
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

  await env.DB.prepare(
    "INSERT INTO jackets (name, content_type, data, created_at) VALUES (?, ?, ?, ?)"
  ).bind(name, contentType, bytes.buffer, new Date().toISOString()).run();

  return json({
    name,
    artwork: "upload:" + name,
    url: "/api/jackets/" + name,
    size: bytes.length,
  }, 201);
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
    return "assets/cd_artwork/" + a;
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

  fetch("/api/public/reviews", { headers: { accept: "application/json" } })
    .then(function (res) { if (!res.ok) throw new Error(res.status); return res.json(); })
    .then(function (data) {
      if (!Array.isArray(data) || data.length === 0) return;
      var next = [];
      data.forEach(function (r, i) {
        var idx = (typeof r.idx === "number" && r.idx >= 0) ? r.idx : i;
        r.idx = idx;
        next[idx] = r;
      });
      REVIEWS = next;
      rebuildAlpha();
      rebuildYears();
      rebuildStats();
      updateCountsText(data.length);
      renderLatest();
      render();
      renderBest();
      if (currentArtist) renderArtist(currentArtist);
    })
    .catch(function () { /* keep the inline static data */ });
}

const INJECT_SCRIPT = "<script>(" + avalonyxiaInject.toString() + ")();</" + "script>";

async function serveIndex(env, request) {
  const res = await env.ASSETS.fetch(request);
  const type = res.headers.get("content-type") || "";
  if (!res.ok || !type.includes("text/html")) return res;
  let html = await res.text();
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

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    try {
      if (path === "/" || path === "/index.html") {
        if (request.method !== "GET" && request.method !== "HEAD") {
          return fail(405, "method not allowed");
        }
        return serveIndex(env, request);
      }

      if (path === "/api/public/reviews") {
        if (request.method !== "GET") return fail(405, "method not allowed");
        return publicReviews(env, request);
      }

      if (path.startsWith("/api/jackets/")) {
        if (request.method !== "GET") return fail(405, "method not allowed");
        return serveJacket(env, request, decodeURIComponent(path.slice("/api/jackets/".length)));
      }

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
