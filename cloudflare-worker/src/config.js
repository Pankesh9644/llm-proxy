// Models and what depends on them, from wrangler.toml [vars.MODELS.<provider>]:
//   model       the provider's model id
//   max_tokens  largest request (input + requested output) to send it; left out = no limit
//   reads       attachments it takes besides text: "image", "audio", "file"
//   last_for    what it does unreliably, so it is tried last for it: "tools", "json"
//   extra       fields added to every request (the client's own values win)
// [vars.MODELS.embed] has model and dimensions.

const READS = ["image", "audio", "file"], USES = ["tools", "json"];
const isObject = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const isCount = (v) => Number.isInteger(v) && v > 0;

// Fills in the settings on `providers` and `embed`. A provider without a model is not used; any other wrong value
// is left out. Returns the problems found, so a typo is reported instead of breaking every request.
export function applyModels(env, providers, embed) {
  const problems = [];
  const all = isObject(env.MODELS) ? env.MODELS : {};
  const wrong = (name, what) => problems.push(`MODELS.${name}: ${what}`);
  const model = (name, m) => {
    if (typeof m.model === "string" && m.model.trim()) return m.model.trim();
    wrong(name, "no model set, so it is not used");
    return null;
  };
  const list = (name, m, field, allowed) => {
    const v = m[field] ?? [];
    if (Array.isArray(v) && v.every((x) => allowed.includes(x))) return v;
    wrong(name, `${field} can only list ${allowed.join(", ")}`);
    return Array.isArray(v) ? v.filter((x) => allowed.includes(x)) : [];
  };
  for (const [name, p] of Object.entries(providers)) {
    const m = isObject(all[name]) ? all[name] : {};
    p.model = model(name, m);
    p.reads = list(name, m, "reads", READS);
    p.lastFor = list(name, m, "last_for", USES);
    p.maxTokens = isCount(m.max_tokens) ? m.max_tokens : Infinity;
    if (m.max_tokens != null && !isCount(m.max_tokens)) wrong(name, "max_tokens must be a whole number above 0");
    p.extra = isObject(m.extra) ? m.extra : {};
    if (m.extra != null && !isObject(m.extra)) wrong(name, "extra must be a table");
  }
  const e = isObject(all.embed) ? all.embed : {};
  embed.model = model("embed", e);
  embed.dimensions = isCount(e.dimensions) ? e.dimensions : 1536;
  if (e.dimensions != null && !isCount(e.dimensions)) wrong("embed", "dimensions must be a whole number above 0");
  for (const name of Object.keys(all)) if (name !== "embed" && !Object.hasOwn(providers, name)) wrong(name, "unknown provider");
  return problems;
}
