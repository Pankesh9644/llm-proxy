// What already worked and must keep working: routing, limits, accounts, access.
import { test } from "node:test";
import assert from "node:assert/strict";
import { newInstance, newEnv, fakeProviders, answer, reply, signUp, createKey, MASTER, ORIGIN } from "./helpers.mjs";

const served = (res) => res.headers.get("x-llm-provider");

test("the chosen provider goes first; auto-chat goes by size", async () => {
  fakeProviders();
  const w = await newInstance();
  for (const [model, p] of [["gemini", "gemini"], ["groq-chat", "groq"], ["openrouter-chat", "openrouter"], ["ollama", "ollama"], ["auto-chat", "groq"]]) {
    assert.equal(served(await w.chat({ model })), p);
  }
  assert.equal(served(await w.chat({ model: "auto-chat", messages: [{ role: "user", content: "a".repeat(8000) }] })), "gemini");
  assert.equal((await w.chat({ model: "nope" })).status, 404);
});

test("everything out of credits -> 429 with Retry-After", async () => {
  const out = () => reply(402, { error: { message: "no credits" } });
  fakeProviders({ gemini: out, groq: out, openrouter: out, ollama: out });
  const res = await (await newInstance()).chat();
  assert.equal(res.status, 429);
  assert.ok(Number(res.headers.get("Retry-After")) > 0);
  assert.equal((await res.json()).error.code, "credit_limit");
});

test("Gemini gets only fields it accepts, plus thought signatures", async () => {
  const calls = fakeProviders();
  await (await newInstance()).chat({ seed: 1, thinking: { type: "enabled", budget_tokens: 1000 }, messages: [
    { role: "user", content: "hi" }, { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "f", arguments: "{}" } }] }, { role: "tool", tool_call_id: "c1", content: "1" }] });
  const { body } = calls[0];
  assert.equal(body.seed, undefined); assert.equal(body.thinking, undefined); assert.equal(body.reasoning_effort, "low");
  assert.ok(body.messages[1].tool_calls[0].extra_content.google.thought_signature);
});

test("bad requests are refused before any provider is called", async () => {
  const calls = fakeProviders();
  const w = await newInstance();
  for (const bad of [{ messages: [] }, { n: 2 }, { max_tokens: 0 }]) assert.equal((await w.chat(bad)).status, 400);
  assert.equal((await w.chat({}, { key: "wrong" })).status, 401);
  assert.equal(calls.length, 0);
});

test("requests per minute: account and key limits; the master key has none", async () => {
  fakeProviders();
  const w = await newInstance(newEnv({ DEFAULT_RPM: "3" }));
  const user = await signUp(w);
  const strict = await createKey(w, user, { rpm_limit: 1 }), normal = await createKey(w, user);
  assert.equal((await w.chat({}, { key: strict })).status, 200);
  assert.equal((await w.chat({}, { key: strict })).status, 429);
  assert.equal((await w.chat({}, { key: normal })).status, 200);
  assert.equal((await w.chat({}, { key: normal })).status, 200);
  assert.equal((await w.chat({}, { key: normal })).status, 429);
  for (let i = 0; i < 5; i++) assert.equal((await w.chat()).status, 200);
});

test("shared daily cap stops all non-admin users, not the master key", async () => {
  fakeProviders({ gemini: () => answer("x", { prompt_tokens: 60, completion_tokens: 60, total_tokens: 120 }) });
  const w = await newInstance(newEnv({ SHARED_DAILY_TOKENS: "100" }));
  const a = await createKey(w, await signUp(w, "a@example.com")), b = await createKey(w, await signUp(w, "b@example.com", "2.2.2.2"));
  assert.equal((await w.chat({}, { key: a })).status, 200);
  await w.settle();
  const res = await w.chat({}, { key: b });
  assert.equal((await res.json()).error.code, "shared_daily_token_limit_reached");
  assert.equal((await w.chat()).status, 200);
});

test("sign-up, log-in, log-out and a revoked key", async () => {
  fakeProviders();
  const w = await newInstance();
  const user = await signUp(w);
  const key = await createKey(w, user);
  assert.equal((await w.chat({}, { key })).status, 200);
  const { keys } = await (await w.get("/api/me", user)).json();
  assert.equal(JSON.stringify(keys).includes(key), false, "the full key is never shown again");
  await w.post(`/api/keys/${keys[0].id}/revoke`, {}, user);
  assert.equal((await w.chat({}, { key })).status, 401);
  assert.equal((await w.post("/auth/login", { email: "user@example.com", password: "wrong-password" })).status, 401);
  assert.equal((await w.post("/auth/login", { email: "user@example.com", password: "password123" })).status, 200);
  await w.post("/auth/logout", {}, user);
  assert.equal((await w.get("/api/me", user)).status, 401);
});

test("at most 3 sign-ups a day per IP", async () => {
  const w = await newInstance();
  for (const n of [1, 2, 3]) await signUp(w, `u${n}@example.com`);
  await assert.rejects(signUp(w, "u4@example.com"), /429/);
  await signUp(w, "u4@example.com", "9.9.9.9");
});

test("20 different wrong keys block the IP; one stale key doesn't", async () => {
  fakeProviders();
  const w = await newInstance();
  for (let i = 0; i < 25; i++) { await w.chat({}, { key: "stale" }); await w.settle(); }
  assert.equal((await w.chat()).status, 200);
  for (let i = 0; i < 20; i++) { await w.chat({}, { key: `guess-${i}` }); await w.settle(); }
  assert.equal((await w.chat()).status, 429);
});

test("admin APIs need an admin; cross-site posts are refused; a user's key is not another user's", async () => {
  const w = await newInstance();
  const a = await signUp(w, "a@example.com"), b = await signUp(w, "b@example.com", "2.2.2.2");
  await createKey(w, a);
  const { keys } = await (await w.get("/api/me", a)).json();
  assert.equal((await w.post(`/api/keys/${keys[0].id}/revoke`, {}, b)).status, 404);
  for (const p of ["/logs/api/users", "/logs/api/summary", "/logs/api/pool"]) {
    assert.equal((await w.get(p)).status, 401); assert.equal((await w.get(p, a)).status, 403); assert.equal((await w.get(p, { key: MASTER })).status, 200);
  }
  assert.equal((await w.post("/api/keys", {}, { ...a, headers: { Origin: "https://evil.test" } })).status, 403);
  assert.notEqual(ORIGIN, "https://evil.test");
});

test("public logs hide emails and provider error text", async () => {
  fakeProviders({ gemini: () => reply(400, { error: { message: "secret detail about the prompt" } }) });
  const w = await newInstance();
  await w.chat({}, { key: await createKey(w, await signUp(w)) });
  await w.settle();
  const text = await (await w.get("/logs/api/rows")).text();
  assert.match(text, /rejected the request/);
  assert.doesNotMatch(text, /secret detail|user@example/);
  assert.match(await (await w.get("/logs/api/rows", { key: MASTER })).text(), /secret detail/);
});

test("shared provider keys are stored encrypted", async () => {
  fakeProviders();
  const w = await newInstance();
  await w.post("/api/provider-keys", { provider: "groq", key: "gsk_very_secret" }, await signUp(w));
  assert.doesNotMatch(JSON.stringify(w.env.LOGS_DB.rows("SELECT * FROM provider_keys")), /gsk_very_secret/);
});
