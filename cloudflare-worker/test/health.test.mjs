// The daily model check.
import { test } from "node:test";
import assert from "node:assert/strict";
import { newInstance, newEnv, fakeProviders, answer, reply, hang, signUp, MODELS, MASTER } from "./helpers.mjs";

const vector = (n = 3) => reply(200, { data: [{ embedding: Array(n).fill(0.1) }] });
const gemini = ({ url }) => (url.endsWith("/embeddings") ? vector() : answer());
const health = async (w) => (await (await w.get("/logs/api/status", { key: MASTER })).json()).health;
const setup = async (handlers = {}, extra = {}) => {
  const calls = fakeProviders({ gemini, ...handlers });
  return { calls, w: await newInstance(newEnv({ AI: { run: async () => ({ choices: [{ message: { content: "OK" } }] }) }, ...extra })) };
};

test("the cron asks every model once and saves the result", async () => {
  const { calls, w } = await setup();
  assert.equal(await health(w), null);
  await w.cron();
  const h = await health(w);
  assert.deepEqual(Object.entries(h.results).map(([n, r]) => [n, r.state, r.model]), Object.entries(MODELS).map(([n, m]) => [n, "ok", m.model]));
  assert.equal(calls.length, 5); // Workers AI goes through its binding
  assert.ok(calls.every((c) => c.body.model && (c.body.max_tokens ?? 0) <= 50));
  assert.match(w.env.LOGS_DB.rows("SELECT message FROM logs")[0].message, /working=\[gemini, groq.*\] broken=\[none\] unchecked=\[none\]/);
});

test("broken, and couldn't be checked", async () => {
  const { w } = await setup({
    groq: () => reply(404, { error: { message: "The model `x` has been decommissioned" } }),
    openrouter: () => reply(402, { error: { message: "no credits" } }),
    ollama: hang,
    gemini: ({ url }) => (url.endsWith("/embeddings") ? vector(7) : reply(200, { nothing: 1 })),
  }, { AI: undefined });
  await w.cron();
  const { results: r } = await health(w);
  assert.deepEqual(Object.fromEntries(Object.entries(r).map(([n, x]) => [n, `${x.state}: ${x.reason}`])), {
    gemini: "broken: answer without choices", groq: "broken: HTTP 404", openrouter: "unknown: no credits left",
    ollama: "unknown: timed out", workersai: "unknown: no API key", embed: "broken: vectors have 7 numbers instead of 3",
  });
  assert.match(r.groq.detail, /decommissioned/);
});

test("broken_since stays until the model works again; a changed model starts over", async () => {
  let response = () => reply(404, "gone");
  const { w } = await setup({ groq: () => response() });
  await w.cron();
  const since = (await health(w)).results.groq.broken_since;
  assert.ok(since);
  await new Promise((r) => setTimeout(r, 5));
  response = () => reply(429, "limit"); await w.cron();
  assert.equal((await health(w)).results.groq.broken_since, since, "a day without an answer proves nothing");
  response = () => reply(404, "gone"); await w.cron();
  assert.equal((await health(w)).results.groq.broken_since, since);
  const changed = await newInstance({ ...w.env, MODELS: { ...MODELS, groq: { model: "newer" } } });
  await changed.cron();
  assert.ok((await health(changed)).results.groq.broken_since > since);
  response = () => answer(); await changed.cron();
  const ok = (await health(changed)).results.groq;
  assert.equal(ok.broken_since, null); assert.ok(ok.last_ok);
});

test("a shared key is tried when the owner's key is out", async () => {
  const { w } = await setup({ groq: ({ key, url }) => (url.endsWith("/models") ? reply(200, {}) : key === "groq-owner" ? reply(402, "credits") : answer()) });
  await w.post("/api/provider-keys", { provider: "groq", key: "gsk_shared_key" }, await signUp(w));
  await w.cron();
  assert.equal((await health(w)).results.groq.state, "ok");
});

test("the check doesn't change routing or anyone's usage", async () => {
  let checking = true;
  const { w } = await setup({ groq: () => (checking ? reply(402, "credits") : answer()) });
  await w.cron();
  checking = false;
  assert.equal(w.env.LOGS_DB.rows("SELECT COUNT(*) AS n FROM usage_daily")[0].n, 0);
  assert.equal((await w.chat({ model: "groq-chat" })).headers.get("x-llm-provider"), "groq");
});

test("'Check models now' is for admins; others never see the result or the provider's words", async () => {
  const { calls, w } = await setup({ groq: () => reply(404, "secret provider words") });
  const user = await signUp(w);
  assert.equal((await w.post("/logs/api/health", {}, user)).status, 403);
  assert.equal((await w.post("/logs/api/health")).status, 401);
  assert.equal((await w.post("/logs/api/health", {}, { key: MASTER, headers: { Origin: "https://evil.test" } })).status, 403);
  assert.equal(calls.length, 0);
  const res = await w.post("/logs/api/health", {}, { key: MASTER });
  assert.equal((await res.json()).results.groq.state, "broken");
  await w.settle();
  assert.equal("health" in await (await w.get("/logs/api/status", user)).json(), false);
  assert.doesNotMatch(await (await w.get("/logs/api/rows")).text(), /secret provider words/);
});
