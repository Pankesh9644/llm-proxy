// Routing by what a request needs: images, audio, files, tools, JSON.
import { test } from "node:test";
import assert from "node:assert/strict";
import { newInstance, fakeProviders, answer, reply, provider, MASTER } from "./helpers.mjs";

const image = { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } };
const audio = { type: "input_audio", input_audio: { data: "AAAA", format: "wav" } };
const file = { type: "file", file: { filename: "a.pdf", file_data: "data:application/pdf;base64,AAAA" } };
const ask = (...parts) => [{ role: "user", content: [{ type: "text", text: "what is this?" }, ...parts] }];
const tools = [{ type: "function", function: { name: "f", parameters: { type: "object", properties: {} } } }];
const json = { type: "json_schema", json_schema: { name: "x", schema: {} } };

// The providers asked, in order, when all of them fail.
async function order(body) {
  const down = () => reply(500, "x");
  const calls = fakeProviders({ gemini: down, groq: down, openrouter: down, ollama: down });
  const w = await newInstance();
  w.env.AI = { run: async () => { calls.push({ provider: "workersai" }); throw new Error("x"); } };
  await w.chat(body);
  return calls.map((c) => c.provider).join(" ");
}

test("attachments only go to providers that can read them", async () => {
  assert.equal(await order({ model: "auto-chat", messages: ask(image) }), "gemini groq workersai");
  assert.equal(await order({ model: "openrouter-chat", messages: ask(image) }), "gemini groq workersai");
  assert.equal(await order({ model: "groq-chat", messages: ask(image) }), "groq gemini workersai");
  assert.equal(await order({ model: "auto-chat", messages: ask(audio) }), "gemini");
  assert.equal(await order({ model: "gemini", messages: ask(file) }), "openrouter");
  assert.equal(await order({ messages: ask(image, audio) }), "gemini");
});

test("an image in an earlier or a tool message counts too", async () => {
  assert.equal(await order({ messages: [...ask(image), { role: "user", content: "and now?" }] }), "gemini groq workersai");
  assert.equal(await order({ messages: [{ role: "user", content: "hi" }, { role: "tool", tool_call_id: "1", content: [image] }] }), "gemini groq workersai");
});

test("tools and JSON: the smallest model goes last, unless it was picked", async () => {
  for (const extra of [{ tools }, { response_format: json }, { response_format: { type: "json_object" } }]) {
    assert.equal(await order({ model: "auto-chat", ...extra }), "groq gemini ollama workersai openrouter");
    assert.equal(await order({ model: "gemini", ...extra }), "gemini groq ollama workersai openrouter");
    assert.equal(await order({ model: "openrouter-chat", ...extra }), "openrouter gemini groq ollama workersai");
  }
});

test("plain requests keep the normal order", async () => {
  const normal = "gemini groq openrouter ollama workersai";
  assert.equal(await order({}), normal);
  assert.equal(await order({ tools: [], response_format: { type: "text" }, messages: ask() }), normal);
});

test("a mix no provider can read -> 400 that says so, without calling anyone", async () => {
  const calls = fakeProviders();
  const res = await (await newInstance()).chat({ messages: ask(audio, file) });
  assert.equal(res.status, 400);
  assert.match((await res.json()).error.message, /audio and files/);
  assert.equal(calls.length, 0);
});

test("the providers that can read it are out of credits -> 429 naming only those", async () => {
  fakeProviders({ gemini: () => reply(402, { error: { message: "no credits" } }) });
  const res = await (await newInstance()).chat({ messages: ask(audio) });
  assert.equal(res.status, 429);
  const { message } = (await res.json()).error;
  assert.match(message, /can read audio/); assert.match(message, /gemini/); assert.doesNotMatch(message, /groq/);
});

test("the log says why, and /admin gets what each provider reads", async () => {
  fakeProviders({ gemini: () => answer() });
  const w = await newInstance();
  await w.chat({ model: "auto-chat", tools, messages: ask(image) });
  await w.chat({ model: "ollama", messages: ask(image) });
  await w.settle();
  const log = w.env.LOGS_DB.rows("SELECT message FROM logs").map((r) => r.message).join("\n");
  assert.match(log, /ROUTE auto-chat .*needs=image,tools {2}order=gemini > groq > workersai/);
  assert.match(log, /SKIP {2}ollama \(can't read images\)/);
  assert.deepEqual((await provider(w, "gemini")).reads, ["image", "audio"]);
  assert.equal(JSON.stringify(await (await w.get("/logs/api/status")).json()).includes("reads"), false);
  assert.ok(MASTER);
});
