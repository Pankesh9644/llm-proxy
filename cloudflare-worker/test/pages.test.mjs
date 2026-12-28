// Pages: the shared scripts are inside the page, so a deploy can't mix a new page with an old script; every script
// carries the nonce the security policy asks for, and parses.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Script } from "node:vm";
import { newInstance, MASTER } from "./helpers.mjs";

const admin = { headers: { Authorization: "Bearer " + MASTER } };
for (const [path, init, uses] of [["/login", {}, ["copyOnClick"]], ["/signup", {}, ["copyOnClick"]], ["/logs", {}, ["renderNav", "friendly"]], ["/admin", admin, ["labelCells", "describe"]]]) {
  test(`${path} is complete by itself`, async () => {
    const res = await (await newInstance()).send(path, init);
    assert.equal(res.status, 200);
    const html = await res.text(), nonce = /'nonce-([^']+)'/.exec(res.headers.get("Content-Security-Policy"))[1];
    const scripts = [...html.matchAll(/<script([^>]*)>([\s\S]*?)<\/script>/g)];
    assert.ok(scripts.length >= 2);
    for (const [, attrs, code] of scripts) {
      assert.equal(attrs, ` nonce="${nonce}"`); // and no src
      new Script(code); // throws on a syntax error
    }
    const all = scripts.map((s) => s[2]).join("\n");
    for (const name of uses) assert.match(all, new RegExp(`window\\.${name} = |function ${name}\\(`));
    assert.doesNotMatch(html, /\son(click|submit|input|change|load)="/); // the policy blocks inline handlers
  });
}
