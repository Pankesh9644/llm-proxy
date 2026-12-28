// Daily check that every configured model still answers (cron in wrangler.toml, or "Check models now" on /admin).
// Free models get renamed or retired without notice; requests then quietly fall back to the next provider.
//
// Each model gets one tiny request. The result is one of:
//   ok       it answered
//   broken   the provider refused the model or the request (e.g. 404: retired), or the answer was unusable
//   unknown  couldn't be checked: no key, no credits, a limit, or the provider didn't respond
// It only reports: routing isn't changed, and keys aren't paused.

import { PROVIDERS, EMBED } from "./providers.js";
import { slotsFor, REASON_TEXT, MAX_KEYS_PER_PROVIDER, isOutage } from "./availability.js";
import { classify } from "./provider-errors.js";
import { requestFor } from "./request.js";
import { runWorkersAI } from "./workers-ai.js";
import { attemptTimeout, within } from "./timeouts.js";
import { loadPool } from "./pool.js";
import { emit } from "./log.js";

const SETTING = "model_health"; // row in the settings table: { at, results: { gemini: {...}, ..., embed: {...} } }

const post = (url, slot, body, signal) => fetch(url, {
  method: "POST", signal, body: JSON.stringify(body),
  headers: { Authorization: `Bearer ${slot.secret}`, "Content-Type": "application/json" },
});

function chatCheck(name, env) {
  const p = PROVIDERS[name];
  const body = requestFor(name, { messages: [{ role: "user", content: "Reply with: OK" }], max_tokens: 50 }, p.model, p.extra);
  return {
    model: p.model, slots: name,
    send: (slot, signal) => (p.binding ? runWorkersAI(env[p.binding], body, signal) : post(env[`${name.toUpperCase()}_URL`] || p.url, slot, body, signal)),
    problem: (data) => (Array.isArray(data?.choices) && data.choices.length ? null : "answer without choices"),
  };
}

function embedCheck(env) {
  return {
    model: EMBED.model, slots: "gemini",
    send: (slot, signal) => post(env.EMBED_URL || EMBED.url, slot, { model: EMBED.model, input: "OK", dimensions: EMBED.dimensions }, signal),
    problem: (data) => {
      const size = data?.data?.[0]?.embedding?.length;
      return size === EMBED.dimensions ? null : size ? `vectors have ${size} numbers instead of ${EMBED.dimensions}` : "answer without a vector";
    },
  };
}

// One request with one key: { state, reason (safe to show anyone), detail (the provider's words, admins only) }.
async function tryKey(check, slot, env) {
  const controller = new AbortController();
  try {
    const { ok, status, text } = await within((async () => {
      const res = await check.send(slot, controller.signal);
      return { ok: res.ok, status: res.status, text: await res.text() };
    })(), attemptTimeout(env));
    if (ok) {
      let data;
      try { data = JSON.parse(text); } catch { return { state: "broken", reason: "invalid answer (not JSON)" }; }
      const problem = check.problem(data);
      return problem ? { state: "broken", reason: problem } : { state: "ok" };
    }
    const detail = text.replace(/\s+/g, " ").slice(0, 200);
    const keyProblem = classify(status, text);
    if (keyProblem) return { state: "unknown", reason: REASON_TEXT[keyProblem], detail };
    const down = status === 500 || isOutage(status) || status === 403;
    return { state: down ? "unknown" : "broken", reason: `HTTP ${status}`, detail };
  } catch (e) {
    controller.abort();
    return { state: "unknown", reason: e.name === "AbortError" ? "timed out" : "could not be reached", stop: true };
  }
}

// Tries up to MAX_KEYS_PER_PROVIDER keys until one gets an answer; "broken" outranks "unknown".
async function runCheck(check, env, pool) {
  if (!check.model) return { state: "unknown", reason: "no model set" };
  const slots = slotsFor(check.slots, env, pool).slice(0, MAX_KEYS_PER_PROVIDER);
  let worst = { state: "unknown", reason: "no API key" };
  for (const [i, slot] of slots.entries()) {
    const { stop, ...result } = await tryKey(check, slot, env);
    if (result.state === "ok") return result;
    if (i === 0 || (result.state === "broken" && worst.state !== "broken")) worst = result;
    if (stop) break;
  }
  return worst;
}

export async function loadHealth(env) {
  if (!env.LOGS_DB) return null;
  try {
    const row = await env.LOGS_DB.prepare("SELECT value FROM settings WHERE key = ?").bind(SETTING).first();
    return row ? JSON.parse(row.value) : null;
  } catch {
    return null;
  }
}

// Checks all models at the same time and saves the result. broken_since and last_ok are carried over from
// earlier checks of the same model.
export async function checkModels(env) {
  const [pool, before] = await Promise.all([loadPool(env), loadHealth(env)]);
  const now = Date.now();
  const checks = Object.fromEntries(Object.keys(PROVIDERS).map((name) => [name, chatCheck(name, env)]));
  checks.embed = embedCheck(env);
  const results = Object.fromEntries(await Promise.all(Object.entries(checks).map(async ([name, check]) => {
    const r = await runCheck(check, env, pool);
    const old = before?.results?.[name]?.model === check.model ? before.results[name] : {};
    const last_ok = r.state === "ok" ? now : old.last_ok ?? null;
    // An "unknown" day in between doesn't prove the model works again.
    const broken_since = r.state === "ok" ? null : old.broken_since ?? (r.state === "broken" ? now : null);
    return [name, { model: check.model, ...r, last_ok, broken_since }];
  })));
  const names = (state) => Object.entries(results).filter(([, r]) => r.state === state)
    .map(([name, r]) => (state === "ok" ? name : `${name} (${r.reason})`)).join(", ") || "none";
  emit("HEALTH", `HEALTH working=[${names("ok")}] broken=[${names("broken")}] unchecked=[${names("unknown")}]`);
  const health = { at: now, results };
  if (env.LOGS_DB) {
    await env.LOGS_DB.prepare("INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at")
      .bind(SETTING, JSON.stringify(health), now).run();
  }
  return health;
}
