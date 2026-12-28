// Which providers and keys can be used right now.

import { json } from "./http.js";
import { PROVIDERS } from "./providers.js";
import { kindsText } from "./routing.js";
import { emit } from "./log.js";

// ---- Credit / limit tracking -------------------------------------------------------------
// Tracked per key ("slot"): "gemini" = the owner's own key (Worker secret), "gemini#12" = pooled key 12.
// A key that answers "no credits" (402), "limit reached" (429) or "invalid key" (401/403) is left out
// until it should work again; a provider is skipped only when all of its keys are out. Kept in memory and in KV (LLM_STATE) so every Cloudflare
// instance knows; KV can take up to a minute to reach other locations.
const SKIP_SECONDS = { no_credits: 30 * 60, daily_limit: 60 * 60, rate_limit: 60, invalid_key: 6 * 3600 };
export const REASON_TEXT = { no_credits: "no credits left", daily_limit: "daily limit reached", rate_limit: "rate limit reached", invalid_key: "key rejected", down: "not responding" };
// slot -> { reason, until, at }, or { cleared: true, until, at } when the block was lifted at `at`: kept so an
// older block still held by KV or another instance isn't taken over again (see loadSharedState).
const EXHAUSTED = new Map();
export const MAX_KEYS_PER_PROVIDER = 3; // keys of one provider tried per request before moving on
const ROTATE = new Map(); // provider -> counter, to spread requests over its keys

// All keys for a provider: the owner's own (Worker secret) first in the list, then the pool. Rotated per request.
export function slotsFor(name, env, pool) {
  const p = PROVIDERS[name];
  const slots = [];
  if (p.binding) return env[p.binding] ? [{ id: name, secret: null, poolId: null }] : []; // Workers AI: the binding, no keys
  if (env[p.key]) slots.push({ id: name, secret: env[p.key], poolId: null });
  for (const k of pool.get(name) || []) slots.push({ id: `${name}#${k.id}`, secret: k.secret, poolId: k.id });
  return slots;
}

export function rotated(name, slots) {
  if (slots.length < 2) return slots;
  const n = ROTATE.get(name) || 0;
  ROTATE.set(name, n + 1);
  const start = n % slots.length;
  return [...slots.slice(start), ...slots.slice(0, start)];
}

// Summary for a provider: keys that can take a request of `needed` tokens, or why none can (soonest-back first).
// down: the provider itself isn't responding (see noteOutage), whatever its keys' state.
export function providerState(name, env, pool, needed = 0) {
  const slots = slotsFor(name, env, pool);
  const down = downUntil(name);
  if (!PROVIDERS[name].model) return { slots, free: [], down, why: "no model set", until: Infinity };
  const available = slots.filter((s) => isAvailable(s.id));
  const free = available.filter((s) => !quotaBlocks(s.id, needed));
  if (free.length) return { slots, free, down, ...(down && { why: REASON_TEXT.down, until: down }) };
  if (!slots.length) return { slots, free, down, why: "no API key", until: Infinity };
  if (available.length) {
    const [first] = available.map((s) => QUOTA.get(s.id)).sort((a, b) => b.tokens - a.tokens);
    return { slots, free, down, why: `only ${first.tokens} tokens left this minute, request needs ~${needed}`, until: first.tokensResetAt };
  }
  const soonest = slots.map((s) => EXHAUSTED.get(s.id)).filter(Boolean).sort((a, b) => a.until - b.until)[0];
  return { slots, free, down, why: soonest ? REASON_TEXT[soonest.reason] + (slots.length > 1 ? ` on all ${slots.length} keys` : "") : "unavailable", until: soonest?.until ?? Date.now() + 60_000 };
}
const STATE_KEY = "exhausted";

// Merge the shared record (KV, written by any instance) into this instance's memory.
export async function loadSharedState(env) {
  if (!env.LLM_STATE) return;
  try {
    const shared = await env.LLM_STATE.get(STATE_KEY, "json");
    for (const [name, e] of Object.entries(shared || {})) {
      if (e.until <= Date.now()) continue;
      const mine = EXHAUSTED.get(name);
      // Lifted on one side: the newer of the two wins. Otherwise the longer block does.
      const take = !mine || (mine.cleared || e.cleared ? (e.at || 0) > (mine.at || 0) : e.until > mine.until);
      if (take) EXHAUSTED.set(name, e);
    }
  } catch (err) {
    console.log(`[llm-request] could not read shared state: ${err.message}`);
  }
}

// Write this instance's record back so other instances skip the same providers.
export async function saveSharedState(env) {
  if (!env.LLM_STATE) return;
  const now = Date.now();
  const live = Object.fromEntries([...EXHAUSTED].filter(([, e]) => e.until > now));
  const ttl = Math.max(60, Math.ceil((Math.max(now, ...Object.values(live).map((e) => e.until)) - now) / 1000));
  try {
    await env.LLM_STATE.put(STATE_KEY, JSON.stringify(live), { expirationTtl: ttl });
  } catch (err) {
    console.log(`[llm-request] could not save shared state: ${err.message}`);
  }
}

// Lifts blocks for every instance (a key was checked again, or an admin reset the provider).
function clearBlocks(ids) {
  const now = Date.now();
  for (const id of ids) {
    // Has to outlive the block it lifts.
    EXHAUSTED.set(id, { cleared: true, at: now, until: Math.max(EXHAUSTED.get(id)?.until || 0, now + SKIP_SECONDS.invalid_key * 1000) });
    QUOTA.delete(id);
  }
}

export async function clearSharedBlocks(env, ids) {
  await loadSharedState(env); // so the other keys' blocks are kept when this is written back
  clearBlocks(ids);
  await saveSharedState(env);
}

export async function resetProvider(env, name) {
  await loadSharedState(env);
  OUTAGES.delete(name);
  await clearSharedBlocks(env, [name, downId(name), ...[...EXHAUSTED.keys()].filter((id) => id.startsWith(`${name}#`))]);
}

// ---- Outages ---------------------------------------------------------------------------------
// A provider that times out, can't be reached or answers 502-504 / 52x several times in a row is moved to the
// end of the order for a while (longer each time), so requests don't each wait for it first. It is still tried
// when every other provider fails; any answer from it ends the pause. (500 isn't counted: a request can cause it.)
const OUTAGES = new Map(); // provider -> { score, pauses, last } (this instance; the pause itself is shared)
const OUTAGE_SCORE = 2;
const OUTAGE_PAUSE_MS = 2 * 60_000, OUTAGE_MAX_PAUSE_MS = 10 * 60_000;
const downId = (name) => `${name}!down`;
export const isOutage = (status) => (status >= 502 && status <= 504) || (status >= 520 && status <= 529);

function downUntil(name) {
  const e = EXHAUSTED.get(downId(name));
  return e && !e.cleared && e.until > Date.now() ? e.until : null;
}

// Returns true when this starts a pause (shared state has to be saved).
export function noteOutage(name, weight = 1) {
  if (downUntil(name)) return false;
  const now = Date.now();
  let o = OUTAGES.get(name);
  if (!o || now - o.last > 2 * OUTAGE_MAX_PAUSE_MS) o = { score: 0, pauses: 0 };
  o.score += weight;
  o.last = now;
  OUTAGES.set(name, o);
  if (o.score < OUTAGE_SCORE) return false;
  const pause = Math.min(OUTAGE_MAX_PAUSE_MS, OUTAGE_PAUSE_MS * 2 ** o.pauses);
  o.pauses++;
  o.score = OUTAGE_SCORE - 1; // after the pause, one more failure is enough
  EXHAUSTED.set(downId(name), { reason: "down", at: now, until: now + pause });
  emit("OUT", `OUT   ${name}: ${REASON_TEXT.down}, skipping it for ${human(pause / 1000)}`, { provider: name });
  return true;
}

// Returns true when this ends a pause (shared state has to be saved).
export function noteResponding(name) {
  OUTAGES.delete(name);
  if (!downUntil(name)) return false;
  clearBlocks([downId(name)]);
  emit("BACK", `BACK  ${name} is responding again`, { provider: name });
  return true;
}

export const human = (secs) => (secs < 90 ? `${Math.max(0, Math.round(secs))}s` : secs < 5400 ? `${Math.round(secs / 60)} min` : `${(secs / 3600).toFixed(1)} h`);

export function markExhausted(name, reason, waitSecs) {
  const until = Date.now() + (waitSecs || SKIP_SECONDS[reason]) * 1000;
  const prev = EXHAUSTED.get(name);
  if (!prev || prev.cleared || prev.until < until) EXHAUSTED.set(name, { reason, until, at: Date.now() });
  emit("OUT", `OUT   ${name}: ${REASON_TEXT[reason]}, skipping it for ${human((until - Date.now()) / 1000)}`, { provider: name });
}

export function isAvailable(name) {
  const e = EXHAUSTED.get(name);
  if (e?.cleared) return true;
  if (e && e.until <= Date.now()) {
    EXHAUSTED.delete(name);
    emit("BACK", `BACK  ${name} may have quota again, trying it again`, { provider: name });
    return true;
  }
  return !e;
}

// Remaining quota a provider reported in x-ratelimit-* headers (Groq sends them on every answer).
// Kept in this instance's memory only (changes on every request; KV writes are limited).
export const QUOTA = new Map(); // slot (key) -> { requests, requestsResetAt, tokens, tokensResetAt }

function durationSeconds(text) {
  if (text == null) return null;
  if (/^[\d.]+$/.test(text)) return Number(text);
  let total = 0, found = false;
  for (const [, v, u] of String(text).matchAll(/([\d.]+)(ms|h|m|s)/g)) {
    total += Number(v) * { ms: 0.001, h: 3600, m: 60, s: 1 }[u];
    found = true;
  }
  return found ? total : null;
}

// Returns true when the provider has no requests left (and marks it exhausted).
export function recordQuota(name, headers) {
  const now = Date.now();
  const q = QUOTA.get(name) || {};
  let seen = false;
  for (const kind of ["requests", "tokens"]) {
    const v = headers.get(`x-ratelimit-remaining-${kind}`);
    if (v == null) continue;
    seen = true;
    q[kind] = Number(v);
    q[`${kind}ResetAt`] = now + (durationSeconds(headers.get(`x-ratelimit-reset-${kind}`)) || 60) * 1000;
  }
  if (!seen) return false;
  QUOTA.set(name, q);
  if (q.requests === 0) {
    markExhausted(name, "daily_limit", (q.requestsResetAt - now) / 1000);
    return true;
  }
  return false;
}

// True when this key has too few tokens left this minute for the request.
function quotaBlocks(slot, needed) {
  const q = QUOTA.get(slot);
  return Boolean(q && q.tokens != null && Date.now() < q.tokensResetAt && needed > q.tokens);
}

// 429 sent when every provider in the order is out of credits or rate-limited.
export function creditLimitResponse(chain, env, pool, needed, needs) {
  const now = Date.now();
  const states = chain.map((p) => [p, providerState(p, env, pool, needed)]);
  const parts = states.map(([p, st]) => `${p}: ${st.why || "unavailable"}${Number.isFinite(st.until) ? ` (try again in ${human((st.until - now) / 1000)})` : ""}`);
  const soonest = Math.min(...states.map(([, st]) => (Number.isFinite(st.until) ? st.until : now + 3600_000)));
  const wait = Math.max(1, Math.round((soonest - now) / 1000));
  const message = `Credit limit reached on all providers${needs.attachments.length ? ` that can read ${kindsText(needs.attachments)}` : ""}. ${parts.join("; ")}. Try again in ${human(wait)}, or add a provider key at /providers.`;
  emit("LIMIT", `LIMIT all providers out of credits: ${parts.join("; ")}`);
  return json(429, { error: { message, type: "credit_limit_exceeded", code: "credit_limit" } }, { "Retry-After": String(wait), "x-should-retry": "false" });
}
