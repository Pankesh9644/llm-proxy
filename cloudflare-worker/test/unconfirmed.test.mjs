// /admin must not say "Everything is working" when a model's last test got no answer, e.g. Ollama without credits.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const { unconfirmed } = runInNewContext(readFileSync(new URL("../../pages/friendly.js", import.meta.url), "utf8") + "\n({ unconfirmed })");
const check = (provider = {}, result = {}, rows = [], name = "ollama") => Object.entries(unconfirmed({
  providers: { ollama: { model: "m", key_set: true, available: true, ...provider }, gemini: { model: "g", key_set: true, available: true } },
  embeddings: { model: "e" },
  health: { at: 1000, results: { [name]: { model: name === "embed" ? "e" : "m", state: "unknown", reason: "no credits left", broken_since: null, ...result } } },
}, rows));
const line = (level, ts, provider = "ollama") => ({ level, ts, provider });

test("no credits at the last test: reported, also after its pause is over", () => {
  assert.deepEqual(check(), [["ollama", "no credits left"]]);
  assert.deepEqual(check({}, {}, [line("OK", 900), line("FAIL", 1100), line("OK", 1100, "gemini")]), [["ollama", "no credits left"]]);
  assert.deepEqual(check({}, {}, [], "embed"), [["embed", "no credits left"]]);
});
test("an answered request after the test clears it, also through a shared key", () => {
  assert.deepEqual(check({}, {}, [line("OK", 1100)]), []);
  assert.deepEqual(check({}, {}, [line("OK", 1100, "ollama#8")]), []);
});
test("not repeated for a model that works, is paused, is broken, was changed or has no key", () => {
  assert.deepEqual(check({}, { state: "ok" }), []);
  assert.deepEqual(check({ available: false }), []);
  assert.deepEqual(check({}, { broken_since: 5 }), []);
  assert.deepEqual(check({ model: "new" }), []);
  assert.deepEqual(check({ key_set: false }), []);
  assert.equal(unconfirmed({ providers: {}, health: null }, []) && Object.keys(unconfirmed({ providers: {}, health: null }, [])).length, 0);
});
