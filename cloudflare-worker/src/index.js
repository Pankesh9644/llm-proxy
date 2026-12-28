// OpenAI-compatible LLM proxy on Cloudflare Workers (free plan).
// One URL for Hermes; each request tries Gemini -> Groq -> OpenRouter -> Ollama Cloud -> Workers AI and returns the first
// provider that answers. Keys are Worker secrets (wrangler secret put), never in this file.
// One log line per attempt: watch live with `npx wrangler tail`.
// Users sign up at / and create their own keys (sk-llm-...); the master key keeps working for the owner.
// This file only routes requests; the README lists what the other files do.

import { json, openaiError, NO_STORE, withSecurityHeaders } from "./http.js";
import { loadModels, MODEL_NAMES } from "./providers.js";
import { whoFields, emit, flushLogs } from "./log.js";
import { authenticate, tooManyWrongKeys, viewer } from "./auth.js";
import { clearSharedBlocks } from "./availability.js";
import { chatCompletions } from "./chat.js";
import { embeddings } from "./embeddings.js";
import { publicStatus, status } from "./status.js";
import { handlePage } from "./pages.js";
import { handleLogsApi } from "./logs-api.js";
import { handleAccount } from "./accounts.js";
import { checkLimits, flushTicks, isAdmin, migrateAdminEmails } from "./limits.js";
import { handlePoolApi } from "./pool.js";
import { checkModels } from "./health.js";

export default {
  async fetch(request, env, ctx) {
    return withSecurityHeaders(await handleRequest(request, env, ctx));
  },
  // Daily, see [triggers] in wrangler.toml.
  async scheduled(event, env) {
    loadModels(env);
    await checkModels(env);
    await flushLogs(env);
  },
};

async function handleRequest(request, env, ctx) {
  // Lets a request run to its end (and be logged and counted) even if the client disconnects while it waits.
  const finishAnyway = (work) => {
    ctx.waitUntil(work.then(() => flushLogs(env), () => flushLogs(env)));
    return work;
  };
  {
    const path = new URL(request.url).pathname.replace(/\/+$/, "");
    if (path === "/health") return json(200, { status: "ok" });
    loadModels(env);
    await migrateAdminEmails(env); // once per instance: a D1 read until done
    const url = new URL(request.url);
    if (request.method === "GET") {
      const res = await handlePage(request, env, url, path, ctx);
      if (res) return res;
    }
    if (path.startsWith("/logs/")) return handleLogsApi(request, env, url, path, ctx);
    if (path === "/api/session") {
      // Who is logged in, for the navigation bar.
      const v = await viewer(request, env, ctx);
      return json(200, { logged_in: Boolean(v.user), email: v.user?.email ?? null, name: v.user?.name ?? null, admin: v.admin }, NO_STORE);
    }
    if (path === "/api/provider-keys" || path.startsWith("/api/provider-keys/")) return handlePoolApi(request, env, path, (slot) => clearSharedBlocks(env, [slot]));
    if (path.startsWith("/auth/") || path.startsWith("/api/")) return handleAccount(request, env, path);

    const who = await authenticate(request, env, ctx);
    if (who?.blocked) return tooManyWrongKeys();
    if (!who) return openaiError(401, "Invalid or missing API key. Log in and create your own key at " + new URL(request.url).origin + "/keys", "authentication_error");

    if (request.method === "GET" && path === "/status") {
      if (who.owner || isAdmin(who)) return status(env);
      return json(200, publicStatus(await (await status(env)).json()));
    }
    if (request.method === "POST" && /^\/(v1\/)?(chat\/completions|embeddings)$/.test(path)) {
      // Per-user limits (tokens per day, requests per minute). The master key is never limited.
      const over = await checkLimits(env, who).catch((err) => (console.log(`[llm-request] limit check failed: ${err.message}`), null));
      if (over) {
        emit("QUOTA", over.log, whoFields(who));
        ctx.waitUntil(flushLogs(env));
        return json(429, { error: { message: over.message, type: "rate_limit_exceeded", code: over.code } }, over.headers);
      }
      if (env.LOGS_DB) ctx.waitUntil(flushTicks(env.LOGS_DB)); // other instances count this request at once
    }
    if (request.method === "POST" && (path === "/v1/embeddings" || path === "/embeddings")) {
      return finishAnyway(embeddings(request, env, who, ctx));
    }
    if (request.method === "GET" && (path === "/v1/models" || path === "/models")) {
      return json(200, {
        object: "list",
        data: [...Object.keys(MODEL_NAMES), "embed"].map((id) => ({ id, object: "model", owned_by: "llm-proxy" })),
      });
    }
    if (request.method === "POST" && (path === "/v1/chat/completions" || path === "/chat/completions")) {
      return finishAnyway(chatCompletions(request, env, ctx, who));
    }
    return openaiError(404, `No route for ${request.method} ${path}`, "invalid_request_error");
  }
}
