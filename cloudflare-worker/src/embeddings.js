// POST /v1/embeddings.

import { json, openaiError } from "./http.js";
import { attemptTimeout, bodyTimeout, within } from "./timeouts.js";
import { EMBED } from "./providers.js";
import { MAX_EMBED_INPUTS, readJson } from "./request.js";
import { log } from "./log.js";
import { classify, retryAfterSeconds } from "./provider-errors.js";
import { REASON_TEXT, MAX_KEYS_PER_PROVIDER, slotsFor, rotated, loadSharedState, saveSharedState, markExhausted, isAvailable } from "./availability.js";
import { loadPool } from "./pool.js";

export async function embeddings(request, env, who, ctx) {
  const { body, error } = await readJson(request);
  if (error) return error;
  if (body.input == null || body.input === "" || (Array.isArray(body.input) && !body.input.length)) return openaiError(400, "'input' is required.", "invalid_request_error");
  if (Array.isArray(body.input) && body.input.length > MAX_EMBED_INPUTS) return openaiError(400, `Too many inputs (max ${MAX_EMBED_INPUTS} per request).`, "invalid_request_error");
  if (body.model !== "embed") return openaiError(404, `Unknown embedding model '${body.model}'. Use: embed`, "invalid_request_error");
  if (!EMBED.model) return openaiError(503, "Embeddings are off: no model is set for them.", "invalid_request_error");
  // Gemini keys: the owner's own, then pooled ones; a key that is out moves on to the next Gemini key.
  await loadSharedState(env);
  const keys = rotated("embed", slotsFor("gemini", env, await loadPool(env)).filter((s) => isAvailable(s.id))).slice(0, MAX_KEYS_PER_PROVIDER);
  if (!keys.length) return openaiError(429, "No Gemini key is available for embeddings right now (all out of quota or none set).", "credit_limit_exceeded");
  const label = `gemini/${EMBED.model}`;
  let upstream, text, data, started, slot;
  for (slot of keys) {
    started = Date.now();
    const controller = new AbortController();
    try {
      upstream = await within(fetch(env.EMBED_URL || EMBED.url, {
        method: "POST",
        headers: { Authorization: `Bearer ${slot.secret}`, "Content-Type": "application/json" },
        body: JSON.stringify({ dimensions: EMBED.dimensions, ...body, model: EMBED.model }),
        signal: controller.signal,
      }), attemptTimeout(env));
      text = await within(upstream.text(), bodyTimeout(env));
      if (upstream.ok) data = JSON.parse(text);
    } catch (e) {
      controller.abort();
      const why = e.name === "AbortError" ? "timed out" : e instanceof SyntaxError ? "invalid answer (not JSON)" : e.message;
      log("FAIL", "embed", label, Date.now() - started, `  error=gemini: ${why}`, undefined, who, { ...slot, error: why });
      return openaiError(why === "timed out" ? 504 : 502, `Embedding failed: gemini: ${why}. Try again.`);
    }
    if (upstream.ok) break;
    const reason = classify(upstream.status, text);
    log("FAIL", "embed", label, Date.now() - started, `  status=${upstream.status}  error=${text.replace(/\s+/g, " ").slice(0, 160)}`, undefined, who,
      { ...slot, error: `${upstream.status}: ${text.slice(0, 150)}`, invalid: reason === "invalid_key" && slot.poolId != null });
    if (!reason) break;
    markExhausted(slot.id, reason, reason === "invalid_key" ? null : retryAfterSeconds(upstream.headers, text));
    ctx.waitUntil(saveSharedState(env));
  }
  if (!upstream.ok) {
    const reason = classify(upstream.status, text);
    const message = reason ? `Embedding credit limit reached on gemini: ${REASON_TEXT[reason]}. Embeddings never switch provider (vectors from different models can't be mixed).` : `Embedding failed: gemini returned ${upstream.status}: ${text.slice(0, 300)}`;
    return json(reason ? 429 : upstream.status, { error: { message, type: reason ? "credit_limit_exceeded" : "proxy_error", code: String(upstream.status) } }, reason ? { "x-should-retry": "false" } : {});
  }
  const n = Array.isArray(data.data) ? data.data.length : 0;
  const first = data.data?.[0]?.embedding;
  // base64 vectors (OpenAI SDK default) are 4-byte floats: dims = decoded bytes / 4
  const dims = typeof first === "string" ? Math.floor((first.replace(/=+$/, "").length * 3) / 4 / 4) : first?.length ?? "?";
  // Gemini's embedding API reports no usage; count input as ~4 characters per token.
  const inputTokens = Math.ceil(JSON.stringify(body.input ?? "").length / 4);
  log("OK", "embed", label, Date.now() - started, `  vectors=${n}  dims=${dims}`, { prompt_tokens: data.usage?.prompt_tokens ?? inputTokens, completion_tokens: 0, total_tokens: data.usage?.prompt_tokens ?? inputTokens }, who, slot);
  return new Response(text, { status: 200, headers: { "Content-Type": "application/json", "x-llm-provider": "gemini", "x-llm-model": EMBED.model } });
}
