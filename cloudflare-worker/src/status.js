import { json } from "./http.js";
import { PROVIDERS, CONFIG_PROBLEMS, EMBED, DEFAULT_ORDER } from "./providers.js";
import { TIERS } from "./routing.js";
import { providerState, loadSharedState, human, QUOTA } from "./availability.js";
import { loadPool } from "./pool.js";
import { loadHealth } from "./health.js";

// Status for non-admins: which providers are up (and when one is back), not key counts or quota left.
export function publicStatus(data) {
  delete data.config_problems;
  delete data.health;
  for (const [name, p] of Object.entries(data.providers)) {
    data.providers[name] = { model: p.model, available: p.available, ...(p.built_in && { built_in: true }),
      ...(!p.available && { reason: String(p.reason || "").replace(/ on all \d+ keys$/, ""), ...(p.back_in && { back_in: p.back_in }) }) };
  }
  return data;
}

// Provider availability, reset times and reported quota (as known to this instance + shared KV).
export async function status(env) {
  await loadSharedState(env);
  const pool = await loadPool(env);
  const now = Date.now();
  const providers = {};
  for (const [name, p] of Object.entries(PROVIDERS)) {
    const st = providerState(name, env, pool);
    const q = QUOTA.get(name) || {};
    providers[name] = {
      model: p.model,
      reads: p.reads,
      ...(p.binding && { built_in: true }), // Workers AI: no key, the Worker's AI binding
      key_set: st.slots.length > 0,
      keys: st.slots.length,
      keys_available: st.free.length,
      shared_keys: st.slots.filter((x) => x.poolId != null).length,
      available: st.free.length > 0 && !st.down,
      ...((!st.free.length || st.down) && { reason: st.why, ...(Number.isFinite(st.until) && { back_in: human((st.until - now) / 1000) }) }),
      ...(q.requests != null && now < q.requestsResetAt && { requests_left: q.requests }),
      ...(q.tokens != null && now < q.tokensResetAt && { tokens_left_this_minute: q.tokens }),
    };
  }
  return json(200, { proxy: "Cloudflare Worker", providers, default_order: DEFAULT_ORDER, auto_tiers: TIERS, embeddings: { model: EMBED.model, dimensions: EMBED.dimensions }, config_problems: CONFIG_PROBLEMS, health: await loadHealth(env) });
}
