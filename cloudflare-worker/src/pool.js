// Shared pool of provider API keys added by users. Any user's request can be answered with any
// active key in the pool, next to the owner's own keys (Worker secrets).
//
// - Keys are encrypted with AES-GCM using the KEY_SECRET Worker secret (32 random bytes, base64).
//   Without KEY_SECRET, keys can't be added and pooled keys aren't used. Losing it makes the stored
//   keys unreadable (users would have to add them again).
// - A key is checked with one cheap call to its provider before it is saved.
// - Only the last 4 characters are ever shown again.

import { sha256, sameSite, sessionUser } from "./accounts.js";

export const POOL_PROVIDERS = ["gemini", "groq", "openrouter", "ollama"];
const MAX_KEYS_PER_USER = 10;
const POOL_CACHE_MS = 60_000;

// One cheap authenticated call per provider. ok(status) -> true when the key works.
const CHECKS = {
  gemini: { url: "https://generativelanguage.googleapis.com/v1beta/openai/models" },
  groq: { url: "https://api.groq.com/openai/v1/models" },
  openrouter: { url: "https://openrouter.ai/api/v1/key" },
  // Ollama's model list is public, so check with a 1-token chat (model filled in below); 402 = valid key without credits.
  ollama: { url: "https://ollama.com/v1/chat/completions", body: { max_tokens: 1, messages: [{ role: "user", content: "hi" }] } },
};

// ---- encryption -------------------------------------------------------------------------------
const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
let cryptoKey = null, cryptoKeySource = null;

async function aesKey(env) {
  if (!env.KEY_SECRET) return null;
  if (cryptoKeySource !== env.KEY_SECRET) {
    cryptoKey = await crypto.subtle.importKey("raw", unb64(env.KEY_SECRET), "AES-GCM", false, ["encrypt", "decrypt"]);
    cryptoKeySource = env.KEY_SECRET;
  }
  return cryptoKey;
}

async function encrypt(env, text) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await aesKey(env), new TextEncoder().encode(text));
  return `${b64(iv)}.${b64(data)}`;
}

async function decrypt(env, stored) {
  const [iv, data] = stored.split(".");
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(iv) }, await aesKey(env), unb64(data));
  return new TextDecoder().decode(plain);
}

// ---- pool used by routing ---------------------------------------------------------------------
let poolCache = { until: 0, byProvider: new Map() };

export function invalidatePool() {
  poolCache.until = 0;
}

// provider -> [{ id, secret, user_id }] of active, unpaused keys. Cached per instance for a minute.
export async function loadPool(env) {
  if (Date.now() < poolCache.until) return poolCache.byProvider;
  const byProvider = new Map();
  if (env.LOGS_DB && (await aesKey(env))) {
    try {
      const { results } = await env.LOGS_DB.prepare(
        "SELECT id, user_id, provider, key_enc FROM provider_keys WHERE paused = 0 AND status = 'active' ORDER BY id",
      ).all();
      for (const r of results) {
        try {
          const secret = await decrypt(env, r.key_enc);
          if (!byProvider.has(r.provider)) byProvider.set(r.provider, []);
          byProvider.get(r.provider).push({ id: r.id, secret, user_id: r.user_id });
        } catch {
          console.log(`[llm-request] pooled key #${r.id} can't be decrypted (KEY_SECRET changed?)`);
        }
      }
    } catch (err) {
      console.log(`[llm-request] could not load the key pool: ${err.message}`);
    }
  }
  poolCache = { until: Date.now() + POOL_CACHE_MS, byProvider };
  return byProvider;
}

// Updates per-key counters from log rows that carry pool_key_id (called when logs are flushed).
export function poolStatements(db, rows) {
  const sums = new Map();
  for (const r of rows) {
    if (r.pool_key_id == null || (r.level !== "OK" && r.level !== "FAIL")) continue;
    const s = sums.get(r.pool_key_id) || { requests: 0, tokens: 0, used: 0, error: null, errorAt: null, invalid: false };
    if (r.level === "OK") {
      s.requests++;
      s.tokens += (r.tokens_in || 0) + (r.tokens_out || 0);
      s.used = Math.max(s.used, r.ts);
    } else {
      s.error = r.key_error || "request failed";
      s.errorAt = r.ts;
      if (r.key_invalid) s.invalid = true;
    }
    sums.set(r.pool_key_id, s);
  }
  const stmts = [];
  for (const [id, s] of sums) {
    if (s.requests) {
      stmts.push(db.prepare("UPDATE provider_keys SET requests = requests + ?, tokens = tokens + ?, last_used = MAX(COALESCE(last_used, 0), ?) WHERE id = ?").bind(s.requests, s.tokens, s.used, id));
    }
    if (s.error) {
      stmts.push(db.prepare(`UPDATE provider_keys SET last_error = ?, last_error_at = ?${s.invalid ? ", status = 'invalid'" : ""} WHERE id = ?`).bind(s.error.slice(0, 200), s.errorAt, id));
    }
  }
  if (sums.size && [...sums.values()].some((s) => s.invalid)) invalidatePool();
  return stmts;
}

// ---- checking a key -----------------------------------------------------------------------------
async function checkKey(env, provider, key) {
  const c = CHECKS[provider];
  try {
    const res = await fetch(c.url, {
      method: c.body ? "POST" : "GET",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: c.body ? JSON.stringify({ model: env.MODELS?.[provider]?.model, ...c.body }) : undefined,
      signal: AbortSignal.timeout(15_000),
    });
    const text = (await res.text()).slice(0, 400);
    if (res.ok) return { ok: true };
    if (res.status === 402) return { ok: true, note: "The key works but its account has no credits right now." };
    if (res.status === 429) return { ok: true, note: "The key works but is rate-limited right now." };
    const msg = (text.match(/"message"\s*:\s*"([^"]+)/) || [])[1] || `HTTP ${res.status}`;
    return { ok: false, message: `${provider} rejected this key: ${msg}` };
  } catch (err) {
    return { ok: false, message: `Could not reach ${provider} to check the key (${err.name === "TimeoutError" ? "timed out" : err.message}). Try again.` };
  }
}

// ---- routes for users: /api/provider-keys -------------------------------------------------------
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });

async function poolSummary(db) {
  const { results } = await db.prepare(
    `SELECT provider, COUNT(*) AS keys, COUNT(DISTINCT user_id) AS contributors, SUM(requests) AS requests, SUM(tokens) AS tokens
       FROM provider_keys WHERE paused = 0 AND status = 'active' GROUP BY provider`,
  ).all();
  return results;
}

// unblock(slot): called when a key works again, so routing stops skipping it.
export async function handlePoolApi(request, env, path, unblock) {
  const db = env.LOGS_DB;
  if (!db) return json(503, { error: "Database is not bound" });
  if (request.method === "POST" && !sameSite(request)) return json(403, { error: "Cross-site request refused" });
  const user = await sessionUser(request, db);
  if (!user) return json(401, { error: "Log in first." });

  if (request.method === "GET" && path === "/api/provider-keys") {
    const { results } = await db.prepare(
      `SELECT id, provider, label, hint, created_at, paused, status, last_error, last_error_at, last_used, requests, tokens
         FROM provider_keys WHERE user_id = ? ORDER BY created_at DESC`,
    ).bind(user.id).all();
    return json(200, { keys: results, pool: await poolSummary(db), encryption_ready: Boolean(env.KEY_SECRET) });
  }

  if (request.method === "POST" && path === "/api/provider-keys") {
    if (!(await aesKey(env))) return json(503, { error: "Adding provider keys isn't set up on this server yet (KEY_SECRET is missing)." });
    const body = await request.json().catch(() => ({}));
    const provider = String(body.provider || "");
    const key = String(body.key || "").trim();
    const label = String(body.label || "").trim().slice(0, 60) || null;
    if (!POOL_PROVIDERS.includes(provider)) return json(400, { error: "Choose a provider." });
    if (key.length < 10 || key.length > 300 || /\s/.test(key)) return json(400, { error: "That doesn't look like an API key." });
    const count = await db.prepare("SELECT COUNT(*) AS n FROM provider_keys WHERE user_id = ?").bind(user.id).first();
    if ((count?.n || 0) >= MAX_KEYS_PER_USER) return json(400, { error: `You can add at most ${MAX_KEYS_PER_USER} provider keys.` });
    const hash = await sha256(`${provider}:${key}`);
    if (await db.prepare("SELECT id FROM provider_keys WHERE key_hash = ?").bind(hash).first()) {
      return json(409, { error: "This key is already in the pool." });
    }
    const check = await checkKey(env, provider, key);
    if (!check.ok) return json(400, { error: check.message });
    await db.prepare(
      "INSERT INTO provider_keys (user_id, provider, label, key_enc, key_hash, hint, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).bind(user.id, provider, label, await encrypt(env, key), hash, key.slice(-4), Date.now()).run();
    invalidatePool();
    return json(200, { ok: true, note: check.note || null });
  }

  const m = path.match(/^\/api\/provider-keys\/(\d+)\/(remove|pause|resume|recheck)$/);
  if (request.method === "POST" && m) {
    const id = Number(m[1]);
    const row = await db.prepare("SELECT id, provider, key_enc FROM provider_keys WHERE id = ? AND user_id = ?").bind(id, user.id).first();
    if (!row) return json(404, { error: "Key not found" });
    if (m[2] === "remove") await db.prepare("DELETE FROM provider_keys WHERE id = ?").bind(id).run();
    if (m[2] === "pause" || m[2] === "resume") await db.prepare("UPDATE provider_keys SET paused = ? WHERE id = ?").bind(m[2] === "pause" ? 1 : 0, id).run();
    if (m[2] === "recheck") {
      // After fixing billing/permissions at the provider: check again and reactivate if it works.
      if (!(await aesKey(env))) return json(503, { error: "KEY_SECRET is missing." });
      const check = await checkKey(env, row.provider, await decrypt(env, row.key_enc));
      await db.prepare("UPDATE provider_keys SET status = ?, last_error = ?, last_error_at = ? WHERE id = ?")
        .bind(check.ok ? "active" : "invalid", check.ok ? null : check.message, check.ok ? null : Date.now(), id).run();
      invalidatePool();
      if (check.ok) await unblock(`${row.provider}#${id}`);
      return json(check.ok ? 200 : 400, check.ok ? { ok: true, note: check.note || null } : { error: check.message });
    }
    invalidatePool();
    return json(200, { ok: true });
  }
  return json(404, { error: "Not found" });
}

// ---- admin ----------------------------------------------------------------------------------------
export async function adminPool(db) {
  const { results } = await db.prepare(
    `SELECT k.id, k.provider, k.label, k.hint, k.created_at, k.paused, k.status, k.last_error, k.last_used, k.requests, k.tokens, u.email
       FROM provider_keys k LEFT JOIN users u ON u.id = k.user_id ORDER BY k.provider, k.created_at`,
  ).all();
  return { keys: results };
}

export async function adminSetPaused(db, id, paused) {
  const res = await db.prepare("UPDATE provider_keys SET paused = ? WHERE id = ?").bind(paused ? 1 : 0, id).run();
  invalidatePool();
  return res.meta.changes > 0;
}
