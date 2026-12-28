import { limitsFor, parseKeyLimit } from "./limits.js";
// User accounts for the proxy: sign-up / log-in (email + password), sessions (cookie), personal
// API keys, and per-day usage. Everything lives in the D1 database bound as LOGS_DB.
//
// Security notes
// - Passwords: PBKDF2-SHA256 with a random salt; the iteration count is stored with each hash.
// - Session cookie and API keys are random 256-bit values; only their SHA-256 is stored.
// - State-changing browser calls must be JSON and come from this site's own origin (CSRF guard).
// - Sign-ups and failed log-ins are counted per IP; too many in 15 minutes -> 429.
// - Sign-up: a Cloudflare Turnstile check when its two keys are set, and at most SIGNUPS_PER_IP_DAY new
//   accounts per IP per day (a keyed hash of the IP is stored with the account, never the IP itself).
// - Different wrong API keys / master keys are counted per IP too; too many in 15 minutes -> every key from
//   that IP is refused (429) until the window passes, so the master key can't be guessed by trying. The same
//   wrong key sent again (an old saved password, a client not updated yet) counts once, so it can't block the IP.

const PBKDF2_ITERATIONS = 100_000; // Cloudflare's maximum for PBKDF2
const SESSION_DAYS = 30;
// "__Host-": browsers only accept it from this exact host, over HTTPS, with Path=/ (no subdomain can set or
// overwrite it). Sessions from before 2026-12-24 used "llm_sid" and are still read until they expire.
const COOKIE = "__Host-llm_sid";
const LEGACY_COOKIE = "llm_sid";
export const KEY_PREFIX = "sk-llm-";
const AUTH_WINDOW_MS = 15 * 60 * 1000;
const AUTH_MAX_ATTEMPTS = 20;
const EXISTS_MAX = 5; // "this email already has an account" answers per IP per 15 minutes (stops checking lists of emails)
const KEY_FAIL_MAX = 20; // different wrong keys per IP per 15 minutes before key checks from that IP are refused
const TURNSTILE_VERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
const KEY_CACHE_MS = 10_000; // a revoked key can keep working for up to this long on another warm instance

const enc = new TextEncoder();
const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
const b64url = (buf) => b64(buf).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const randomToken = (bytes = 32) => b64url(crypto.getRandomValues(new Uint8Array(bytes)));

export async function sha256(text) {
  const d = await crypto.subtle.digest("SHA-256", enc.encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function equalBytes(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

async function pbkdf2(password, salt, iterations) {
  const key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations }, key, 256));
}

async function hashPassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  return `pbkdf2-sha256$${PBKDF2_ITERATIONS}$${b64(salt)}$${b64(await pbkdf2(password, salt, PBKDF2_ITERATIONS))}`;
}

async function checkPassword(password, stored) {
  const [scheme, iterations, salt, hash] = String(stored).split("$");
  if (scheme !== "pbkdf2-sha256") return false;
  return equalBytes(await pbkdf2(password, unb64(salt), Number(iterations)), unb64(hash));
}

const json = (status, body, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers } });
const fail = (status, message) => json(status, { error: message });

function cookieHeader(value, maxAgeSeconds) {
  return `${COOKIE}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAgeSeconds}`;
}

function readCookie(request) {
  const all = request.headers.get("Cookie") || "";
  for (const name of [COOKIE, LEGACY_COOKIE]) {
    const m = all.match(new RegExp(`(?:^|;\\s*)${name}=([^;]+)`));
    if (m) return m[1];
  }
  return null;
}

// State-changing browser requests: JSON body, sent from this site (blocks cross-site form posts).
export function sameSite(request) {
  const origin = request.headers.get("Origin");
  const ok = origin === new URL(request.url).origin;
  const isJson = (request.headers.get("Content-Type") || "").includes("application/json");
  return ok && isJson;
}

const clientIp = (request) => request.headers.get("CF-Connecting-IP") || "unknown";

// Keyed hash of an IP (KEY_SECRET or MASTER_KEY as the key), so stored values can't be turned back into IPs.
const ipHash = async (env, ip) => (await sha256(`${env.KEY_SECRET || env.MASTER_KEY || ""}|${ip}`)).slice(0, 32);
const signupsPerIpDay = (env) => {
  const n = Number(env.SIGNUPS_PER_IP_DAY ?? 3);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 3;
};

// The Turnstile site key when the check is on, else "". It needs both keys: with only one, the page couldn't show
// the check or the server couldn't verify it, and nobody could sign up.
export const turnstileSiteKey = (env) => (env.TURNSTILE_SECRET && /^[\w-]{1,100}$/.test(env.TURNSTILE_SITE_KEY || "") ? env.TURNSTILE_SITE_KEY : "");

// Cloudflare Turnstile: true when the widget's token is valid. Only called when the check is on.
async function turnstilePassed(env, token, ip) {
  if (!token || typeof token !== "string" || token.length > 2048) return false;
  const form = new FormData();
  form.append("secret", env.TURNSTILE_SECRET);
  form.append("response", token);
  if (ip !== "unknown") form.append("remoteip", ip);
  try {
    const res = await fetch(TURNSTILE_VERIFY_URL, { method: "POST", body: form, signal: AbortSignal.timeout(10_000) });
    return (await res.json()).success === true;
  } catch {
    return false;
  }
}

async function tooManyAttempts(db, ip, max = AUTH_MAX_ATTEMPTS) {
  const row = await db.prepare("SELECT COUNT(*) AS n FROM auth_attempts WHERE ip = ? AND ts > ?").bind(ip, Date.now() - AUTH_WINDOW_MS).first();
  return (row?.n || 0) >= max;
}

async function recordAttempt(db, ip) {
  const stmts = [db.prepare("INSERT INTO auth_attempts (ip, ts) VALUES (?, ?)").bind(ip, Date.now())];
  if (Math.random() < 0.05) stmts.push(db.prepare("DELETE FROM auth_attempts WHERE ts < ?").bind(Date.now() - AUTH_WINDOW_MS));
  await db.batch(stmts);
}

// Wrong API keys (personal or master) are stored per IP as "key:<ip>:<first 12 hex of the key's SHA-256>" in
// the same table as log-ins; the IP is blocked after KEY_FAIL_MAX *different* wrong keys in the window.
export const KEY_BLOCK_SECONDS = AUTH_WINDOW_MS / 1000;
const RECENT_FAILURES = new Map(); // "key:<ip>:<hash>" -> when this instance last wrote it (skips repeat writes)
export async function keyGuessBlocked(db, request) {
  const prefix = `key:${clientIp(request)}:`;
  const next = prefix.slice(0, -1) + ";"; // ';' sorts right after ':', so [prefix, next) = this IP's rows
  const row = await db.prepare("SELECT COUNT(DISTINCT ip) AS n FROM auth_attempts WHERE ip >= ? AND ip < ? AND ts > ?")
    .bind(prefix, next, Date.now() - AUTH_WINDOW_MS).first().catch(() => null);
  return (row?.n || 0) >= KEY_FAIL_MAX;
}
export function recordKeyFailure(db, request, ctx, given) {
  ctx.waitUntil((async () => {
    const id = `key:${clientIp(request)}:${(await sha256(String(given))).slice(0, 12)}`;
    const now = Date.now();
    if (now - (RECENT_FAILURES.get(id) || 0) < 60_000) return; // same wrong key again: already counted
    RECENT_FAILURES.set(id, now);
    if (RECENT_FAILURES.size > 5000) RECENT_FAILURES.delete(RECENT_FAILURES.keys().next().value);
    await recordAttempt(db, id);
  })().catch(() => {}));
}

async function startSession(db, userId) {
  const token = randomToken();
  const now = Date.now();
  await db.batch([
    db.prepare("INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)").bind(await sha256(token), userId, now, now + SESSION_DAYS * 86400e3),
    db.prepare("UPDATE users SET last_login = ? WHERE id = ?").bind(now, userId),
    db.prepare("DELETE FROM sessions WHERE expires_at < ?").bind(now),
  ]);
  return cookieHeader(token, SESSION_DAYS * 86400);
}

export async function sessionUser(request, db) {
  const token = readCookie(request);
  if (!token) return null;
  return db.prepare(
    `SELECT u.id, u.email, u.name, u.created_at, u.is_admin FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = ? AND s.expires_at > ? AND u.disabled = 0`,
  ).bind(await sha256(token), Date.now()).first();
}

// ---- API keys used on /v1/* -----------------------------------------------------------------
const KEY_CACHE = new Map(); // key hash -> { who, until }

// Returns { user_id, key_id, email } for a valid personal key, else null.
export async function lookupKey(db, key, ctx) {
  if (!key.startsWith(KEY_PREFIX) || key.length > 100) return null;
  const hash = await sha256(key);
  const now = Date.now();
  const hit = KEY_CACHE.get(hash);
  if (hit && hit.until > now) return hit.who;
  const row = await db.prepare(
    `SELECT k.id AS key_id, k.user_id, u.email, u.is_admin, u.token_limit, u.rpm_limit, k.token_limit AS key_token_limit, k.rpm_limit AS key_rpm_limit, k.last_used FROM api_keys k JOIN users u ON u.id = k.user_id
      WHERE k.key_hash = ? AND k.revoked_at IS NULL AND u.disabled = 0`,
  ).bind(hash).first();
  const who = row ? { user_id: row.user_id, key_id: row.key_id, email: row.email, is_admin: row.is_admin, token_limit: row.token_limit, rpm_limit: row.rpm_limit, key_token_limit: row.key_token_limit, key_rpm_limit: row.key_rpm_limit } : null;
  KEY_CACHE.set(hash, { who, until: now + KEY_CACHE_MS });
  if (KEY_CACHE.size > 5000) KEY_CACHE.delete(KEY_CACHE.keys().next().value);
  // "Last used" is updated at most every 5 minutes per key, off the request path.
  if (row && (!row.last_used || now - row.last_used > 5 * 60e3)) {
    ctx.waitUntil(db.prepare("UPDATE api_keys SET last_used = ? WHERE id = ?").bind(now, row.key_id).run().catch(() => {}));
  }
  return who;
}

// ---- Usage ------------------------------------------------------------------------------------
// Adds log rows that carry a user to usage_daily (one upsert per day/user/key/provider).
export function usageStatements(db, rows) {
  const sums = new Map();
  for (const r of rows) {
    if (r.user_id == null || !r.provider || (r.level !== "OK" && r.level !== "FAIL")) continue;
    const day = new Date(r.ts).toISOString().slice(0, 10);
    const k = `${day}|${r.user_id}|${r.key_id ?? 0}|${r.provider}`;
    const s = sums.get(k) || { day, user_id: r.user_id, key_id: r.key_id ?? 0, provider: r.provider, ok: 0, failed: 0, tin: 0, tout: 0 };
    if (r.level === "OK") s.ok++;
    else s.failed++;
    s.tin += r.tokens_in || 0;
    s.tout += r.tokens_out || 0;
    sums.set(k, s);
  }
  const stmt = db.prepare(
    `INSERT INTO usage_daily (day, user_id, key_id, provider, requests, failed, tokens_in, tokens_out) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (day, user_id, key_id, provider) DO UPDATE SET
       requests = requests + excluded.requests, failed = failed + excluded.failed,
       tokens_in = tokens_in + excluded.tokens_in, tokens_out = tokens_out + excluded.tokens_out`,
  );
  return [...sums.values()].map((s) => stmt.bind(s.day, s.user_id, s.key_id, s.provider, s.ok, s.failed, s.tin, s.tout));
}

const dayOffset = (days) => new Date(Date.now() - days * 86400e3).toISOString().slice(0, 10);

async function userUsage(db, userId) {
  const since = dayOffset(29);
  const [days, byKey, byProvider, total] = await Promise.all([
    db.prepare(`SELECT day, SUM(requests) AS requests, SUM(failed) AS failed, SUM(tokens_in) AS tokens_in, SUM(tokens_out) AS tokens_out
                  FROM usage_daily WHERE user_id = ? AND day >= ? GROUP BY day ORDER BY day`).bind(userId, since).all(),
    db.prepare(`SELECT key_id, SUM(requests) AS requests, SUM(tokens_in) AS tokens_in, SUM(tokens_out) AS tokens_out
                  FROM usage_daily WHERE user_id = ? AND day >= ? GROUP BY key_id`).bind(userId, since).all(),
    db.prepare(`SELECT provider, SUM(requests) AS requests, SUM(failed) AS failed, SUM(tokens_in) AS tokens_in, SUM(tokens_out) AS tokens_out
                  FROM usage_daily WHERE user_id = ? AND day >= ? GROUP BY provider ORDER BY requests DESC`).bind(userId, since).all(),
    db.prepare(`SELECT SUM(requests) AS requests, SUM(tokens_in) AS tokens_in, SUM(tokens_out) AS tokens_out FROM usage_daily WHERE user_id = ?`).bind(userId).first(),
  ]);
  return { since, today: dayOffset(0), days: days.results, by_key: byKey.results, by_provider: byProvider.results, total: total || {} };
}

// A key's own limits from a request body; null if a value is not valid.
const KEY_LIMIT_ERROR = "Key limits must be whole numbers above 0, or empty for no limit of its own.";
function keyLimits(body) {
  const t = parseKeyLimit(body.token_limit, 1_000_000_000), r = parseKeyLimit(body.rpm_limit, 100_000);
  return t.ok && r.ok ? { token_limit: t.value, rpm_limit: r.value } : null;
}

// ---- Routes: /auth/* and /api/* (the account page) ---------------------------------------------
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,255}\.[^\s@]{2,}$/;

export async function handleAccount(request, env, path) {
  const db = env.LOGS_DB;
  if (!db) return fail(503, "Database is not bound");
  const method = request.method;

  if (method === "POST" && !sameSite(request)) return fail(403, "Cross-site request refused");

  if (method === "POST" && (path === "/auth/signup" || path === "/auth/login")) {
    const ip = clientIp(request);
    if (await tooManyAttempts(db, ip)) return fail(429, "Too many attempts. Wait 15 minutes and try again.");
    let body;
    try {
      body = await request.json();
    } catch {
      return fail(400, "Send JSON");
    }
    const email = String(body.email || "").trim().toLowerCase();
    const password = String(body.password || "");
    if (!EMAIL_RE.test(email)) return fail(400, "Enter a valid email address.");

    if (path === "/auth/signup") {
      await recordAttempt(db, ip);
      if (password.length < 8 || password.length > 200) return fail(400, "Use a password of at least 8 characters.");
      const name = String(body.name || "").replace(/[\u0000-\u001f\u007f<>]/g, "").trim().slice(0, 80) || null;
      if (turnstileSiteKey(env) && !(await turnstilePassed(env, body.turnstile, ip))) {
        return fail(403, "The \"I'm human\" check didn't pass. Complete it and try again.");
      }
      // Without email verification, sign-up has to say when an email is taken; that answer is limited per IP
      // so nobody can test a list of addresses (log-in gives the same answer for a wrong email and password).
      if (await tooManyAttempts(db, `exists:${ip}`, EXISTS_MAX)) return fail(429, "Too many attempts. Wait 15 minutes and try again.");
      const exists = await db.prepare("SELECT id FROM users WHERE email = ?").bind(email).first();
      if (exists) {
        await recordAttempt(db, `exists:${ip}`);
        return fail(409, "An account with this email already exists. Log in instead.");
      }
      const signupIp = await ipHash(env, ip);
      const perDay = signupsPerIpDay(env);
      if (perDay > 0) {
        const recent = await db.prepare("SELECT COUNT(*) AS n FROM users WHERE signup_ip = ? AND created_at > ?").bind(signupIp, Date.now() - 86400e3).first();
        if ((recent?.n || 0) >= perDay) return fail(429, `Too many new accounts from your network today (at most ${perDay} a day). Try again tomorrow.`);
      }
      const row = await db.prepare("INSERT INTO users (email, name, pass_hash, created_at, signup_ip) VALUES (?, ?, ?, ?, ?) RETURNING id")
        .bind(email, name, await hashPassword(password), Date.now(), signupIp).first();
      return json(200, { ok: true }, { "Set-Cookie": await startSession(db, row.id) });
    }

    const user = await db.prepare("SELECT id, pass_hash, disabled FROM users WHERE email = ?").bind(email).first();
    // Same work and message whether or not the email exists.
    const valid = await checkPassword(password, user?.pass_hash || `pbkdf2-sha256$${PBKDF2_ITERATIONS}$AAAAAAAAAAAAAAAAAAAAAA==$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=`);
    if (!user || !valid) {
      await recordAttempt(db, ip);
      return fail(401, "Wrong email or password.");
    }
    if (user.disabled) return fail(403, "This account has been disabled.");
    return json(200, { ok: true }, { "Set-Cookie": await startSession(db, user.id) });
  }

  if (method === "POST" && path === "/auth/logout") {
    const token = readCookie(request);
    if (token) await db.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(await sha256(token)).run();
    const res = json(200, { ok: true }, { "Set-Cookie": cookieHeader("", 0) });
    res.headers.append("Set-Cookie", `${LEGACY_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`); // old name too
    return res;
  }

  const user = await sessionUser(request, db);
  if (!user) return fail(401, "Log in first.");

  if (method === "GET" && path === "/api/me") {
    const keys = await db.prepare(
      `SELECT k.id, k.name, k.prefix, k.created_at, k.last_used, k.revoked_at, k.token_limit, k.rpm_limit,
              (SELECT COALESCE(SUM(d.tokens_in + d.tokens_out), 0) FROM usage_daily d WHERE d.user_id = k.user_id AND d.key_id = k.id AND d.day = ?) AS tokens_today
         FROM api_keys k WHERE k.user_id = ? ORDER BY k.revoked_at IS NOT NULL, k.created_at DESC`,
    ).bind(dayOffset(0), user.id).all();
    const row = await db.prepare("SELECT email, is_admin, token_limit, rpm_limit FROM users WHERE id = ?").bind(user.id).first();
    const usage = await userUsage(db, user.id);
    const t = usage.days.find((d) => d.day === usage.today);
    const limits = { ...limitsFor(row || {}, env), tokens_today: t ? (t.tokens_in || 0) + (t.tokens_out || 0) : 0 };
    const sess = await db.prepare("SELECT COUNT(*) AS n FROM sessions WHERE user_id = ? AND expires_at > ?").bind(user.id, Date.now()).first();
    return json(200, { user, keys: keys.results, usage, limits, sessions: sess?.n || 0 });
  }

  if (method === "POST" && path === "/api/me") {
    // Change the display name (shown next to your requests on the public logs page).
    const body = await request.json().catch(() => ({}));
    const name = String(body.name ?? "").replace(/[\u0000-\u001f\u007f<>]/g, "").trim().slice(0, 80) || null;
    await db.prepare("UPDATE users SET name = ? WHERE id = ?").bind(name, user.id).run();
    return json(200, { ok: true, name });
  }

  if (method === "POST" && path === "/api/password") {
    // Change the password: needs the current one; every other session is logged out.
    const ip = clientIp(request);
    if (await tooManyAttempts(db, ip)) return fail(429, "Too many attempts. Wait 15 minutes and try again.");
    const body = await request.json().catch(() => ({}));
    const current = String(body.current || ""), next = String(body.password || "");
    const row = await db.prepare("SELECT pass_hash FROM users WHERE id = ?").bind(user.id).first();
    if (!row || !(await checkPassword(current, row.pass_hash))) {
      await recordAttempt(db, ip);
      return fail(403, "Your current password is wrong.");
    }
    if (next.length < 8 || next.length > 200) return fail(400, "Use a new password of at least 8 characters.");
    const mine = await sha256(readCookie(request));
    await db.batch([
      db.prepare("UPDATE users SET pass_hash = ? WHERE id = ?").bind(await hashPassword(next), user.id),
      db.prepare("DELETE FROM sessions WHERE user_id = ? AND token_hash != ?").bind(user.id, mine),
    ]);
    return json(200, { ok: true });
  }

  if (method === "POST" && path === "/api/sessions/logout-others") {
    const mine = await sha256(readCookie(request));
    const res = await db.prepare("DELETE FROM sessions WHERE user_id = ? AND token_hash != ?").bind(user.id, mine).run();
    return json(200, { ok: true, ended: res.meta.changes || 0 });
  }

  if (method === "POST" && path === "/api/keys") {
    let body = {};
    try {
      body = await request.json();
    } catch {}
    const name = String(body.name || "").trim().slice(0, 60) || "My key";
    const kl = keyLimits(body);
    if (!kl) return fail(400, KEY_LIMIT_ERROR);
    const live = await db.prepare("SELECT COUNT(*) AS n FROM api_keys WHERE user_id = ? AND revoked_at IS NULL").bind(user.id).first();
    if ((live?.n || 0) >= 20) return fail(400, "You can have at most 20 active keys. Revoke one first.");
    const key = KEY_PREFIX + randomToken(32);
    const row = await db.prepare("INSERT INTO api_keys (user_id, name, key_hash, prefix, created_at, token_limit, rpm_limit) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id")
      .bind(user.id, name, await sha256(key), key.slice(0, KEY_PREFIX.length + 6), Date.now(), kl.token_limit, kl.rpm_limit).first();
    return json(200, { id: row.id, name, key }); // the only time the full key is returned
  }

  const setLimits = path.match(/^\/api\/keys\/(\d+)\/limits$/);
  if (method === "POST" && setLimits) {
    const body = await request.json().catch(() => ({}));
    const kl = keyLimits(body);
    if (!kl) return fail(400, KEY_LIMIT_ERROR);
    const res = await db.prepare("UPDATE api_keys SET token_limit = ?, rpm_limit = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL")
      .bind(kl.token_limit, kl.rpm_limit, Number(setLimits[1]), user.id).run();
    if (!res.meta.changes) return fail(404, "Key not found");
    KEY_CACHE.clear(); // this instance applies it at once; others within KEY_CACHE_MS
    return json(200, { ok: true, ...kl });
  }

  const revoke = path.match(/^\/api\/keys\/(\d+)\/revoke$/);
  if (method === "POST" && revoke) {
    const res = await db.prepare("UPDATE api_keys SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL")
      .bind(Date.now(), Number(revoke[1]), user.id).run();
    if (!res.meta.changes) return fail(404, "Key not found");
    KEY_CACHE.clear(); // this instance stops accepting it at once; others within KEY_CACHE_MS
    return json(200, { ok: true });
  }

  return fail(404, "Not found");
}

// ---- Admin (dashboard, master key) ------------------------------------------------------------
export async function adminUsers(db) {
  const today = dayOffset(0), d7 = dayOffset(6), d30 = dayOffset(29);
  const sums = `
      COALESCE(SUM(CASE WHEN d.day = ?1 THEN d.requests END), 0) AS requests_today,
      COALESCE(SUM(CASE WHEN d.day = ?1 THEN d.tokens_in + d.tokens_out END), 0) AS tokens_today,
      COALESCE(SUM(CASE WHEN d.day >= ?2 THEN d.requests END), 0) AS requests_7d,
      COALESCE(SUM(CASE WHEN d.day >= ?2 THEN d.tokens_in + d.tokens_out END), 0) AS tokens_7d,
      COALESCE(SUM(CASE WHEN d.day >= ?3 THEN d.requests END), 0) AS requests_30d,
      COALESCE(SUM(CASE WHEN d.day >= ?3 THEN d.tokens_in + d.tokens_out END), 0) AS tokens_30d,
      COALESCE(SUM(CASE WHEN d.day >= ?3 THEN d.failed END), 0) AS failed_30d,
      COALESCE(SUM(d.tokens_in + d.tokens_out), 0) AS tokens_total`;
  const [users, daily] = await Promise.all([
    db.prepare(
      `SELECT u.id, u.email, u.name, u.created_at, u.last_login, u.disabled, u.is_admin, u.token_limit, u.rpm_limit,
              (SELECT COUNT(*) FROM api_keys k WHERE k.user_id = u.id AND k.revoked_at IS NULL) AS keys,
              (SELECT MAX(last_used) FROM api_keys k WHERE k.user_id = u.id) AS last_used, ${sums}
         FROM users u LEFT JOIN usage_daily d ON d.user_id = u.id
        GROUP BY u.id ORDER BY tokens_30d DESC, u.created_at DESC`,
    ).bind(today, d7, d30).all(),
    db.prepare(
      `SELECT day, COUNT(DISTINCT user_id) AS users, SUM(requests) AS requests, SUM(tokens_in + tokens_out) AS tokens
         FROM usage_daily WHERE day >= ? GROUP BY day ORDER BY day`,
    ).bind(d30).all(),
  ]);
  return { today, users: users.results, daily: daily.results };
}

// Admin: one user's API keys (newest first) with today's and 30 days' tokens.
export async function adminKeys(db, userId) {
  const { results } = await db.prepare(
    `SELECT k.id, k.name, k.prefix, k.created_at, k.last_used, k.revoked_at, k.token_limit, k.rpm_limit,
            COALESCE(SUM(CASE WHEN d.day = ?2 THEN d.tokens_in + d.tokens_out END), 0) AS tokens_today,
            COALESCE(SUM(CASE WHEN d.day >= ?3 THEN d.tokens_in + d.tokens_out END), 0) AS tokens_30d,
            COALESCE(SUM(CASE WHEN d.day >= ?3 THEN d.requests END), 0) AS requests_30d
       FROM api_keys k LEFT JOIN usage_daily d ON d.user_id = k.user_id AND d.key_id = k.id
      WHERE k.user_id = ?1 GROUP BY k.id ORDER BY k.revoked_at IS NOT NULL, k.created_at DESC`,
  ).bind(userId, dayOffset(0), dayOffset(29)).all();
  return results;
}

// Admin: revoke any user's key. Stops at once on this instance, on others within KEY_CACHE_MS.
export async function adminRevokeKey(db, keyId) {
  const res = await db.prepare("UPDATE api_keys SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL").bind(Date.now(), keyId).run();
  KEY_CACHE.clear();
  return res.meta.changes > 0;
}

// Admin: a user's own limits (null = default, 0 = no limit). Cached keys pick them up within KEY_CACHE_MS.
export async function setUserLimits(db, id, tokenLimit, rpmLimit) {
  const res = await db.prepare("UPDATE users SET token_limit = ?, rpm_limit = ? WHERE id = ?").bind(tokenLimit, rpmLimit, id).run();
  KEY_CACHE.clear();
  return res.meta.changes > 0;
}

// Owner / master key: make an account an admin or not. Cached keys pick it up within KEY_CACHE_MS.
export async function setUserAdmin(db, id, admin) {
  const res = await db.prepare("UPDATE users SET is_admin = ? WHERE id = ?").bind(admin ? 1 : 0, id).run();
  KEY_CACHE.clear();
  return res.meta.changes > 0;
}

// Admin: reset a user's password (there is no email to send a reset link). Returns a temporary password, shown
// once to the admin to pass on; all the user's sessions end. Their API keys keep working.
export async function adminResetPassword(db, id) {
  const temp = randomToken(12);
  const [res] = await db.batch([
    db.prepare("UPDATE users SET pass_hash = ? WHERE id = ?").bind(await hashPassword(temp), id),
    db.prepare("DELETE FROM sessions WHERE user_id = ?").bind(id),
  ]);
  return res.meta.changes > 0 ? temp : null;
}

export async function setUserDisabled(db, id, disabled) {
  const stmts = [db.prepare("UPDATE users SET disabled = ? WHERE id = ?").bind(disabled ? 1 : 0, id)];
  if (disabled) stmts.push(db.prepare("DELETE FROM sessions WHERE user_id = ?").bind(id));
  const [res] = await db.batch(stmts);
  KEY_CACHE.clear(); // takes effect at once on this instance; others within KEY_CACHE_MS 
  return res.meta.changes > 0;
}
