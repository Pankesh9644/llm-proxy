// Per-user traffic limits on /v1: tokens per UTC day and requests per minute.
// Defaults come from wrangler.toml [vars]; each user can be given their own on /admin
// (users.token_limit / users.rpm_limit: NULL = default, 0 = no limit). The master key (owner) is never limited.
//
// Tokens per day: read from usage_daily, which is written right after each request, so the request that
// crosses the limit still finishes and the next one is refused.
// Requests per minute: request_ticks in D1 (shared by all Cloudflare instances, written right after the
// request) plus a count kept on this instance, so a burst from one client is caught at once.

const RECENT = new Map(); // user_id -> timestamps of requests this instance accepted in the last minute
const TICKS = []; // { user_id, ts } not yet written to D1 (flushed with the logs)
const WINDOW_MS = 60_000;

const asLimit = (v, fallback) => {
  const n = Number(v);
  return v != null && v !== "" && Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
};

export function defaultLimits(env) {
  return { tokens_day: asLimit(env.DEFAULT_DAILY_TOKENS, 200_000), rpm: asLimit(env.DEFAULT_RPM, 20) };
}

// { tokens_day, rpm, custom_tokens, custom_rpm } for a user row with token_limit / rpm_limit. 0 = no limit.
export function limitsFor(user, env) {
  const d = defaultLimits(env);
  return {
    tokens_day: user.token_limit ?? d.tokens_day,
    rpm: user.rpm_limit ?? d.rpm,
    custom_tokens: user.token_limit != null,
    custom_rpm: user.rpm_limit != null,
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

// null = allowed (and counted); otherwise { status: 429, kind, message, retry_after, headers } to send back.
export async function checkLimits(env, who) {
  if (!who || who.user_id === 0 || !env.LOGS_DB) return null;
  const lim = limitsFor(who, env);
  const now = Date.now();
  const local = (RECENT.get(who.user_id) || []).filter((t) => t > now - WINDOW_MS);

  const [tok, ticks] = await env.LOGS_DB.batch([
    env.LOGS_DB.prepare("SELECT COALESCE(SUM(tokens_in + tokens_out), 0) AS t FROM usage_daily WHERE user_id = ? AND day = ?").bind(who.user_id, today()),
    env.LOGS_DB.prepare("SELECT COUNT(*) AS n, MIN(ts) AS first FROM request_ticks WHERE user_id = ? AND ts > ?").bind(who.user_id, now - WINDOW_MS),
  ]);
  const used = tok.results[0]?.t || 0;
  const shared = ticks.results[0] || { n: 0, first: null };

  if (lim.tokens_day > 0 && used >= lim.tokens_day) {
    const retry = secondsToMidnightUtc();
    return {
      kind: "daily_tokens",
      log: `QUOTA daily token limit reached: ${used} of ${lim.tokens_day} tokens today`,
      message: `Daily token limit reached: you used ${used.toLocaleString("en")} tokens today and your limit is ${lim.tokens_day.toLocaleString("en")}. It resets at 00:00 UTC (in ${retry < 3600 ? Math.ceil(retry / 60) + " min" : Math.round(retry / 3600) + " h"}).`,
      code: "daily_token_limit_reached",
      headers: { "Retry-After": String(retry), "x-should-retry": "false", "x-ratelimit-limit-tokens": String(lim.tokens_day), "x-ratelimit-remaining-tokens": "0" },
    };
  }
  const count = Math.max(local.length, shared.n || 0);
  if (lim.rpm > 0 && count >= lim.rpm) {
    const oldest = local.length >= (shared.n || 0) ? local[0] : shared.first;
    const retry = Math.max(1, Math.ceil(((oldest || now) + WINDOW_MS - now) / 1000));
    return {
      kind: "rpm",
      log: `QUOTA request rate limit: ${count} requests in the last minute (limit ${lim.rpm})`,
      message: `Too many requests: your limit is ${lim.rpm} requests per minute. Try again in ${retry} s.`,
      code: "rate_limit_exceeded",
      headers: { "Retry-After": String(retry), "x-ratelimit-limit-requests": String(lim.rpm), "x-ratelimit-remaining-requests": "0" },
    };
  }

  local.push(now);
  RECENT.set(who.user_id, local);
  if (RECENT.size > 5000) RECENT.delete(RECENT.keys().next().value);
  TICKS.push({ user_id: who.user_id, ts: now });
  return null;
}

// D1 statements that save the counted requests (run in the same batch as the logs).
export function tickStatements(db) {
  if (!TICKS.length) return [];
  const rows = TICKS.splice(0, TICKS.length);
  const stmt = db.prepare("INSERT INTO request_ticks (user_id, ts) VALUES (?, ?)");
  const out = rows.map((r) => stmt.bind(r.user_id, r.ts));
  if (Math.random() < 0.1) out.push(db.prepare("DELETE FROM request_ticks WHERE ts < ?").bind(Date.now() - 5 * WINDOW_MS));
  return out;
}

// Admin: set a user's limits. Each value: null = default, 0 = no limit, else a positive whole number.
export function parseLimit(v, max) {
  if (v === null || v === "" || v === undefined) return { ok: true, value: null };
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0 || n > max) return { ok: false };
  return { ok: true, value: n };
}
