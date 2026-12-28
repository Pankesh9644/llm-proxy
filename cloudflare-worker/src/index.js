import LOGS_HTML from "../../pages/logs.html"; // pages in ../../pages, imported as text (see wrangler.toml)
import DASHBOARD_HTML from "../../pages/dashboard.html";
import FRIENDLY_JS from "../../pages/friendly.js"; // imported as text (see wrangler.toml)
import NAV_JS from "../../pages/nav.js";
import APP_HTML from "./app.html"; // sign-up / log-in / API keys / usage page for users
import { handleAccount, lookupKey, usageStatements, adminUsers, adminKeys, adminRevokeKey, setUserDisabled, setUserLimits, setUserAdmin, adminResetPassword, sameSite, sessionUser, keyGuessBlocked, recordKeyFailure, KEY_BLOCK_SECONDS } from "./accounts.js";
import { checkLimits, tickStatements, flushTicks, defaultLimits, parseLimit, isAdmin, isOwner, migrateAdminEmails, ownerEmail, sharedCap, setSharedCap } from "./limits.js";
import { loadPool, poolStatements, handlePoolApi, adminPool, adminSetPaused } from "./pool.js";

// OpenAI-compatible LLM proxy on Cloudflare Workers (free plan).
// One URL for Hermes; each request tries Gemini -> Groq -> OpenRouter -> Ollama Cloud -> Workers AI and returns the first
// provider that answers. Keys are Worker secrets (wrangler secret put), never in this file.
// One log line per attempt: watch live with `npx wrangler tail`.
// Users sign up at / and create their own keys (sk-llm-...); the master key keeps working for the owner.

// reads: attachments the model takes besides text; a request with others never goes to it.
// lastFor: things it can do but not reliably; it is then tried after the other providers.
// Both checked with real requests on 2026-12-28 (Ollama: from its model's documentation). Check again when changing a model.
const PROVIDERS = {
  gemini: {
    url: "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
    key: "GEMINI_API_KEY",
    model: "gemini-3.5-flash-lite",
    reads: ["image", "audio"], // refuses "file" parts on this API
  },
  groq: {
    url: "https://api.groq.com/openai/v1/chat/completions",
    key: "GROQ_API_KEY",
    model: "qwen/qwen3.8-27b",
    reads: ["image"],
  },
  openrouter: {
    url: "https://openrouter.ai/api/v1/chat/completions",
    key: "OPENROUTER_API_KEY",
    model: "liquid/lfm-3-1.7b:free",
    reads: ["file"], // OpenRouter itself turns PDFs into text for the model
    lastFor: ["tools", "json"], // very small model; with JSON it often spends max_tokens on reasoning and answers nothing
  },
  ollama: {
    url: "https://ollama.com/v1/chat/completions",
    key: "OLLAMA_API_KEY",
    model: "gpt-oss:20b",
    reads: [],
    extra: { reasoning_effort: "low" },
  },
  // Cloudflare Workers AI: runs on Cloudflare's GPUs through the Worker's AI binding (wrangler.toml [ai]), no key.
  // Free allowance: 10,000 neurons a day per account. Thinking is off unless the client asks for reasoning.
  workersai: {
    binding: "AI",
    model: "@cf/google/gemma-4-26b-a4b-it",
    reads: ["image"],
    extra: { chat_template_kwargs: { enable_thinking: false } },
  },
};

// Largest request (input + requested output tokens) each provider's model accepts.
// Groq: its free tier allows 8,000 tokens per minute, so one request can't be bigger than that.
const CONTEXT_TOKENS = { gemini: 1_000_000, groq: 8_000, openrouter: 262_144, ollama: 131_072, workersai: 256_000 };

// ---- Request cleaning ---------------------------------------------------------------------
// Only fields each provider accepts are forwarded (an unknown field is a 400 on Gemini, e.g.
// Hermes' "thinking"). "thinking" is translated to reasoning_effort where the model supports it.
const OPENAI_FIELDS = [
  "model", "messages", "tools", "tool_choice", "parallel_tool_calls", "temperature", "top_p", "stop", "n", "user",
  "stream", "stream_options", "max_tokens", "max_completion_tokens", "response_format", "seed", "presence_penalty",
  "frequency_penalty", "logit_bias", "logprobs", "top_logprobs", "reasoning_effort",
];
const PROVIDER_FIELDS = {
  // Checked against Gemini's OpenAI-compatible API on 2026-12-24.
  gemini: OPENAI_FIELDS.filter((f) => !["seed", "presence_penalty", "frequency_penalty", "logit_bias", "logprobs", "top_logprobs"].includes(f)),
  groq: OPENAI_FIELDS.filter((f) => f !== "reasoning_effort"), // qwen on Groq only takes "none"/"default"
  openrouter: OPENAI_FIELDS,
  ollama: OPENAI_FIELDS,
  workersai: OPENAI_FIELDS.filter((f) => f !== "reasoning_effort"), // reasoning is switched with chat_template_kwargs
};

// Gemini 3 attaches a thought signature to each tool call and needs it back on the next turn;
// LangChain (Hermes) drops it. Signatures seen here are re-attached by tool-call id; an unknown one
// gets Google's documented placeholder that skips the check.
const THOUGHT_SIGNATURES = new Map(); // tool_call id -> signature (this instance only)
const SIGNATURE_PLACEHOLDER = "skip_thought_signature_validator";

function rememberSignatures(message) {
  for (const call of message?.tool_calls || []) {
    const sig = call?.extra_content?.google?.thought_signature;
    if (call?.id && sig) THOUGHT_SIGNATURES.set(call.id, sig);
  }
  while (THOUGHT_SIGNATURES.size > 5000) THOUGHT_SIGNATURES.delete(THOUGHT_SIGNATURES.keys().next().value);
}

function effortFromThinking(thinking) {
  if (!thinking || typeof thinking !== "object" || thinking.type === "disabled") return null;
  const budget = Number(thinking.budget_tokens || 0);
  return budget && budget <= 2048 ? "low" : budget && budget <= 8192 ? "medium" : budget ? "high" : "medium";
}

function requestFor(name, body, model, extra) {
  const allowed = PROVIDER_FIELDS[name] || OPENAI_FIELDS;
  const out = { ...(extra || {}) };
  for (const f of allowed) if (body[f] !== undefined) out[f] = body[f];
  const effort = body.reasoning_effort ?? effortFromThinking(body.thinking);
  if (effort && allowed.includes("reasoning_effort")) out.reasoning_effort = effort;
  if (name === "workersai" && effort && effort !== "none") out.chat_template_kwargs = { enable_thinking: true };
  if (out.max_tokens != null && out.max_completion_tokens != null) delete out.max_completion_tokens;
  // Streams: always ask for token usage (Gemini sends none otherwise, so the tokens weren't counted toward
  // limits). If the client didn't ask for it, the usage-only chunk is taken out again (see loggedStream).
  if (body.stream && name !== "workersai") out.stream_options = { ...(body.stream_options || {}), include_usage: true };
  out.model = model;
  out.messages = (body.messages || []).map((m) => {
    if (m?.role !== "assistant" || !Array.isArray(m.tool_calls)) return m;
    const tool_calls = m.tool_calls.map((c) => {
      if (name !== "gemini") {
        const { extra_content, ...rest } = c; // other providers reject Gemini's extra field
        return rest;
      }
      if (c?.extra_content?.google?.thought_signature) return c;
      const signature = THOUGHT_SIGNATURES.get(c?.id) || SIGNATURE_PLACEHOLDER;
      return { ...c, extra_content: { ...(c.extra_content || {}), google: { ...(c.extra_content?.google || {}), thought_signature: signature } } };
    });
    return { ...m, tool_calls };
  });
  return out;
}

// Embeddings (model "embed"): Gemini's free embedding model. Never falls back to another provider:
// vectors from different models can't be mixed in one index. 1536 dims unless the client asks
// (= OpenAI ada-002's size, fits pgvector indexes, max 2000).
const EMBED = {
  url: "https://generativelanguage.googleapis.com/v1beta/openai/embeddings",
  key: "GEMINI_API_KEY",
  model: "gemini-embedding-2",
  dimensions: 1536,
};

// Default order. The provider picked as the model is tried first, then the rest in this order.
const DEFAULT_ORDER = ["gemini", "groq", "openrouter", "ollama", "workersai"];
const CHAINS = Object.fromEntries(DEFAULT_ORDER.map((first) => [first, [first, ...DEFAULT_ORDER.filter((p) => p !== first)]]));

// Model names clients pick -> provider id. Names ending in "-chat" are tagged as chat models by Hermes.
// The names used before 2026-12-24 (auto, groq, openrouter) still work but are not listed.
const MODEL_NAMES = { "auto-chat": "auto", gemini: "gemini", "groq-chat": "groq", "openrouter-chat": "openrouter", ollama: "ollama", "workers-ai-chat": "workersai" };
const OLD_NAMES = { auto: "auto", groq: "groq", openrouter: "openrouter" };

// Smart routing for model "auto": the provider order depends on the request's input size.
// Small -> fastest provider; large -> big context window, Groq skipped (free tier: 8,000 tokens/minute).
const SMALL_MAX_TOKENS = 1_000;
const MEDIUM_MAX_TOKENS = 6_000;
const TIERS = {
  small: ["groq", "gemini", "openrouter", "ollama", "workersai"],
  medium: ["gemini", "groq", "openrouter", "ollama", "workersai"],
  large: ["gemini", "ollama", "openrouter", "workersai"],
};

// Rough input size: ~4 characters per token over the message text and tool definitions. Attachments aren't
// text: an image costs about the same whatever its file size, audio and files a small share of their base64.
const IMAGE_TOKENS = 1_100;
const ATTACHMENTS = { image_url: "image", input_image: "image", input_audio: "audio", file: "file" }; // part type -> kind
const isAttachment = (part) => Boolean(part && typeof part === "object" && Object.hasOwn(ATTACHMENTS, part.type));
const attachmentTokens = (part) => (ATTACHMENTS[part.type] === "image" ? IMAGE_TOKENS
  : Math.max(300, Math.ceil(String(part.input_audio?.data || part.file?.file_data || "").length / 500)));

function estimateInputTokens(body) {
  let attached = 0;
  const messages = (body.messages || []).map((m) => {
    if (!Array.isArray(m?.content)) return m;
    return { ...m, content: m.content.filter((part) => {
      if (!isAttachment(part)) return true;
      attached += attachmentTokens(part);
      return false;
    }) };
  });
  const text = JSON.stringify(messages) + (body.tools ? JSON.stringify(body.tools) : "");
  return Math.ceil(text.length / 4) + attached;
}

// ---- Routing by what the request needs -------------------------------------------------------
const KIND_TEXT = { image: "images", audio: "audio", file: "files" };
const kindsText = (kinds) => kinds.map((k) => KIND_TEXT[k]).join(" and ");

// { attachments: ["image", "audio", "file"], uses: ["tools", "json"] }, each only if the request has it.
function requestNeeds(body) {
  const kinds = new Set();
  for (const m of body.messages) {
    if (Array.isArray(m?.content)) for (const part of m.content) if (isAttachment(part)) kinds.add(ATTACHMENTS[part.type]);
  }
  const uses = [];
  if (Array.isArray(body.tools) && body.tools.length) uses.push("tools");
  if (/^json/.test(body.response_format?.type || "")) uses.push("json");
  return { attachments: Object.keys(KIND_TEXT).filter((k) => kinds.has(k)), uses };
}

const unreadable = (p, needs) => needs.attachments.filter((k) => !PROVIDERS[p].reads.includes(k));
const canRead = (p, needs) => !unreadable(p, needs).length;

// Moves providers that are unreliable at something the request uses to the end. picked: the client asked for the
// first provider by name, so it stays first.
function reliableFirst(chain, needs, picked) {
  const weak = (p, i) => !(picked && i === 0) && (PROVIDERS[p].lastFor || []).some((u) => needs.uses.includes(u));
  return [...chain.filter((p, i) => !weak(p, i)), ...chain.filter(weak)];
}

function autoChain(body, needs, who) {
  const tokens = estimateInputTokens(body);
  // Attachments are never "small": Gemini goes first.
  const tier = tokens <= SMALL_MAX_TOKENS && !needs.attachments.length ? "small" : tokens <= MEDIUM_MAX_TOKENS ? "medium" : "large";
  const chain = reliableFirst(TIERS[tier], needs, false).filter((p) => canRead(p, needs));
  const all = [...needs.attachments, ...needs.uses];
  if (chain.length) emit("ROUTE", `ROUTE auto-chat  tier=${tier}  input~${tokens} tokens${all.length ? `  needs=${all.join(",")}` : ""}  order=${chain.join(" > ")}`, { provider: chain[0], ...whoFields(who) });
  return chain;
}

// ---- Request checks -----------------------------------------------------------------------
const MAX_BODY_BYTES = 10 * 1024 * 1024; // larger bodies are refused before they're read
const MAX_OUTPUT_TOKENS = 65_536; // max_tokens above this is lowered to it (no free model writes more)
const MAX_MESSAGES = 5_000;
const MAX_EMBED_INPUTS = 2_048;

// Reads a JSON body within MAX_BODY_BYTES. Returns { body } or { error: Response }.
async function readJson(request) {
  const declared = Number(request.headers.get("Content-Length") || 0);
  if (declared > MAX_BODY_BYTES) return { error: openaiError(413, `Request body too large (max ${MAX_BODY_BYTES / 1024 / 1024} MB).`, "invalid_request_error") };
  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) return { error: openaiError(413, `Request body too large (max ${MAX_BODY_BYTES / 1024 / 1024} MB).`, "invalid_request_error") };
  try {
    const body = JSON.parse(text);
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("not an object");
    return { body };
  } catch {
    return { error: openaiError(400, "Request body must be a JSON object", "invalid_request_error") };
  }
}

// Chat request checks: an error message, or null. Lowers max_tokens / max_completion_tokens to MAX_OUTPUT_TOKENS.
function chatRequestProblem(body) {
  if (!Array.isArray(body.messages) || !body.messages.length) return "'messages' must be a non-empty array.";
  if (body.messages.length > MAX_MESSAGES) return `Too many messages (max ${MAX_MESSAGES}).`;
  if (body.n != null && body.n !== 1) return "Only n=1 is supported: free providers return one answer per request.";
  for (const f of ["max_tokens", "max_completion_tokens"]) {
    if (body[f] == null) continue;
    if (!Number.isInteger(body[f]) || body[f] < 1) return `'${f}' must be a whole number above 0.`;
    if (body[f] > MAX_OUTPUT_TOKENS) body[f] = MAX_OUTPUT_TOKENS;
  }
  return null;
}

// Time allowed for a provider to start answering before moving on to the next one, and then for the rest of a
// non-streamed answer or the next piece of a stream. (Env overrides are for tests.)
const attemptTimeout = (env) => Number(env.ATTEMPT_TIMEOUT_MS) || 30_000;
const bodyTimeout = (env) => Number(env.BODY_TIMEOUT_MS) || 60_000;

// The promise's result, or an AbortError after ms.
async function within(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error("timed out"), { name: "AbortError" })), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

const json = (status, body, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });

const openaiError = (status, message, type = "proxy_error") => json(status, { error: { message, type, code: String(status) } });

// ---- Logging ------------------------------------------------------------------------------
// Every line goes to the console (`npx wrangler tail`) and to D1 (LOGS_DB), shown at /logs.
const LOG_BUFFER = []; // lines not yet written to D1 (shared by concurrent requests; each line written once)
const LOG_RETENTION_MS = 3 * 24 * 3600 * 1000;

// Who made a request: { user_id, key_id, email }. user_id 0 = the master key (owner).
const whoFields = (who) => (who ? { user_id: who.user_id, key_id: who.key_id } : {});

function emit(level, message, fields = {}) {
  console.log(`[llm-request] ${message}`);
  LOG_BUFFER.push({ ts: Date.now(), level, message, ...fields });
}

async function flushLogs(env) {
  if (!env.LOGS_DB || !LOG_BUFFER.length) return; // counted requests (ticks) always come with log lines
  const rows = LOG_BUFFER.splice(0, LOG_BUFFER.length);
  try {
    const stmt = env.LOGS_DB.prepare(
      "INSERT INTO logs (ts, level, provider, model, seconds, tokens_in, tokens_out, message, user_id, pool_key_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    const batch = rows.map((r) =>
      stmt.bind(r.ts, r.level, r.provider ?? null, r.model ?? null, r.seconds ?? null, r.tokens_in ?? null, r.tokens_out ?? null, r.message, r.user_id ?? null, r.pool_key_id ?? null),
    );
    batch.push(...usageStatements(env.LOGS_DB, rows), ...poolStatements(env.LOGS_DB, rows), ...tickStatements(env.LOGS_DB));
    if (Math.random() < 0.02) batch.push(env.LOGS_DB.prepare("DELETE FROM logs WHERE ts < ?").bind(Date.now() - LOG_RETENTION_MS));
    await env.LOGS_DB.batch(batch);
  } catch (err) {
    console.log(`[llm-request] could not save logs: ${err.message}`);
  }
}

// slot: which key answered ({ poolId, error, invalid } for a pooled key; null/undefined = owner's own key).
function log(status, group, model, ms, extra = "", usage, who, slot) {
  const keyText = slot?.poolId != null ? `  key=#${slot.poolId}` : "";
  emit(status, `${status.padEnd(4)} group=${group.padEnd(10)} model=${model}${keyText}  ${(ms / 1000).toFixed(2)}s${usageText(usage)}${extra}`, {
    pool_key_id: slot?.poolId ?? null,
    key_error: slot?.error ?? null,
    key_invalid: Boolean(slot?.invalid),
    provider: group,
    model,
    seconds: Math.round(ms) / 1000,
    tokens_in: usage?.prompt_tokens,
    tokens_out: usage?.completion_tokens,
    ...whoFields(who),
  });
}

// API caller: the master key (counted as the owner's account, key_id 0) or a user's personal key. null = refused.
// { blocked: true } = this IP sent too many wrong keys lately; every key from it is refused until that passes.
async function authenticate(request, env, ctx) {
  const given = (request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "").trim();
  if (!given) return null;
  const db = env.LOGS_DB;
  const resolve = async () => {
    if (env.MASTER_KEY && sameSecret(given, env.MASTER_KEY)) return { ...(await ownerAccount(env)), key_id: 0, owner: true };
    return db ? lookupKey(db, given, ctx) : null;
  };
  const [blocked, who] = await Promise.all([db ? keyGuessBlocked(db, request) : false, resolve()]);
  if (blocked) return { blocked: true }; // even a right key: otherwise guessing could go on
  if (!who && db) recordKeyFailure(db, request, ctx, given);
  return who;
}

const tooManyWrongKeys = () => json(429, { error: {
  message: `Too many wrong API keys from your network. Wait ${KEY_BLOCK_SECONDS / 60} minutes, then try again with the right key.`,
  type: "authentication_error", code: "too_many_wrong_keys" } }, { "Retry-After": String(KEY_BLOCK_SECONDS), "x-should-retry": "false", ...NO_STORE });

// The owner's account id for master-key requests (cached 5 min). No owner account yet -> user 0, as before.
let OWNER_CACHE = { email: null, id: 0, until: 0 };
async function ownerAccount(env) {
  const email = ownerEmail(env);
  if (!email || !env.LOGS_DB) return { user_id: 0, email: "owner" };
  const now = Date.now();
  if (OWNER_CACHE.email !== email || OWNER_CACHE.until < now) {
    const row = await env.LOGS_DB.prepare("SELECT id FROM users WHERE email = ? AND is_admin = 1").bind(email).first().catch(() => null);
    OWNER_CACHE = { email, id: row?.id || 0, until: now + (row ? 5 * 60e3 : 30e3) };
  }
  return { user_id: OWNER_CACHE.id, email: OWNER_CACHE.id ? email : "owner" };
}

// ---- Credit / limit tracking -------------------------------------------------------------
// Tracked per key ("slot"): "gemini" = the owner's own key (Worker secret), "gemini#12" = pooled key 12.
// A key that answers "no credits" (402), "limit reached" (429) or "invalid key" (401/403) is left out
// until it should work again; a provider is skipped only when all of its keys are out. Kept in memory and in KV (LLM_STATE) so every Cloudflare
// instance knows; KV can take up to a minute to reach other locations.
const SKIP_SECONDS = { no_credits: 30 * 60, daily_limit: 60 * 60, rate_limit: 60, invalid_key: 6 * 3600 };
const REASON_TEXT = { no_credits: "no credits left", daily_limit: "daily limit reached", rate_limit: "rate limit reached", invalid_key: "key rejected", down: "not responding" };
// slot -> { reason, until, at }, or { cleared: true, until, at } when the block was lifted at `at`: kept so an
// older block still held by KV or another instance isn't taken over again (see loadSharedState).
const EXHAUSTED = new Map();
const MAX_KEYS_PER_PROVIDER = 3; // keys of one provider tried per request before moving on
const ROTATE = new Map(); // provider -> counter, to spread requests over its keys

// All keys for a provider: the owner's own (Worker secret) first in the list, then the pool. Rotated per request.
function slotsFor(name, env, pool) {
  const p = PROVIDERS[name] || { key: EMBED.key };
  const slots = [];
  if (p.binding) return env[p.binding] ? [{ id: name, secret: null, poolId: null }] : []; // Workers AI: the binding, no keys
  if (env[p.key]) slots.push({ id: name, secret: env[p.key], poolId: null });
  for (const k of pool.get(name) || []) slots.push({ id: `${name}#${k.id}`, secret: k.secret, poolId: k.id });
  return slots;
}

function rotated(name, slots) {
  if (slots.length < 2) return slots;
  const n = ROTATE.get(name) || 0;
  ROTATE.set(name, n + 1);
  const start = n % slots.length;
  return [...slots.slice(start), ...slots.slice(0, start)];
}

// Summary for a provider: keys that can take a request of `needed` tokens, or why none can (soonest-back first).
// down: the provider itself isn't responding (see noteOutage), whatever its keys' state.
function providerState(name, env, pool, needed = 0) {
  const slots = slotsFor(name, env, pool);
  const down = downUntil(name);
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
async function loadSharedState(env) {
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
async function saveSharedState(env) {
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

async function clearSharedBlocks(env, ids) {
  await loadSharedState(env); // so the other keys' blocks are kept when this is written back
  clearBlocks(ids);
  await saveSharedState(env);
}

async function resetProvider(env, name) {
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
const isOutage = (status) => (status >= 502 && status <= 504) || (status >= 520 && status <= 529);

function downUntil(name) {
  const e = EXHAUSTED.get(downId(name));
  return e && !e.cleared && e.until > Date.now() ? e.until : null;
}

// Returns true when this starts a pause (shared state has to be saved).
function noteOutage(name, weight = 1) {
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
function noteResponding(name) {
  OUTAGES.delete(name);
  if (!downUntil(name)) return false;
  clearBlocks([downId(name)]);
  emit("BACK", `BACK  ${name} is responding again`, { provider: name });
  return true;
}

// ---- Reading provider errors -----------------------------------------------------------------
// The provider's own words only (message, code, type, status). The rest of an error can repeat the user's prompt
// or the model's output (OpenRouter's flagged_input, Groq's failed_generation), which must not decide anything.
function errorWords(text) {
  try {
    let e = JSON.parse(text);
    if (Array.isArray(e)) e = e[0];
    e = e?.error ?? e;
    if (typeof e === "string") return e;
    return [e?.message, e?.code, e?.type, e?.status].filter((v) => ["string", "number"].includes(typeof v)).join(" ");
  } catch {
    return text.slice(0, 500);
  }
}

const KEY_REJECTED = /api key not valid|api_key_invalid|pass a valid api key|invalid api key|invalid_api_key|incorrect api key|invalid authentication|api key (?:was|has been|is) (?:reported|leaked|disabled|revoked|expired)|api key expired/;
const ACCOUNT_REFUSED = /permission_denied|suspended|denied access|(?:account|organization|project)[^.]{0,40}(?:disabled|deactivated|restricted)/;
const isModeration = (status, text) => status === 403 && /moderation|flagged/.test(text);

// Why this key can't be used for now, or null when the key isn't the problem.
function classify(status, text) {
  const t = errorWords(text).toLowerCase();
  if (status === 401) return "invalid_key";
  if (isModeration(status, t)) return null; // this prompt was refused, not the key
  if ((status === 400 || status === 403) && KEY_REJECTED.test(t)) return "invalid_key";
  if (status === 403 && ACCOUNT_REFUSED.test(t)) return "invalid_key";
  if (status === 413 || /request too large|too large for model|context.length|maximum context/.test(t)) return null;
  const limited = status === 429 || /rate.?limit|quota|resource_exhausted/.test(t);
  if (status === 402 || (!limited && /credit|insufficient_quota|subscribe/.test(t))) return "no_credits";
  // On a limit error the details matter too: Gemini names the daily quota only there.
  if (limited) return /per[ _-]?day|daily|\brpd\b|\btpd\b/.test(status === 429 ? text.toLowerCase() : t) ? "daily_limit" : "rate_limit";
  return null; // other errors (bad request, too large, outage) are not credit problems
}

// Reset time the provider gave: Retry-After header, or "retry in 34.5s" / "try again in 7m12.5s" / retryDelay.
function retryAfterSeconds(headers, text) {
  const h = Number(headers.get("retry-after"));
  if (h > 0) return h;
  const m = text.match(/(?:retry|try again) in ((?:\d+h)?(?:\d+m(?!s))?(?:[\d.]+s)?)/i);
  if (m && m[1]) {
    let secs = 0;
    for (const [, v, u] of m[1].matchAll(/([\d.]+)([hms])/g)) secs += Number(v) * { h: 3600, m: 60, s: 1 }[u];
    if (secs > 0) return secs;
  }
  const d = text.match(/"retryDelay":\s*"([\d.]+)s"/);
  return d ? Number(d[1]) : null;
}

const human = (secs) => (secs < 90 ? `${Math.max(0, Math.round(secs))}s` : secs < 5400 ? `${Math.round(secs / 60)} min` : `${(secs / 3600).toFixed(1)} h`);

function markExhausted(name, reason, waitSecs) {
  const until = Date.now() + (waitSecs || SKIP_SECONDS[reason]) * 1000;
  const prev = EXHAUSTED.get(name);
  if (!prev || prev.cleared || prev.until < until) EXHAUSTED.set(name, { reason, until, at: Date.now() });
  emit("OUT", `OUT   ${name}: ${REASON_TEXT[reason]}, skipping it for ${human((until - Date.now()) / 1000)}`, { provider: name });
}

function isAvailable(name) {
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
const QUOTA = new Map(); // slot (key) -> { requests, requestsResetAt, tokens, tokensResetAt }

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
function recordQuota(name, headers) {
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
function creditLimitResponse(chain, env, pool, needed, needs) {
  const now = Date.now();
  const states = chain.map((p) => [p, providerState(p, env, pool, needed)]);
  const parts = states.map(([p, st]) => `${p}: ${st.why || "unavailable"}${Number.isFinite(st.until) ? ` (try again in ${human((st.until - now) / 1000)})` : ""}`);
  const soonest = Math.min(...states.map(([, st]) => (Number.isFinite(st.until) ? st.until : now + 3600_000)));
  const wait = Math.max(1, Math.round((soonest - now) / 1000));
  const message = `Credit limit reached on all providers${needs.attachments.length ? ` that can read ${kindsText(needs.attachments)}` : ""}. ${parts.join("; ")}. Try again in ${human(wait)}, or add a provider key at /providers.`;
  emit("LIMIT", `LIMIT all providers out of credits: ${parts.join("; ")}`);
  return json(429, { error: { message, type: "credit_limit_exceeded", code: "credit_limit" } }, { "Retry-After": String(wait), "x-should-retry": "false" });
}

const usageText = (u) => (u ? `  tokens=${u.prompt_tokens}+${u.completion_tokens}=${u.total_tokens}` : "");

// Text in one streamed event, for estimating tokens when the provider's own count never arrives.
const STREAMED_TEXT = /"(?:content|reasoning|reasoning_content|arguments)"\s*:\s*"((?:[^"\\]|\\.)*)"/g;

// Passes a streamed answer through (first = the chunk already read from it) and calls onDone exactly once, however
// the stream ends: onDone(usage, end, estimatedOutputTokens), where usage is the provider's count (if it sent one)
// and end is "done", "cancelled" (the client left), "timed out" or "connection lost".
// stripUsage: the client didn't ask for usage (we did, for counting), so the usage-only chunk
// (choices: []) is dropped and the client gets the same stream as it would without our request.
function loggedStream(reader, first, { idleMs, stripUsage, signal, onDone }) {
  const decoder = new TextDecoder(), encoder = new TextEncoder();
  let buf = "", usage, chars = 0, finished = false, pending = first;
  const finish = (end) => {
    if (finished) return;
    finished = true;
    signal?.removeEventListener("abort", clientLeft);
    onDone(usage, end, Math.ceil(chars / 4));
  };
  const clientLeft = () => {
    finish("cancelled");
    reader.cancel().catch(() => {}); // stop the provider too
  };
  // One SSE event ("data: {...}"): counts it; true to pass it on.
  const keep = (event) => {
    for (const m of event.matchAll(STREAMED_TEXT)) chars += m[1].length;
    const line = event.split("\n").find((l) => l.startsWith("data:"));
    if (!line || !line.includes('"usage"')) return true;
    try {
      const obj = JSON.parse(line.slice(5));
      if (obj.usage) usage = obj.usage;
      return !(Array.isArray(obj.choices) && obj.choices.length === 0);
    } catch {
      return true;
    }
  };
  if (signal?.aborted) clientLeft();
  else signal?.addEventListener("abort", clientLeft);

  return new ReadableStream({
    async pull(controller) {
      try {
        while (true) {
          const { value, done } = pending ?? await within(reader.read(), idleMs);
          pending = null;
          if (done) {
            if (buf && keep(buf) && stripUsage) controller.enqueue(encoder.encode(buf));
            finish("done");
            return controller.close();
          }
          buf = (buf + decoder.decode(value, { stream: true })).replace(/\r\n/g, "\n");
          const events = buf.split("\n\n");
          buf = events.pop();
          const out = events.filter(keep).map((e) => e + "\n\n").join("");
          if (!stripUsage) return controller.enqueue(value);
          if (out) return controller.enqueue(encoder.encode(out));
        }
      } catch (e) {
        if (finished) return; // the client is gone
        const end = e.name === "AbortError" ? "timed out" : "connection lost";
        finish(end);
        reader.cancel().catch(() => {});
        // Part of the answer is already sent, so another provider can't take over: say so instead of just stopping.
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ error: { message: `The answer was cut off: ${end}. Try again.`, type: "proxy_error", code: "stream_interrupted" } })}\n\n`));
        controller.close();
      }
    },
    cancel: clientLeft,
  });
}

// ---- Workers AI ------------------------------------------------------------------------------
// Calls the AI binding and returns a Response like the HTTP providers', so the same fallback code handles it.
// Errors become HTTP statuses: the daily free allowance (4006) -> 429 "daily", busy -> 503, bad input (5xxx) -> 400.
async function runWorkersAI(ai, payload, signal) {
  const { model, ...input } = payload;
  const aborted = new Promise((_, reject) =>
    signal.addEventListener("abort", () => reject(Object.assign(new Error("timed out"), { name: "AbortError" }))));
  let out;
  try {
    out = await Promise.race([ai.run(model, input), aborted]);
  } catch (e) {
    if (e.name === "AbortError") throw e; // handled as a timeout by the caller
    const msg = String(e.message || e);
    const status = /4006|allocation|neurons/i.test(msg) ? 429 : /capacity|overloaded|3040/i.test(msg) ? 503 : /^5\d{3}:/.test(msg) ? 400 : 502;
    const text = status === 429 ? `${msg} (daily free allowance used up)` : msg;
    return new Response(JSON.stringify({ error: { message: text } }), { status, headers: { "Content-Type": "application/json" } });
  }
  if (out instanceof ReadableStream) return new Response(openAIStream(out, input), { status: 200, headers: { "Content-Type": "text/event-stream" } });
  if (out?.usage) delete out.usage.neurons;
  return new Response(JSON.stringify(out), { status: 200, headers: { "Content-Type": "application/json" } });
}

// Workers AI streams OpenAI-style chunks, but each carries its own running usage and the last line is
// {"response":"","usage":{...totals}}. Rewritten to plain OpenAI chunks plus one usage chunk at the end.
function openAIStream(body, input) {
  const decoder = new TextDecoder(), encoder = new TextEncoder();
  let buf = "", last = null, usage = null;
  const send = (controller, obj) => controller.enqueue(encoder.encode(`data: ${JSON.stringify(obj)}\n\n`));
  return body.pipeThrough(new TransformStream({
    transform(chunk, controller) {
      buf += decoder.decode(chunk, { stream: true });
      const lines = buf.split("\n");
      buf = lines.pop();
      for (const line of lines) {
        if (!line.startsWith("data:")) continue;
        const data = line.slice(5).trim();
        if (!data || data === "[DONE]") continue;
        let obj;
        try { obj = JSON.parse(data); } catch { continue; }
        if (!Array.isArray(obj.choices)) { if (obj.usage) usage = obj.usage; continue; } // the closing totals line
        delete obj.usage; delete obj.p;
        if (!obj.choices.length) continue;
        last = obj;
        send(controller, obj);
      }
    },
    flush(controller) {
      if (usage && last) {
        const { prompt_tokens = 0, completion_tokens = 0 } = usage;
        send(controller, { id: last.id, object: "chat.completion.chunk", created: last.created, model: last.model, choices: [],
          usage: { prompt_tokens, completion_tokens, total_tokens: prompt_tokens + completion_tokens } });
      }
      controller.enqueue(encoder.encode("data: [DONE]\n\n"));
    },
  }));
}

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

async function chatCompletions(request, env, ctx, who) {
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
    else if (needed > (CONTEXT_TOKENS[p] ?? Infinity)) {
      tooLarge.push(p);
      why = `request ~${needed} tokens > its ${CONTEXT_TOKENS[p]} limit`;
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

async function embeddings(request, env, who, ctx) {
  const { body, error } = await readJson(request);
  if (error) return error;
  if (body.input == null || body.input === "" || (Array.isArray(body.input) && !body.input.length)) return openaiError(400, "'input' is required.", "invalid_request_error");
  if (Array.isArray(body.input) && body.input.length > MAX_EMBED_INPUTS) return openaiError(400, `Too many inputs (max ${MAX_EMBED_INPUTS} per request).`, "invalid_request_error");
  if (body.model !== "embed") return openaiError(404, `Unknown embedding model '${body.model}'. Use: embed`, "invalid_request_error");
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

// Status for non-admins: which providers are up (and when one is back), not key counts or quota left.
function publicStatus(data) {
  for (const [name, p] of Object.entries(data.providers)) {
    data.providers[name] = { model: p.model, available: p.available, ...(p.built_in && { built_in: true }),
      ...(!p.available && { reason: String(p.reason || "").replace(/ on all \d+ keys$/, ""), ...(p.back_in && { back_in: p.back_in }) }) };
  }
  return data;
}

// Provider availability, reset times and reported quota (as known to this instance + shared KV).
async function status(env) {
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
  return json(200, { proxy: "Cloudflare Worker", providers, default_order: DEFAULT_ORDER, auto_tiers: TIERS, embeddings: { model: EMBED.model, dimensions: EMBED.dimensions } });
}

// ---- Master key check for admin pages (browser Basic login: any username, password = MASTER_KEY) --
function sameSecret(given, expected) {
  if (!expected || given.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < given.length; i++) diff |= given.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}

// The key a request presents for the admin pages: Bearer, or the password of a browser Basic login.
function presentedKey(request) {
  const header = request.headers.get("Authorization") || "";
  if (/^Bearer\s+/i.test(header)) return header.replace(/^Bearer\s+/i, "");
  if (!/^Basic\s+/i.test(header)) return header;
  try {
    const decoded = atob(header.replace(/^Basic\s+/i, ""));
    return decoded.slice(decoded.indexOf(":") + 1);
  } catch {
    return header;
  }
}

// ---- Who is looking ---------------------------------------------------------------------------
// admin = the master key (browser Basic login or Bearer) or a logged-in admin account (users.is_admin).
// owner = the master key or the owner's account: only they can make or remove admins.
// Everyone else sees public pages only.
// A wrong master key counts toward the IP's wrong-key limit; once over it, the master key isn't checked
// at all (blocked: true) until the window passes. Logging in with an admin account still works.
async function viewer(request, env, ctx) {
  const db = env.LOGS_DB;
  const hasKey = Boolean(request.headers.get("Authorization"));
  const [user, blocked] = await Promise.all([
    db ? sessionUser(request, db) : null,
    hasKey && db ? keyGuessBlocked(db, request) : false,
  ]);
  let master = false;
  if (hasKey && !blocked) {
    const given = presentedKey(request);
    master = sameSecret(given, env.MASTER_KEY);
    if (!master && db && ctx) recordKeyFailure(db, request, ctx, given);
  }
  return { user, admin: master || isAdmin(user), owner: master || isOwner(user, env), blocked };
}

const NO_STORE = { "Cache-Control": "no-store" };

// ---- Security headers ---------------------------------------------------------------------------
// Pages: only scripts carrying this response's nonce run (the pages have no inline event handlers);
// 'strict-dynamic' lets them load Turnstile. No page can be framed by another site (clickjacking).
const pageCsp = (nonce) => [
  "default-src 'self'",
  `script-src 'nonce-${nonce}' 'strict-dynamic' https:`, // https: only for old browsers without strict-dynamic
  "style-src 'self' 'unsafe-inline'", // inline style attributes (badges, bars)
  "img-src 'self' data:",
  "connect-src 'self'",
  "frame-src https://challenges.cloudflare.com", // Turnstile widget
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "object-src 'none'",
].join("; ");
// Everything else (JSON, scripts, streams): nothing to run or frame.
const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Strict-Transport-Security": "max-age=31536000",
  "X-Frame-Options": "DENY",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=()",
};
const API_CSP = "default-src 'none'; frame-ancestors 'none'";

function withSecurityHeaders(res) {
  const out = new Response(res.body, res);
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) if (!out.headers.has(k)) out.headers.set(k, v);
  if (!out.headers.has("Content-Security-Policy")) out.headers.set("Content-Security-Policy", API_CSP);
  return out;
}

const page = (body, status = 200, headers = {}) => {
  const nonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
  return new Response(String(body).replace(/<script\b/g, `<script nonce="${nonce}"`), {
    status, headers: { "Content-Type": "text/html; charset=utf-8", ...NO_STORE, "Content-Security-Policy": pageCsp(nonce), ...headers },
  });
};
const redirect = (to) => new Response(null, { status: 302, headers: { Location: to, ...NO_STORE } });
const script = (body) => new Response(body, { headers: { "Content-Type": "text/javascript; charset=utf-8", ...NO_STORE } });

function nextPath(url) {
  const n = url.searchParams.get("next") || "";
  return /^\/(?!\/)[\w\-\/]*$/.test(n) ? n : "/dashboard"; // same-site paths only (no open redirect)
}

function simplePage(title, html) {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title>
<style>body{margin:0;font:15px/1.5 system-ui,sans-serif;background:#f7f7f5;color:#1d1d1b}@media(prefers-color-scheme:dark){body{background:#141413;color:#ecece8}a{color:#8fb2ee}}
.topnav{padding:10px 24px;border-bottom:1px solid rgba(127,127,127,.25)}main{max-width:560px;margin:64px auto;padding:0 24px}h1{font-size:20px}</style></head>
<body><nav id="nav" class="topnav" data-current="admin"></nav><main><h1>${title}</h1>${html}</main><script src="/logs/nav.js"></script><script>renderNav()</script></body></html>`;
}

// The account page, with the public Turnstile site key filled in (empty = no check on sign-up).
const appPage = (env) => {
  const siteKey = env.TURNSTILE_SECRET && /^[\w-]{1,100}$/.test(env.TURNSTILE_SITE_KEY || "") ? env.TURNSTILE_SITE_KEY : "";
  return page(APP_HTML.replace("__TURNSTILE_SITE_KEY__", siteKey));
};

// Pages. Returns null for paths that aren't pages (API calls like GET /v1/models never reach viewer()).
const PAGE_PATHS = new Set(["", "/", "/app", "/login", "/signup", "/dashboard", "/keys", "/providers", "/admin"]);
async function handlePage(request, env, url, path, ctx) {
  if (path === "/logs") return page(LOGS_HTML); // public
  if (!PAGE_PATHS.has(path)) return null;
  const v = await viewer(request, env, ctx);
  if (path === "" || path === "/") return redirect(v.user ? "/dashboard" : "/login");
  if (path === "/app") return redirect("/dashboard"); // old address
  if (path === "/login" || path === "/signup") return v.user ? redirect(nextPath(url)) : appPage(env);
  if (path === "/dashboard" || path === "/keys" || path === "/providers") return v.user ? appPage(env) : redirect(`/login?next=${path}`);
  if (path === "/admin") {
    if (v.admin) return page(DASHBOARD_HTML);
    if (v.blocked) return page(simplePage("Too many wrong keys", `<p>Too many wrong master keys were tried from your network. Wait ${KEY_BLOCK_SECONDS / 60} minutes and try again, or <a href="/login?next=/admin">log in</a> with an admin account.</p>`), 429, { "Retry-After": String(KEY_BLOCK_SECONDS) });
    if (v.user) return page(simplePage("Admins only", `<p>You're logged in as ${v.user.email.replace(/[<>&"]/g, "")}, which isn't an admin account.</p><p><a href="/dashboard">Back to your dashboard</a></p>`), 403);
    // Not logged in: the browser asks for the master key (any username); cancelling shows this page.
    return page(simplePage("Admin sign-in", `<p>Enter any username and the proxy's master key as the password, or <a href="/login?next=/admin">log in</a> with an admin account.</p><p><a href="/admin">Try again</a></p>`), 401,
      { "WWW-Authenticate": 'Basic realm="llm-proxy admin", charset="UTF-8"' });
  }
  return null;
}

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

async function handleLogsApi(request, env, url, path, ctx) {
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

export default {
  async fetch(request, env, ctx) {
    return withSecurityHeaders(await handleRequest(request, env, ctx));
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
