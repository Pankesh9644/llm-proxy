// Per-user traffic limits on /v1: tokens per UTC day and requests per minute.
// Defaults come from wrangler.toml [vars]; each user can be given their own on /admin
// (users.token_limit / users.rpm_limit: NULL = default, 0 = no limit). The master key (owner) is never limited.
//
// Tokens per day: read from usage_daily, which is written right after each request, so the request that
// crosses the limit still finishes and the next one is refused.
// Requests per minute: request_ticks in D1 (shared by all Cloudflare instances, written right after the
// request) plus a count kept on this instance, so a burst from one client is caught at once.

const RECENT = new Map(); // "u<user id>" / "k<key id>" -> timestamps of requests this instance accepted in the last minute
const TICKS = []; // { user_id, key_id, ts } not yet written to D1 (flushed with the logs)
const WINDOW_MS = 60_000;

const asLimit = (v, fallback) => {
  const n = Number(v);
  return v != null && v !== "" && Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
};

// Users whose email is in the ADMIN_EMAILS secret (comma-separated) are admins.
export function isAdminEmail(env, email) {
  if (!email) return false;
  const admins = String(env.ADMIN_EMAILS || "").toLowerCase().split(",").map((e) => e.trim()).filter(Boolean);
  return admins.includes(String(email).toLowerCase());
}

// The owner: OWNER_EMAIL if set, else the first ADMIN_EMAILS entry. Master-key traffic is counted as theirs.
export function ownerEmail(env) {
  return String(env.OWNER_EMAIL || String(env.ADMIN_EMAILS || "").split(",")[0] || "").trim().toLowerCase() || null;
}

export function defaultLimits(env) {
  return { tokens_day: asLimit(env.DEFAULT_DAILY_TOKENS, 200_000), rpm: asLimit(env.DEFAULT_RPM, 20) };
}

// { tokens_day, rpm, custom_tokens, custom_rpm, admin } for a user row with email, token_limit, rpm_limit. 0 = no limit.
// Admins have no account limits (like the master key).
export function limitsFor(user, env) {
  if (isAdminEmail(env, user.email)) return { tokens_day: 0, rpm: 0, custom_tokens: false, custom_rpm: false, admin: true };
  const d = defaultLimits(env);
  return {
    tokens_day: user.token_limit ?? d.tokens_day,
    rpm: user.rpm_limit ?? d.rpm,
    custom_tokens: user.token_limit != null,
    custom_rpm: user.rpm_limit != null,
    admin: false,
  };
}

const today = () => new Date().toISOString().slice(0, 10);
const secondsToMidnightUtc = () => {
  const now = new Date();
  return Math.max(1, Math.ceil((Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1) - now) / 1000));
};

export async function tokensToday(db, userId) {
  const row = await db.prepare("SELECT COALESCE(SUM(tokens_in + tokens_out), 0) AS t FROM usage_daily WHERE user_id = ? AND day = ?")
    .bind(userId, today()).first();
  return row?.t || 0;
}

// null = allowed (and counted); otherwise { log, message, code, headers } for a 429.
// Checks the account's limits first, then the key's own (if the key has any).
// The master key and admins (ADMIN_EMAILS) are never limited, not even by limits set on their keys.
export async function checkLimits(env, who) {
  if (!who || who.user_id === 0 || who.owner || !env.LOGS_DB) return null; // master key / owner: never limited
  const lim = limitsFor(who, env);
  if (lim.admin) return null;
  const db = env.LOGS_DB;
  const now = Date.now(), day = today();
  const keyTokens = who.key_token_limit || 0, keyRpm = who.key_rpm_limit || 0;
  const uKey = `u${who.user_id}`, kKey = `k${who.key_id}`;
  const recent = (k) => (RECENT.get(k) || []).filter((t) => t > now - WINDOW_MS);

  const q = [
    db.prepare("SELECT COALESCE(SUM(tokens_in + tokens_out), 0) AS t FROM usage_daily WHERE user_id = ? AND day = ?").bind(who.user_id, day),
    db.prepare("SELECT COUNT(*) AS n, MIN(ts) AS first FROM request_ticks WHERE user_id = ? AND ts > ?").bind(who.user_id, now - WINDOW_MS),
  ];
  if (keyTokens || keyRpm) q.push(
    db.prepare("SELECT COALESCE(SUM(tokens_in + tokens_out), 0) AS t FROM usage_daily WHERE user_id = ? AND key_id = ? AND day = ?").bind(who.user_id, who.key_id, day),
    db.prepare("SELECT COUNT(*) AS n, MIN(ts) AS first FROM request_ticks WHERE key_id = ? AND ts > ?").bind(who.key_id, now - WINDOW_MS),
  );
  const res = (await db.batch(q)).map((r) => r.results[0] || {});

  const checks = [
    { scope: "account", tokens: lim.tokens_day, rpm: lim.rpm, used: res[0].t || 0, shared: res[1], local: recent(uKey) },
  ];
  if (keyTokens || keyRpm) checks.push({ scope: "key", tokens: keyTokens, rpm: keyRpm, used: res[2].t || 0, shared: res[3], local: recent(kKey) });

  for (const c of checks) {
    const isKey = c.scope === "key";
    const tag = isKey ? ` key #${who.key_id}` : "";
    const whose = isKey ? "this key's" : "your";
    if (c.tokens > 0 && c.used >= c.tokens) {
      const retry = secondsToMidnightUtc();
      const when = retry < 3600 ? Math.ceil(retry / 60) + " min" : Math.round(retry / 3600) + " h";
      return {
        log: `QUOTA${tag} daily token limit reached: ${c.used} of ${c.tokens} tokens today`,
        message: isKey
          ? `This key's daily token limit is reached: it used ${c.used.toLocaleString("en")} tokens today and its limit is ${c.tokens.toLocaleString("en")} (change it on /keys). It resets at 00:00 UTC (in ${when}).`
          : `Daily token limit reached: you used ${c.used.toLocaleString("en")} tokens today and your limit is ${c.tokens.toLocaleString("en")}. It resets at 00:00 UTC (in ${when}).`,
        code: isKey ? "key_daily_token_limit_reached" : "daily_token_limit_reached",
        headers: { "Retry-After": String(retry), "x-should-retry": "false", "x-ratelimit-limit-tokens": String(c.tokens), "x-ratelimit-remaining-tokens": "0" },
      };
    }
    const sharedN = c.shared?.n || 0;
    const count = Math.max(c.local.length, sharedN);
    if (c.rpm > 0 && count >= c.rpm) {
      const oldest = c.local.length >= sharedN ? c.local[0] : c.shared.first;
      const retry = Math.max(1, Math.ceil(((oldest || now) + WINDOW_MS - now) / 1000));
      return {
        log: `QUOTA${tag} request rate limit: ${count} requests in the last minute (limit ${c.rpm})`,
        message: `Too many requests: ${whose} limit is ${c.rpm} request${c.rpm === 1 ? "" : "s"} per minute. Try again in ${retry} s.`,
        code: "rate_limit_exceeded",
        headers: { "Retry-After": String(retry), "x-ratelimit-limit-requests": String(c.rpm), "x-ratelimit-remaining-requests": "0" },
      };
    }
  }

  for (const [k, list] of [[uKey, checks[0].local], [kKey, checks[1]?.local || recent(kKey)]]) {
    list.push(now);
    RECENT.set(k, list);
  }
  while (RECENT.size > 10000) RECENT.delete(RECENT.keys().next().value);
  TICKS.push({ user_id: who.user_id, key_id: who.key_id, ts: now });
  return null;
}

// D1 statements that save the counted requests (run in the same batch as the logs).
export function tickStatements(db) {
  if (!TICKS.length) return [];
  const rows = TICKS.splice(0, TICKS.length);
  const stmt = db.prepare("INSERT INTO request_ticks (user_id, key_id, ts) VALUES (?, ?, ?)");
  const out = rows.map((r) => stmt.bind(r.user_id, r.key_id ?? null, r.ts));
  if (Math.random() < 0.1) out.push(db.prepare("DELETE FROM request_ticks WHERE ts < ?").bind(Date.now() - 5 * WINDOW_MS));
  return out;
}

// A key's own limit: empty or 0 = none (only the account's limits apply), else a positive whole number.
export function parseKeyLimit(v, max) {
  if (v === null || v === "" || v === undefined || v === 0 || v === "0") return { ok: true, value: null };
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > max) return { ok: false };
  return { ok: true, value: n };
}

// Admin: set a user's limits. Each value: null = default, 0 = no limit, else a positive whole number.
export function parseLimit(v, max) {
  if (v === null || v === "" || v === undefined) return { ok: true, value: null };
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0 || n > max) return { ok: false };
  return { ok: true, value: n };
}
