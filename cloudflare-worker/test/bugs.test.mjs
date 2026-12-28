// One group per bug fixed on 2026-12-28.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { newInstance, newEnv, fakeProviders, answer, reply, hang, sse, delta, usageChunk, signUp, createKey, poolKeyId, provider, MASTER } from "./helpers.mjs";

const opts = { timeout: 5000 };
const served = (res) => res.headers.get("x-llm-provider");
const usage = (w) => w.env.LOGS_DB.rows("SELECT SUM(tokens_in) AS i, SUM(tokens_out) AS o FROM usage_daily")[0];

describe("1. stopped streams are counted", opts, () => {
  test("client cancels: tokens are estimated, saved, and count toward the daily limit", opts, async () => {
    const upstream = sse([delta("x".repeat(400)), delta("y".repeat(400))], "hang");
    fakeProviders({ gemini: () => upstream });
    const w = await newInstance(newEnv({ DEFAULT_DAILY_TOKENS: "100", BODY_TIMEOUT_MS: "3000" }));
    const key = await createKey(w, await signUp(w));
    const res = await w.chat({ stream: true }, { key });
    const reader = res.body.getReader();
    await reader.read(); await reader.read();
    await reader.cancel();
    await w.settle();
    assert.equal(upstream.state.cancelled, true, "the provider's stream is closed too");
    assert.equal(usage(w).o, 200);
    assert.ok(usage(w).i > 0);
    assert.equal((await w.chat({}, { key })).status, 429);
  });

  test("client disconnects (request signal) without reading", opts, async () => {
    fakeProviders({ gemini: () => sse([delta("x".repeat(40))], "hang") });
    const w = await newInstance(newEnv({ BODY_TIMEOUT_MS: "3000" }));
    const client = new AbortController();
    await w.chat({ stream: true }, { signal: client.signal });
    client.abort();
    await w.settle();
    assert.ok(usage(w).i > 0);
  });

  test("a finished stream uses the provider's own numbers and hides the extra usage chunk", opts, async () => {
    fakeProviders({ gemini: () => sse([delta("hey"), usageChunk(7, 3), "data: [DONE]\n\n"]) });
    const w = await newInstance();
    const text = await (await w.chat({ stream: true })).text();
    await w.settle();
    assert.match(text, /hey/); assert.match(text, /\[DONE\]/); assert.doesNotMatch(text, /usage/);
    assert.deepEqual({ ...usage(w) }, { i: 7, o: 3 });
  });

  test("the usage chunk is passed on when the client asked for it", opts, async () => {
    fakeProviders({ gemini: () => sse([delta("hey"), usageChunk(7, 3), "data: [DONE]\n\n"]) });
    const w = await newInstance();
    assert.match(await (await w.chat({ stream: true, stream_options: { include_usage: true } })).text(), /"usage"/);
    await w.settle();
    assert.deepEqual({ ...usage(w) }, { i: 7, o: 3 });
  });
});

describe("2. a key that works again is used at once", opts, () => {
  const rejected = () => reply(400, [{ error: { code: 400, message: "API key not valid. Please pass a valid API key.", status: "INVALID_ARGUMENT" } }]);

  test("'Check again' clears the block, on other instances too", opts, async () => {
    let broken = false;
    fakeProviders({ gemini: () => (broken ? rejected() : answer()) });
    const env = newEnv({ GEMINI_API_KEY: "" });
    const a = await newInstance(env), b = await newInstance(env);
    const user = await signUp(a);
    assert.equal((await a.post("/api/provider-keys", { provider: "gemini", key: "AIza-pooled-key" }, user)).status, 200);
    broken = true;
    assert.equal(served(await a.chat()), "groq");
    await a.settle();
    await b.chat(); await b.settle(); // b has the block in memory now
    broken = false;
    assert.equal((await a.post(`/api/provider-keys/${poolKeyId(a, "gemini")}/recheck`, {}, user)).status, 200);
    await a.settle();
    assert.equal(served(await a.chat()), "gemini");
    const c = await newInstance(env);
    assert.equal(served(await c.chat()), "gemini");
    assert.equal((await provider(b, "gemini")).keys_available, (await provider(b, "gemini")).keys);
  });

  test("admin 'Reset' clears a provider's block; others can't", opts, async () => {
    let broken = true;
    fakeProviders({ gemini: () => (broken ? rejected() : answer()) });
    const env = newEnv();
    const a = await newInstance(env), b = await newInstance(env);
    assert.equal(served(await a.chat()), "groq");
    await a.settle();
    assert.equal(served(await b.chat()), "groq");
    broken = false;
    const user = await signUp(a);
    assert.equal((await a.post("/logs/api/providers/gemini/reset", {}, user)).status, 403);
    assert.equal((await a.post("/logs/api/providers/nope/reset", {}, { key: MASTER })).status, 404);
    assert.equal(served(await a.chat()), "groq");
    assert.equal((await a.post("/logs/api/providers/gemini/reset", {}, { key: MASTER })).status, 200);
    assert.equal(served(await a.chat()), "gemini");
    assert.equal(served(await b.chat()), "gemini");
  });
});

describe("3. only a rejected key is blocked", opts, () => {
  const afterwards = async (response) => {
    let bad = true;
    fakeProviders({ openrouter: () => (bad ? response() : answer()) });
    const w = await newInstance();
    assert.equal(served(await w.chat({ model: "openrouter-chat" })), "gemini", "falls back");
    await w.settle();
    bad = false;
    return served(await w.chat({ model: "openrouter-chat" }));
  };
  test("403 for a flagged prompt doesn't, even when the prompt talks about keys", opts, async () => {
    assert.equal(await afterwards(() => reply(403, { error: { code: 403, message: "Your input was flagged by moderation", metadata: { flagged_input: "invalid api key" } } })), "openrouter");
  });
  test("403 without a stated key problem doesn't", opts, async () => {
    assert.equal(await afterwards(() => reply(403, { error: { message: "Forbidden" } })), "openrouter");
  });
  test("model output quoted in a 400 doesn't", opts, async () => {
    assert.equal(await afterwards(() => reply(400, { error: { message: "Failed to call a function.", failed_generation: "subscribe to get credit, quota, invalid api key" } })), "openrouter");
  });
  test("401 does", opts, async () => {
    assert.equal(await afterwards(() => reply(401, { error: { message: "User not found." } })), "gemini");
  });
  test("403 saying the key is bad does", opts, async () => {
    assert.equal(await afterwards(() => reply(403, { error: { message: "Your API key was reported as leaked. Please use another API key." } })), "gemini");
  });
  test("402 and 429 still pause the provider", opts, async () => {
    assert.equal(await afterwards(() => reply(402, { error: { message: "Add credits" } })), "gemini");
    assert.equal(await afterwards(() => reply(429, { error: { message: "Rate limit" } })), "gemini");
  });
});

describe("4. nothing hangs, and broken answers fall back", opts, () => {
  const stuckBody = () => new Response(new ReadableStream({ pull: hang }), { status: 200 });
  const cases = {
    "no response": hang,
    "body never arrives": stuckBody,
    "error body never arrives": () => new Response(new ReadableStream({ pull: hang }), { status: 500 }),
    "cut-off JSON": () => reply(200, '{"choices":[{"mess'),
    "200 with an error inside": () => reply(200, { error: { message: "upstream failed" } }),
  };
  for (const [name, gemini] of Object.entries(cases)) {
    test(`chat: ${name}`, opts, async () => {
      fakeProviders({ gemini });
      assert.equal(served(await (await newInstance()).chat()), "groq");
    });
  }
  test("stream: nothing after the headers -> next provider", opts, async () => {
    fakeProviders({ gemini: stuckBody, groq: () => sse([delta("from groq"), "data: [DONE]\n\n"]) });
    const res = await (await newInstance()).chat({ stream: true });
    assert.equal(served(res), "groq");
    assert.match(await res.text(), /from groq/);
  });
  for (const end of ["hang", "error"]) {
    test(`stream: ${end} halfway -> the client gets an error event, tokens are counted`, opts, async () => {
      fakeProviders({ gemini: () => sse([delta("x".repeat(40))], end) });
      const w = await newInstance();
      const text = await (await w.chat({ stream: true })).text();
      await w.settle();
      assert.match(text, /xxxx/); assert.match(text, /"error"/); assert.doesNotMatch(text, /\[DONE\]/);
      assert.equal(usage(w).o, 10);
    });
  }
  const embed = (w) => w.send("/v1/embeddings", { method: "POST", headers: { Authorization: `Bearer ${MASTER}` }, body: JSON.stringify({ model: "embed", input: "a" }) });
  for (const [name, gemini, status] of [["hang", hang, 504], ["network error", () => { throw new Error("dns"); }, 502], ["cut-off JSON", () => reply(200, '{"da'), 502]]) {
    test(`embeddings: ${name} -> ${status} in OpenAI's error format`, opts, async () => {
      fakeProviders({ gemini });
      const res = await embed(await newInstance());
      assert.equal(res.status, status);
      assert.ok((await res.json()).error.message);
    });
  }
  test("embeddings: normal answer", opts, async () => {
    fakeProviders({ gemini: () => reply(200, { data: [{ embedding: [1, 2, 3] }] }) });
    const res = await embed(await newInstance());
    assert.equal(res.status, 200);
    assert.equal((await res.json()).data[0].embedding.length, 3);
  });
});

describe("5. a provider that is down is moved to the end", opts, () => {
  const count = (calls, p) => calls.filter((c) => c.provider === p).length;
  test("after 2 outages in a row, for every instance", opts, async () => {
    const calls = fakeProviders({ gemini: () => reply(503, "overloaded") });
    const env = newEnv();
    const a = await newInstance(env);
    for (let i = 0; i < 4; i++) { assert.equal(served(await a.chat()), "groq"); await a.settle(); }
    assert.equal(count(calls, "gemini"), 2);
    await (await newInstance(env)).chat();
    assert.equal(count(calls, "gemini"), 2);
    assert.match((await provider(a, "gemini")).reason, /not responding/);
  });
  test("it is still tried when the others fail, and a success brings it back", opts, async () => {
    let down = true;
    const others = () => reply(500, "oops");
    fakeProviders({ gemini: () => (down ? reply(503, "x") : answer()), openrouter: others, ollama: others, groq: () => (down ? answer() : others()) });
    const w = await newInstance();
    await w.chat(); await w.chat();
    assert.equal((await provider(w, "gemini")).available, false);
    down = false;
    assert.equal(served(await w.chat()), "gemini");
    assert.equal((await provider(w, "gemini")).available, true);
  });
  test("an ordinary error or a success in between doesn't count as an outage", opts, async () => {
    const script = [503, 200, 503, 400, 503, 500, 200];
    fakeProviders({ gemini: () => { const s = script.shift(); return s === 200 ? answer() : reply(s, "x"); } });
    const w = await newInstance();
    while (script.length) await w.chat();
    assert.equal((await provider(w, "gemini")).available, true);
  });
  test("slow non-streamed answers need twice as many timeouts", opts, async () => {
    const calls = fakeProviders({ gemini: hang });
    const w = await newInstance();
    for (let i = 0; i < 6; i++) await w.chat();
    assert.equal(count(calls, "gemini"), 4);
  });
});

describe("6. images aren't counted as text", opts, () => {
  const image = { role: "user", content: [{ type: "text", text: "what is this?" }, { type: "image_url", image_url: { url: "data:image/png;base64," + "A".repeat(5_000_000) } }] };
  test("a 5 MB image is accepted", opts, async () => {
    fakeProviders();
    const res = await (await newInstance()).chat({ messages: [image] });
    assert.equal(res.status, 200);
    assert.equal(served(res), "gemini");
  });
  test("auto-chat sends images to Gemini first", opts, async () => {
    fakeProviders();
    assert.equal(served(await (await newInstance()).chat({ model: "auto-chat", messages: [image] })), "gemini");
  });
  test("long text is still too large for Groq", opts, async () => {
    const calls = fakeProviders();
    await (await newInstance()).chat({ model: "groq-chat", messages: [{ role: "user", content: "a".repeat(40_000) }] });
    assert.deepEqual(calls.map((c) => c.provider), ["gemini"]);
  });
});

describe("7. quota is checked per key", opts, () => {
  const left = (n) => ({ "x-ratelimit-remaining-tokens": String(n), "x-ratelimit-reset-tokens": "30s" });
  const groq = ({ key, url }) => (url.endsWith("/models") ? reply(200, {}) : reply(200, { choices: [{ message: { content: "ok" } }] }, left(key === "groq-owner" ? 1 : 7000)));
  test("the owner's key is low, a shared key isn't: Groq still answers", opts, async () => {
    const calls = fakeProviders({ groq });
    const w = await newInstance();
    await w.post("/api/provider-keys", { provider: "groq", key: "gsk_shared_key" }, await signUp(w));
    calls.length = 0;
    for (let i = 0; i < 5; i++) assert.equal(served(await w.chat({ model: "groq-chat" })), "groq");
    assert.equal(calls.filter((c) => c.key === "groq-owner").length, 1);
  });
  test("every key is low: the next provider answers", opts, async () => {
    fakeProviders({ groq });
    const w = await newInstance();
    await w.chat({ model: "groq-chat" });
    assert.equal(served(await w.chat({ model: "groq-chat" })), "gemini");
  });
});
