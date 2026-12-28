// The "I'm human" check on sign-up: on only with both the site key and the secret.
import { test } from "node:test";
import assert from "node:assert/strict";
import { newInstance, newEnv } from "./helpers.mjs";

const both = { TURNSTILE_SITE_KEY: "0x4AAA-site", TURNSTILE_SECRET: "the-secret" };
function fakeVerify(result) {
  const sent = [];
  globalThis.fetch = async (url, init) => { sent.push({ url: String(url), ...Object.fromEntries(init.body) }); return result(); };
  return sent;
}
const signup = (w, extra = {}) => w.post("/auth/signup", { email: "a@example.com", password: "password123", ...extra }, { headers: { "CF-Connecting-IP": "1.2.3.4" } });
const siteKeyOn = async (w) => /name="turnstile-site-key" content="([^"]*)"/.exec(await (await w.get("/signup")).text())[1];

test("on: the page has the site key, and a passed check signs up", async () => {
  const sent = fakeVerify(() => Response.json({ success: true }));
  const w = await newInstance(newEnv(both));
  assert.equal(await siteKeyOn(w), "0x4AAA-site");
  assert.equal((await signup(w, { turnstile: "token" })).status, 200);
  assert.deepEqual(sent, [{ url: "https://challenges.cloudflare.com/turnstile/v0/siteverify", secret: "the-secret", response: "token", remoteip: "1.2.3.4" }]);
});
test("on: no token, a refused token, or no answer from Cloudflare -> 403 and no account", async () => {
  const w = await newInstance(newEnv(both));
  const sent = fakeVerify(() => Response.json({ success: false }));
  assert.equal((await signup(w)).status, 403);
  assert.equal(sent.length, 0);
  assert.equal((await signup(w, { turnstile: "bad" })).status, 403);
  fakeVerify(() => { throw new Error("down"); });
  assert.equal((await signup(w, { turnstile: "token" })).status, 403);
  assert.equal(w.env.LOGS_DB.rows("SELECT COUNT(*) AS n FROM users")[0].n, 0);
});
for (const missing of Object.keys(both)) {
  test(`off without ${missing}: the page has no check and sign-up works`, async () => {
    const sent = fakeVerify(() => Response.json({ success: false }));
    const w = await newInstance(newEnv({ ...both, [missing]: "" }));
    assert.equal(await siteKeyOn(w), "");
    assert.equal((await signup(w)).status, 200);
    assert.equal(sent.length, 0);
  });
}
