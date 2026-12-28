// POST /v1/chat/completions: tries the providers in order until one answers.

import { json, openaiError } from "./http.js";
import { attemptTimeout, bodyTimeout, within } from "./timeouts.js";
import { PROVIDERS, CHAINS, MODEL_NAMES, OLD_NAMES } from "./providers.js";
import { readJson, chatRequestProblem, estimateInputTokens, rememberSignatures, requestFor } from "./request.js";
import { kindsText, requestNeeds, unreadable, canRead, reliableFirst, autoChain } from "./routing.js";
import { whoFields, emit, flushLogs, log } from "./log.js";
import { errorWords, isModeration, classify, retryAfterSeconds } from "./provider-errors.js";
import { MAX_KEYS_PER_PROVIDER, rotated, providerState, loadSharedState, saveSharedState, isOutage, noteOutage, noteResponding, markExhausted, recordQuota, creditLimitResponse } from "./availability.js";
import { loggedStream } from "./stream.js";
import { runWorkersAI } from "./workers-ai.js";
import { loadPool } from "./pool.js";

// A complete (non-streamed) answer. Throws when it isn't one: cut-off JSON, or a 200 that carries an error.
function readAnswer(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error("invalid answer (not JSON)");
  }
  if (!Array.isArray(data?.choices) || !data.choices.length) throw new Error(`answer without choices${data?.error?.message ? `: ${String(data.error.message).slice(0, 160)}` : ""}`);
  return data;
}

export async function chatCompletions(request, env, ctx, who) {
  const { body, error } = await readJson(request);
  if (error) return error;
  const problem = chatRequestProblem(body);
  if (problem) return openaiError(400, problem, "invalid_request_error");
  const requested = String(body.model || "gemini");
  const group = MODEL_NAMES[requested] || OLD_NAMES[requested];
  if (!group) return openaiError(404, `Unknown model '${requested}'. Use one of: ${Object.keys(MODEL_NAMES).join(", ")}`, "invalid_request_error");

  const needs = requestNeeds(body);
  const order = group === "auto" ? autoChain(body, needs, who) : reliableFirst(CHAINS[group], needs, true);
  const chain = order.filter((p) => canRead(p, needs));
  if (!chain.length) return openaiError(400, `No provider can read ${kindsText(needs.attachments)}${needs.attachments.length > 1 ? " in the same request. Send them separately" : ""}.`, "invalid_request_error");

  await loadSharedState(env);
  const pool = await loadPool(env);
  let changed = false;
  const save = () => changed && ctx.waitUntil(saveSharedState(env));
  const needed = estimateInputTokens(body) + Number(body.max_tokens || body.max_completion_tokens || 0);
  const usable = [], tooLarge = [];
  const skipped = order.filter((p) => !canRead(p, needs)).map((p) => `${p} (can't read ${kindsText(unreadable(p, needs))})`);
  const down = []; // not responding lately: tried last
  for (const p of chain) {
    let why = null;
    const st = providerState(p, env, pool, needed);
    if (!st.free.length) why = st.why;
    else if (needed > PROVIDERS[p].maxTokens) {
      tooLarge.push(p);
      why = `request ~${needed} tokens > its ${PROVIDERS[p].maxTokens} limit`;
    } else if (st.down) {
      down.push(p);
      why = `${st.why}, only tried if the others fail`;
    }
    if (why) skipped.push(`${p} (${why})`);
    else usable.push(p);
  }
  if (skipped.length) emit("SKIP", `SKIP  ${skipped.join(", ")}`, whoFields(who));
  usable.push(...down);
  if (!usable.length) {
    if (tooLarge.length === chain.length) {
      return json(413, { error: { message: `Request too large for every provider (~${needed} tokens). Shorten the prompt or chat history.`, type: "request_too_large", code: "context_length_exceeded" } }, { "x-should-retry": "false" });
    }
    return creditLimitResponse(chain.filter((p) => !tooLarge.includes(p)), env, pool, needed, needs);
  }

  let last = { status: 502, message: "No provider available" };
  let attempt = 0;
  for (const name of usable) {
    const p = PROVIDERS[name];
    const label = `${name}/${p.model}`;
    const keys = rotated(name, providerState(name, env, pool, needed).free).slice(0, MAX_KEYS_PER_PROVIDER);
    for (const slot of keys) {
      const started = Date.now();
      const controller = new AbortController();
      let upstream, errorText, reader, first, data;
      try {
        upstream = await within(p.binding
          ? runWorkersAI(env[p.binding], requestFor(name, body, p.model, p.extra), controller.signal)
          : fetch(env[`${name.toUpperCase()}_URL`] || p.url, { // *_URL: optional override, for testing
            method: "POST",
            headers: { Authorization: `Bearer ${slot.secret}`, "Content-Type": "application/json" },
            body: JSON.stringify(requestFor(name, body, p.model, p.extra)),
            signal: controller.signal,
          }), attemptTimeout(env));
        // Read enough to know there is an answer while the next provider can still take over.
        if (!upstream.ok) errorText = await within(upstream.text(), bodyTimeout(env));
        else if (body.stream) {
          reader = upstream.body.getReader();
          first = await within(reader.read(), bodyTimeout(env));
          if (first.done) throw new Error("empty answer");
        } else data = readAnswer(await within(upstream.text(), bodyTimeout(env)));
      } catch (e) {
        controller.abort();
        reader?.cancel().catch(() => {});
        const timedOut = e.name === "AbortError";
        last = { status: timedOut ? 504 : 502, message: `${name}: ${timedOut ? "timed out" : e.message}` };
        log("FAIL", name, label, Date.now() - started, `  error=${last.message}`, undefined, who, { ...slot, error: last.message });
        // Without streaming, a long answer can also take this long, so those timeouts count half.
        if (noteOutage(name, timedOut && !body.stream ? 0.5 : 1)) changed = true;
        attempt++;
        break; // network trouble: another key of the same provider won't help
      }
      if (recordQuota(slot.id, upstream.headers)) changed = true;

      if (!upstream.ok) {
        const full = errorText.replace(/\s+/g, " ");
        const text = full.slice(0, 300);
        last = { status: upstream.status, message: `${name} returned ${upstream.status}: ${text}` };
        const reason = classify(upstream.status, full);
        log("FAIL", name, label, Date.now() - started, `  status=${upstream.status}  error=${text.slice(0, 160)}`, undefined, who,
          { ...slot, error: `${upstream.status}: ${text.slice(0, 150)}`, invalid: reason === "invalid_key" && slot.poolId != null });
        attempt++;
        if (reason) {
          markExhausted(slot.id, reason, reason === "invalid_key" ? null : retryAfterSeconds(upstream.headers, full));
          changed = true;
          continue; // this key is out: try the provider's next key
        }
        if (isOutage(upstream.status) ? noteOutage(name) : upstream.status !== 500 && noteResponding(name)) changed = true;
        if (upstream.status === 403 && !isModeration(403, errorWords(full).toLowerCase())) continue; // may be this key only
        break; // bad request, too large, outage: try the next provider
      }

      const headers = {
        "x-llm-provider": name,
        "x-llm-model": p.model,
        "x-llm-attempted-fallbacks": String(attempt),
        "x-llm-key": slot.poolId != null ? `pool#${slot.poolId}` : "owner",
      };
      if (body.stream) {
        save();
        const clientWantsUsage = Boolean(body.stream_options?.include_usage) || Boolean(p.binding); // Workers AI: always sent
        let saved;
        ctx.waitUntil(new Promise((resolve) => { saved = resolve; })); // keeps the Worker alive to count a stream the client leaves
        const stream = loggedStream(reader, first, {
          idleMs: bodyTimeout(env), stripUsage: !clientWantsUsage, signal: request.signal,
          onDone: (usage, end, outEstimate) => {
            const cut = end === "timed out" || end === "connection lost";
            let extra = "  stream";
            if (!usage || end !== "done") { // no final count from the provider: estimate it
              const prompt_tokens = usage?.prompt_tokens ?? estimateInputTokens(body);
              const completion_tokens = Math.max(usage?.completion_tokens || 0, outEstimate);
              usage = { prompt_tokens, completion_tokens, total_tokens: prompt_tokens + completion_tokens };
              extra += "  estimated";
            }
            if (end === "cancelled") extra += "  stopped-by-client";
            const error = `${name}: ${end} while streaming`;
            log(cut ? "FAIL" : "OK", name, label, Date.now() - started, cut ? `${extra}  error=${error}` : extra, usage, who, cut ? { ...slot, error } : slot);
            const share = cut ? noteOutage(name) : end === "done" && noteResponding(name);
            saved(Promise.all([flushLogs(env), share && saveSharedState(env)]));
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", ...headers },
        });
      }
      if (noteResponding(name)) changed = true;
      save();
      if (name === "gemini") rememberSignatures(data.choices[0]?.message);
      log("OK", name, label, Date.now() - started, "", data.usage, who, slot);
      return json(200, data, headers);
    }
  }
  save();
  const fitting = chain.filter((p) => !tooLarge.includes(p));
  if (fitting.every((p) => !providerState(p, env, pool, needed).free.length)) return creditLimitResponse(fitting, env, pool, needed, needs);
  return openaiError(last.status >= 400 ? last.status : 502, `All providers failed. Last error: ${last.message}`);
}
