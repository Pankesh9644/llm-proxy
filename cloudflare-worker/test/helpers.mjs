// A small stand-in for Cloudflare: D1 on Node's SQLite (with the real migrations), KV in memory, and fake providers.
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";

export const ORIGIN = "https://proxy.test";
export const MASTER = "sk-cf-test-master-key";

function d1() {
  const db = new DatabaseSync(":memory:");
  const dir = new URL("../migrations/", import.meta.url);
  for (const f of readdirSync(dir).sort()) db.exec(readFileSync(new URL(f, dir), "utf8"));
  const statement = (sql, args = []) => {
    const all = () => {
      const s = db.prepare(sql);
      if (s.columns().length) return { results: s.all(...args).map((r) => ({ ...r })), meta: { changes: 0 } };
      return { results: [], meta: { changes: Number(s.run(...args).changes) } };
    };
    return { bind: (...a) => statement(sql, a), all: async () => all(), run: async () => all(), first: async () => all().results[0] ?? null };
  };
  return {
    prepare: (sql) => statement(sql),
    batch: async (stmts) => { const out = []; for (const s of stmts) out.push(await s.all()); return out; },
    rows: (sql, ...args) => db.prepare(sql).all(...args), // for assertions
  };
}

function kv() {
  const data = new Map();
  return { data, get: async (k) => (data.has(k) ? JSON.parse(data.get(k)) : null), put: async (k, v) => void data.set(k, v) };
}

// Fixed here, so changing wrangler.toml doesn't change what these tests check.
export const MODELS = {
  gemini: { model: "gem-model", max_tokens: 1_000_000, reads: ["image", "audio"] },
  groq: { model: "groq-model", max_tokens: 8_000, reads: ["image"] },
  openrouter: { model: "or-model:free", max_tokens: 262_144, reads: ["file"], last_for: ["tools", "json"] },
  ollama: { model: "ol-model", max_tokens: 131_072, extra: { reasoning_effort: "low" } },
  workersai: { model: "@cf/w-model", max_tokens: 256_000, reads: ["image"], extra: { chat_template_kwargs: { enable_thinking: false } } },
  embed: { model: "emb-model", dimensions: 3 },
};

export const newEnv = (extra = {}) => ({
  MODELS, LOGS_DB: d1(), LLM_STATE: kv(), MASTER_KEY: MASTER, KEY_SECRET: Buffer.alloc(32, 7).toString("base64"),
  GEMINI_API_KEY: "gem-owner", GROQ_API_KEY: "groq-owner", OPENROUTER_API_KEY: "or-owner", OLLAMA_API_KEY: "ol-owner",
  DEFAULT_DAILY_TOKENS: "0", DEFAULT_RPM: "20", SHARED_DAILY_TOKENS: "0", SIGNUPS_PER_IP_DAY: "3",
  ATTEMPT_TIMEOUT_MS: "60", BODY_TIMEOUT_MS: "60",
  ...extra,
});

let instances = 0;
// One Worker instance (own memory). Several instances can share an env (same D1 and KV), as on Cloudflare.
export async function newInstance(env = newEnv()) {
  const { default: worker } = await import(`../src/index.js?i=${++instances}`);
  const pending = [];
  const ctx = { waitUntil: (p) => void pending.push(Promise.resolve(p).catch(() => {})) };
  const send = (path, init = {}) => worker.fetch(new Request(ORIGIN + path, init), env, ctx);
  return {
    env, send,
    cron: () => worker.scheduled({ cron: "30 0 * * *" }, env, ctx),
    settle: async () => { while (pending.length) await pending.shift(); },
    chat: (body = {}, { key = MASTER, ...init } = {}) => send("/v1/chat/completions", {
      method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: "gemini", messages: [{ role: "user", content: "hi" }], ...body }), ...init,
    }),
    // Browser call from the site itself; auth = { cookie } or { key }.
    post: (path, body = {}, { cookie, key, headers } = {}) => send(path, {
      method: "POST", body: JSON.stringify(body),
      headers: { Origin: ORIGIN, "Content-Type": "application/json", ...(cookie && { Cookie: cookie }), ...(key && { Authorization: `Bearer ${key}` }), ...headers },
    }),
    get: (path, { cookie, key } = {}) => send(path, { headers: { ...(cookie && { Cookie: cookie }), ...(key && { Authorization: `Bearer ${key}` }) } }),
  };
}

// ---- Fake providers ------------------------------------------------------------------------------
const HOSTS = { "generativelanguage.googleapis.com": "gemini", "api.groq.com": "groq", "openrouter.ai": "openrouter", "ollama.com": "ollama" };
export const reply = (status, body, headers = {}) => new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers });
export const answer = (content = "hello", usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }) =>
  reply(200, { choices: [{ index: 0, message: { role: "assistant", content } }], usage });
export const hang = () => new Promise(() => {});

// Replaces fetch. handlers: { gemini(call), ... }; a provider without one answers normally.
// Returns the calls made: { provider, key, url, body }.
export function fakeProviders(handlers = {}) {
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const call = { url: String(url), provider: HOSTS[new URL(url).hostname], key: init.headers?.Authorization?.slice(7), body: init.body ? JSON.parse(init.body) : null };
    calls.push(call);
    return (handlers[call.provider] || (() => answer(call.provider)))(call);
  };
  return calls;
}

// A streamed answer. end: "close" | "hang" (never ends) | "error" (connection drops).
export function sse(events, end = "close") {
  const queue = [...events];
  const state = { cancelled: false };
  const body = new ReadableStream({
    pull(c) {
      if (queue.length) { const e = queue.shift(); return c.enqueue(new TextEncoder().encode(typeof e === "string" ? e : `data: ${JSON.stringify(e)}\n\n`)); }
      if (end === "close") return c.close();
      if (end === "error") return c.error(new Error("connection lost"));
      return hang();
    },
    cancel() { state.cancelled = true; },
  });
  return Object.assign(new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } }), { state });
}
export const delta = (content) => ({ choices: [{ index: 0, delta: { content } }] });
export const usageChunk = (i, o) => ({ choices: [], usage: { prompt_tokens: i, completion_tokens: o, total_tokens: i + o } });

// ---- Accounts --------------------------------------------------------------------------------------
export async function signUp(w, email = "user@example.com", ip = "1.1.1.1") {
  const res = await w.post("/auth/signup", { email, password: "password123" }, { headers: { "CF-Connecting-IP": ip } });
  if (res.status !== 200) throw new Error(`sign-up ${res.status}: ${await res.text()}`);
  return { cookie: res.headers.get("Set-Cookie").split(";")[0] };
}
export const createKey = async (w, user, limits = {}) => (await (await w.post("/api/keys", { name: "k", ...limits }, user)).json()).key;
export const poolKeyId = (w, provider) => w.env.LOGS_DB.rows("SELECT id FROM provider_keys WHERE provider = ?", provider)[0].id;
export const provider = async (w, name) => (await (await w.get("/status", { key: MASTER })).json()).providers[name];
