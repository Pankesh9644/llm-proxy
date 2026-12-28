import { test } from "node:test";
import assert from "node:assert/strict";
import { unstable_readConfig } from "wrangler";
import { applyModels } from "../src/config.js";
import { newInstance, newEnv, fakeProviders, answer, reply, signUp, provider, MODELS, MASTER } from "./helpers.mjs";

const NAMES = ["gemini", "groq", "openrouter", "ollama", "workersai"];
const embed = (w) => w.send("/v1/embeddings", { method: "POST", headers: { Authorization: `Bearer ${MASTER}` }, body: JSON.stringify({ model: "embed", input: "a" }) });
const withModels = (changes) => newInstance(newEnv({ MODELS: { ...MODELS, ...changes } }));

test("the real wrangler.toml has no mistakes and a model for everything", () => {
  const { vars } = unstable_readConfig({ config: new URL("../wrangler.toml", import.meta.url).pathname });
  const providers = Object.fromEntries(NAMES.map((n) => [n, {}])), emb = {};
  assert.deepEqual(applyModels(vars, providers, emb), []);
  assert.ok(NAMES.every((n) => providers[n].model && Number.isFinite(providers[n].maxTokens)) && emb.model);
  assert.match(providers.openrouter.model, /:free$/, "shared OpenRouter keys must not be charged");
});

test("the configured model and extra fields are sent", async () => {
  const calls = fakeProviders();
  const w = await withModels({ ollama: { model: "new-model", extra: { reasoning_effort: "low", top_k: 5 } } });
  const res = await w.chat({ model: "ollama" });
  assert.equal(res.headers.get("x-llm-model"), "new-model");
  assert.equal(calls[0].body.model, "new-model"); assert.equal(calls[0].body.top_k, 5); assert.equal(calls[0].body.reasoning_effort, "low");
  await w.chat({ model: "ollama", reasoning_effort: "high" });
  assert.equal(calls[1].body.reasoning_effort, "high", "the client's value wins");
});

test("embeddings use the configured model and size", async () => {
  const calls = fakeProviders({ gemini: () => reply(200, { data: [{ embedding: [1, 2, 3] }] }) });
  assert.equal((await embed(await newInstance())).status, 200);
  assert.equal(calls[0].body.model, "emb-model"); assert.equal(calls[0].body.dimensions, 3);
});

test("an Ollama key is checked with the configured model", async () => {
  const calls = fakeProviders({ ollama: () => answer() });
  const w = await newInstance();
  assert.equal((await w.post("/api/provider-keys", { provider: "ollama", key: "ollama-key-123" }, await signUp(w))).status, 200);
  assert.equal(calls[0].body.model, "ol-model");
});

test("a provider without a model is skipped, and /admin says why", async () => {
  const calls = fakeProviders();
  const w = await withModels({ gemini: { model: " " }, groq: { model: "g", max_tokens: "8k", reads: ["images"] }, typo: {} });
  assert.equal((await w.chat()).headers.get("x-llm-provider"), "groq");
  assert.equal(calls.length, 1);
  assert.equal((await provider(w, "gemini")).available, false);
  const { config_problems } = await (await w.get("/logs/api/status", { key: MASTER })).json();
  assert.equal(config_problems.length, 4);
  assert.match(config_problems.join("\n"), /gemini: no model[\s\S]*groq: reads[\s\S]*groq: max_tokens[\s\S]*typo: unknown/);
  assert.equal("config_problems" in await (await w.get("/logs/api/status")).json(), false);
});

test("no MODELS at all: a clear error instead of a crash", async () => {
  const calls = fakeProviders();
  const w = await newInstance(newEnv({ MODELS: undefined }));
  const res = await w.chat();
  assert.equal(res.status, 429); assert.match((await res.json()).error.message, /no model set/);
  assert.equal((await embed(w)).status, 503);
  assert.equal(calls.length, 0);
});
