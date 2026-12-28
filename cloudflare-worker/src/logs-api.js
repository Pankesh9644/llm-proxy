// /logs/*: data for the public log page and the admin page, and the admin's actions.

import FRIENDLY_JS from "../../pages/friendly.js"; // imported as text (see wrangler.toml)
import NAV_JS from "../../pages/nav.js";
import { json, openaiError, NO_STORE, script } from "./http.js";
import { PROVIDERS } from "./providers.js";
import { tooManyWrongKeys, viewer } from "./auth.js";
import { resetProvider } from "./availability.js";
import { publicStatus, status } from "./status.js";
import { adminUsers, adminKeys, adminRevokeKey, setUserDisabled, setUserLimits, setUserAdmin, adminResetPassword, sameSite } from "./accounts.js";
import { defaultLimits, parseLimit, isAdmin, isOwner, sharedCap, setSharedCap } from "./limits.js";
import { checkModels } from "./health.js";
import { flushLogs } from "./log.js";
import { adminPool, adminSetPaused } from "./pool.js";

// A failed attempt's reason in a few words, for viewers who may not see the provider's error text.
function errorCategory(msg) {
  const status = (msg.match(/status=(\d{3})/) || [])[1];
  const t = msg.toLowerCase();
  if (/too large|context.length|maximum context/.test(t)) return "request too large";
  if (/per.?day|daily|\brpd\b|\btpd\b/.test(t)) return "daily limit reached";
  if (status === "402" || /credits|billing|payment/.test(t)) return "out of credits";
  if (status === "429" || /rate.?limit|quota|too many requests/.test(t)) return "rate limit hit";
  if (status === "403" && /moderation|flagged/.test(t)) return "rejected the request";
  if (status === "503" || /high demand|overloaded|unavailable/.test(t)) return "busy right now";
  if (status === "401" || status === "403" || /invalid api key|unauthori[sz]ed/.test(t)) return "key rejected";
  if (/timed? ?out|timeout/.test(t)) return "timed out";
  if (status === "400" || status === "422") return "rejected the request";
  return status ? `error ${status}` : "error";
}

// What the public (and non-admin users) may see of a log line: no emails, keys or account ids, and no provider
// error text (it can repeat parts of the request); a FAIL line keeps its status and gets "error=[reason]".
const publicMessage = (r) => scrub(r.level === "FAIL" ? String(r.message || "").replace(/(\s+error=).*$/s, (_, pre) => `${pre}[${errorCategory(r.message)}]`) : r.message);
const scrub = (text) => String(text || "")
  .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, "[email]")
  .replace(/\bsk-[\w-]{6,}/g, "sk-…")
  .replace(/\borg_[a-z0-9]+/gi, "org_…");

export async function handleLogsApi(request, env, url, path, ctx) {
  if (path === "/logs/friendly.js") return script(FRIENDLY_JS);
  if (path === "/logs/nav.js") return script(NAV_JS);
  if (!env.LOGS_DB) return json(503, { error: { message: "LOGS_DB is not bound" } });
  const v = await viewer(request, env, ctx);
  if (v.blocked && !v.user) return tooManyWrongKeys();

  if (path === "/logs/api/status") {
    // Admins: everything. Everyone else: which providers are up, not how many keys or how much quota is left.
    const data = await (await status(env)).json();
    return json(200, v.admin ? data : publicStatus(data), NO_STORE);
  }

  if (path === "/logs/api/rows") {
    // Public. Everyone sees the requester's display name (never the email); admins also see the email;
    // a logged-in user sees "you" on their own requests. No name set -> nothing shown (except to admins).
    const int = (v, d) => (Number.isFinite(Number(v)) && v !== null && v !== "" ? Math.trunc(Number(v)) : d);
    const after = Math.max(0, int(url.searchParams.get("after"), 0));
    const limit = Math.min(500, Math.max(1, int(url.searchParams.get("limit"), 300)));
    const { results } = await env.LOGS_DB.prepare(
      `SELECT l.id, l.ts, l.level, l.provider, l.model, l.seconds, l.tokens_in, l.tokens_out, l.message, l.user_id,
              CASE WHEN l.user_id = 0 THEN 'owner' ELSE u.email END AS email,
              CASE WHEN l.user_id = 0 THEN 'owner' ELSE NULLIF(TRIM(u.name), '') END AS name
         FROM logs l LEFT JOIN users u ON u.id = l.user_id WHERE l.id > ? ORDER BY l.id DESC LIMIT ?`,
    ).bind(after, limit).all();
    const rows = results.map(({ user_id, email, name, ...r }) => {
      if (v.admin) return { ...r, user: name && email && name !== email ? `${name} (${email})` : email };
      return { ...r, message: publicMessage(r), user: v.user && user_id === v.user.id ? "you" : name ? scrub(name) : null };
    });
    return json(200, { rows }, NO_STORE);
  }

  if (!v.admin) return json(v.user ? 403 : 401, { error: "Admins only" }, NO_STORE);

  if (path === "/logs/api/summary") {
    const { results } = await env.LOGS_DB.prepare(
      `SELECT provider,
              SUM(level = 'OK') AS ok, SUM(level = 'FAIL') AS failed,
              SUM(COALESCE(tokens_in, 0)) AS tokens_in, SUM(COALESCE(tokens_out, 0)) AS tokens_out,
              AVG(CASE WHEN level = 'OK' THEN seconds END) AS avg_seconds
         FROM logs WHERE ts > ? AND level IN ('OK', 'FAIL') AND provider IS NOT NULL
        GROUP BY provider ORDER BY ok DESC`,
    ).bind(Date.now() - 24 * 3600 * 1000).all();
    return json(200, { rows: results }, NO_STORE);
  }
  if (path === "/logs/api/hourly") {
    // Hours start on the viewer's local clock (offset = their UTC offset in minutes).
    const offMin = Number(url.searchParams.get("offset") || 0);
    const off = Math.max(-840, Math.min(840, Number.isFinite(offMin) ? offMin : 0)) * 60000;
    const { results } = await env.LOGS_DB.prepare(
      `SELECT CAST((ts + ?1) / 3600000 AS INTEGER) * 3600000 - ?1 AS hour, -- D1 stores ts as REAL
              SUM(level = 'OK') AS ok, SUM(level = 'FAIL') AS failed,
              SUM(COALESCE(tokens_in, 0) + COALESCE(tokens_out, 0)) AS tokens
         FROM logs WHERE ts > ?2 AND level IN ('OK', 'FAIL')
        GROUP BY hour ORDER BY hour`,
    ).bind(Math.trunc(off), Date.now() - 24 * 3600 * 1000).all();
    return json(200, { rows: results }, NO_STORE);
  }
  if (path === "/logs/api/users" && request.method === "GET") {
    const data = await adminUsers(env.LOGS_DB);
    data.users = data.users.map((u) => ({ ...u, admin: isAdmin(u), owner: isOwner(u, env) }));
    return json(200, { ...data, defaults: defaultLimits(env), shared: await sharedCap(env), can_manage_admins: v.owner }, NO_STORE);
  }
  if (path === "/logs/api/settings" && request.method === "POST") {
    // { shared_daily_tokens }: null = back to the default, 0 = no cap.
    if (!sameSite(request)) return json(403, { error: "Cross-site request refused" });
    const body = await request.json().catch(() => ({}));
    const t = parseLimit(body.shared_daily_tokens, 100_000_000_000);
    if (!t.ok) return json(400, { error: "The shared cap must be a whole number of 0 or more (0 = no cap), or empty for the default." });
    await setSharedCap(env.LOGS_DB, t.value);
    return json(200, { ok: true, shared: await sharedCap(env) }, NO_STORE);
  }
  const userKeys = path.match(/^\/logs\/api\/users\/(\d+)\/keys$/);
  if (userKeys && request.method === "GET") return json(200, { keys: await adminKeys(env.LOGS_DB, Number(userKeys[1])) }, NO_STORE);
  const revokeKey = path.match(/^\/logs\/api\/keys\/(\d+)\/revoke$/);
  if (revokeKey && request.method === "POST") {
    if (!sameSite(request)) return json(403, { error: "Cross-site request refused" });
    const found = await adminRevokeKey(env.LOGS_DB, Number(revokeKey[1]));
    return found ? json(200, { ok: true }, NO_STORE) : json(404, { error: "Key not found or already revoked" });
  }
  const reset = path.match(/^\/logs\/api\/providers\/(\w+)\/reset$/);
  if (reset && request.method === "POST") {
    // Forget why a provider was skipped (e.g. after replacing its key), so the next request tries it.
    if (!sameSite(request)) return json(403, { error: "Cross-site request refused" });
    if (!Object.hasOwn(PROVIDERS, reset[1])) return json(404, { error: "Unknown provider" });
    await resetProvider(env, reset[1]);
    return json(200, { ok: true }, NO_STORE);
  }
  if (path === "/logs/api/health" && request.method === "POST") {
    if (!sameSite(request)) return json(403, { error: "Cross-site request refused" });
    const health = await checkModels(env);
    ctx.waitUntil(flushLogs(env));
    return json(200, health, NO_STORE);
  }
  if (path === "/logs/api/pool" && request.method === "GET") return json(200, await adminPool(env.LOGS_DB), NO_STORE);
  const poolToggle = path.match(/^\/logs\/api\/pool\/(\d+)$/);
  if (poolToggle && request.method === "POST") {
    if (!sameSite(request)) return json(403, { error: "Cross-site request refused" });
    const body = await request.json().catch(() => ({}));
    const found = await adminSetPaused(env.LOGS_DB, Number(poolToggle[1]), Boolean(body.paused));
    return found ? json(200, { ok: true }, NO_STORE) : json(404, { error: "Key not found" });
  }
  const toggle = path.match(/^\/logs\/api\/users\/(\d+)$/);
  if (toggle && request.method === "POST") {
    if (!sameSite(request)) return json(403, { error: "Cross-site request refused" });
    const body = await request.json().catch(() => ({}));
    let found;
    const target = await env.LOGS_DB.prepare("SELECT email, is_admin FROM users WHERE id = ?").bind(Number(toggle[1])).first();
    if (!target) return json(404, { error: "User not found" });
    if (body.reset_password) {
      // Admins reset users' passwords; an admin's (or the owner's) only the owner can.
      if (isAdmin(target) && !v.owner) return json(403, { error: "Only the owner can reset an admin's password." });
      const temp = await adminResetPassword(env.LOGS_DB, Number(toggle[1]));
      return temp ? json(200, { ok: true, temporary_password: temp }, NO_STORE) : json(404, { error: "User not found" });
    }
    if ("admin" in body) {
      // Only the owner (or the master key) makes or removes admins; the owner always stays one.
      if (!v.owner) return json(403, { error: "Only the owner can make or remove admins." });
      if (isOwner(target, env)) return json(400, { error: "The owner is always an admin." });
      found = await setUserAdmin(env.LOGS_DB, Number(toggle[1]), Boolean(body.admin));
    } else if ("token_limit" in body || "rpm_limit" in body) {
      // Limits: null = default, 0 = no limit.
      const t = parseLimit(body.token_limit, 1_000_000_000), r = parseLimit(body.rpm_limit, 100_000);
      if (!t.ok || !r.ok) return json(400, { error: "Limits must be whole numbers of 0 or more (0 = no limit), or empty for the default." });
      found = await setUserLimits(env.LOGS_DB, Number(toggle[1]), t.value, r.value);
    } else {
      if (body.disabled && isOwner(target, env)) return json(400, { error: "The owner can't be disabled." });
      if (body.disabled && isAdmin(target) && !v.owner) return json(403, { error: "Only the owner can disable an admin." });
      found = await setUserDisabled(env.LOGS_DB, Number(toggle[1]), Boolean(body.disabled));
    }
    return found ? json(200, { ok: true }, NO_STORE) : json(404, { error: "User not found" });
  }
  return openaiError(404, `No route for ${path}`, "invalid_request_error");
}
