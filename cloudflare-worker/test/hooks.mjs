// Loaded with `node --import` before the tests.
// - .html files and ../pages/*.js are imported as text, like the [[rules]] in wrangler.toml.
// - "?i=N" on index.js is passed on to the modules it imports, so each N is a fresh Worker instance.
import { registerHooks } from "node:module";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

registerHooks({
  resolve(specifier, context, next) {
    const r = next(specifier, context);
    const instance = context.parentURL?.match(/\/src\/.*\?i=(\d+)$/)?.[1];
    return instance && r.url.startsWith("file:") && !r.url.includes("?") ? { ...r, url: `${r.url}?i=${instance}` } : r;
  },
  load(url, context, next) {
    const path = url.split("?")[0];
    if (!path.endsWith(".html") && !/\/pages\/[^/]+\.js$/.test(path)) return next(url, context);
    return { format: "module", shortCircuit: true, source: `export default ${JSON.stringify(readFileSync(fileURLToPath(path), "utf8"))};` };
  },
});
