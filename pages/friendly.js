// Plain-English wording for proxy log lines, shared by /logs and /dashboard.
// Served at /logs/friendly.js by the Worker.
const NAMES = { gemini: "Gemini", groq: "Groq", openrouter: "OpenRouter",
  ollama: "Ollama Cloud", workersai: "Workers AI", embed: "Embeddings", auto: "Auto", "auto-chat": "Auto" };
// "gemini#12" = shared key 12 of Gemini (Cloudflare Worker key pool).
const nice = (p) => {
  const [name, id] = String(p || "").split("#");
  return (NAMES[name] || name) + (id ? ` (shared key #${id})` : "");
};
const num = (n) => Number(n).toLocaleString();
const ICON = { OK: "✓", FAIL: "✗", SKIP: "↷", OUT: "⏸", BACK: "↺", LIMIT: "⛔", QUOTA: "⏳", ROUTE: "→", HEALTH: "♥" };

function errorText(msg) {
  const status = (msg.match(/status=(\d{3})/) || msg.match(/"code":\s*(\d{3})/) || [])[1];
  const hidden = /error=\[[^\]]*\]\s*$/.test(msg); // public view: the server replaced the provider's text with a reason
  const raw = hidden ? "" : (msg.match(/"message":\s*"((?:[^"\\]|\\.)*)/) || [])[1] || (msg.split("error=")[1] || "");
  const detail = raw.replace(/\\"/g, '"').replace(/\s*\(ref: [^)]*\)?/, "").replace(/\s+/g, " ").trim();
  const t = msg.toLowerCase();
  let why = "error";
  if (/is not set/.test(t)) why = "API key not set";
  else if (/too large|context.length|maximum context/.test(t)) why = "request too large for it";
  else if (/per.?day|daily|\brpd\b|\btpd\b/.test(t)) why = "daily limit reached";
  else if (status === "402" || /credits|billing|payment/.test(t)) why = "out of credits";
  else if (status === "429" || /rate.?limit|quota|too many requests/.test(t)) why = "rate limit hit";
  else if (status === "403" && /moderation|flagged/.test(t)) why = "refused this prompt";
  else if (status === "503" || /high demand|overloaded|unavailable/.test(t)) why = "busy right now";
  else if (status === "401" || status === "403" || /invalid api key|unauthorized/.test(t)) why = "key rejected";
  else if (/timed? ?out|timeout/.test(t)) why = "timed out";
  else if (status === "400" || status === "422") why = "rejected the request";
  else if (status) why = "error " + status;
  return { why: status && !why.includes(status) ? `${why} (${status})` : why, detail: detail.slice(0, 160) };
}

// Models whose last test got no answer (no credits, a limit, no response), for /admin: { ollama: "no credits left" }.
// A provider's pause ends by itself, so "available" alone doesn't mean it works again. An answered request after the
// test does. Paused, broken and never set up providers are left out: /admin reports those by themselves.
function unconfirmed(status, rows) {
  const out = {}, h = status.health;
  for (const [name, r] of Object.entries(h?.results || {})) {
    const p = name === "embed" ? status.providers.gemini : status.providers[name];
    const model = name === "embed" ? status.embeddings?.model : p?.model;
    if (r.state !== "unknown" || r.broken_since || r.model !== model || !p?.key_set || !p.available) continue;
    if (!rows.some((l) => l.level === "OK" && l.ts > h.at && String(l.provider).split("#")[0] === name)) out[name] = r.reason;
  }
  return out;
}

// Adds who made the request (Cloudflare Worker with user accounts) to answered/failed lines.
function friendly(r) {
  const text = describe(r);
  return r.user && (r.level === "OK" || r.level === "FAIL" || r.level === "QUOTA") ? `${text} · for ${r.user}` : text;
}

function describe(r) {
  const m = r.message || "";
  const f = (re) => (m.match(re) || [])[1];
  const group = f(/group=(\S+)/), model = (f(/model=(\S+)/) || "").replace(/^[a-z]+\//, "").replace(/^@cf\/[^/]+\//, "");
  const secs = f(/\s([\d.]+)s(?:\s|$)/);
  switch (r.level) {
    case "OK": {
      if (group === "embed") {
        const v = f(/vectors=(\d+)/), d = f(/dims=(\d+)/);
        return ["Embeddings created", model, v && `${v} vector(s) of ${d} numbers`, secs && `${secs}s`].filter(Boolean).join(" · ");
      }
      const tok = m.match(/tokens=(\d+)\+(\d+)=(\d+)/);
      const key = f(/key=#(\d+)/);
      const parts = [`Answered by ${nice(group)}`, model, key && `shared key #${key}`, secs && `${secs}s`];
      if (tok) parts.push(`${num(tok[3])} tokens (${num(tok[1])} in, ${num(tok[2])} out)`);
      if (/\sstream\b/.test(m)) parts.push(/\sstopped-by-client\b/.test(m) ? "stopped by the client" : "streamed");
      if (/\sestimated\b/.test(m)) parts.push("tokens estimated");
      return parts.filter(Boolean).join(" · ");
    }
    case "FAIL": {
      const e = errorText(m);
      const key = f(/key=#(\d+)/);
      return `${nice(group)}${key ? ` (shared key #${key})` : ""} failed: ${e.why}${secs ? ` after ${secs}s` : ""}${e.detail ? ` · "${e.detail}"` : ""}`;
    }
    case "SKIP": {
      if (group) return `Skipped ${nice(group)}: ${errorText(m).why}`;
      const items = [...m.replace(/^SKIP\s+/, "").matchAll(/([\w#-]+) \(([^)]*)\)/g)].map(([, p, why]) =>
        `${nice(p)} (${why.replace(/request ~(\d+) tokens > its (\d+) limit/, (_, a, b) => `request is ~${num(a)} tokens, its limit is ${num(b)}`)})`);
      return `Skipped ${items.join(", ") || m.replace(/^SKIP\s+/, "")}`;
    }
    case "OUT": {
      const o = m.match(/^OUT\s+([\w#-]+):\s*(.*?),\s*skipping it for (.*)$/);
      return o ? `${nice(o[1])} paused for ${o[3]}: ${o[2]}` : m.replace(/^OUT\s+/, "");
    }
    case "BACK": if (/is responding again/.test(m)) return `${nice(f(/^BACK\s+([\w#-]+)/))} is responding again`;
      return `Trying ${nice(f(/^BACK\s+([\w#-]+)/))} again: its pause is over`;
    case "LIMIT": return `All providers are out of credits, request refused: ${m.replace(/^LIMIT\s+all providers out of credits:\s*/, "")}`;
    case "QUOTA": {
      // "QUOTA key #N ..." = the API key's own limit; without it, the account's.
      const k = f(/^QUOTA key #(\d+)/), whose = k ? `key #${k}'s ` : "";
      const d = m.match(/daily token limit reached: (\d+) of (\d+)/);
      if (d) return `Request refused: ${whose}daily token limit reached (${num(d[1])} tokens used today, limit ${num(d[2])}; resets at 00:00 UTC)`;
      const q = m.match(/(\d+) requests in the last minute \(limit (\d+)\)/);
      if (q) return `Request refused: too many requests (${whose}limit ${num(q[2])} per minute)`;
      return m.replace(/^QUOTA\s+/, "Request refused: ");
    }
    case "HEALTH": {
      const list = (re) => { const v = f(re); return v && v !== "none" ? v.replace(/(^|, )([\w]+)/g, (_, sep, name) => sep + nice(name)) : ""; };
      const ok = list(/working=\[(.*?)\] broken=/), bad = list(/broken=\[(.*?)\] unchecked=/), un = list(/unchecked=\[(.*)\]$/);
      return "Daily model check: " + [ok && `working: ${ok}`, bad && `NOT working: ${bad}`, un && `couldn't check: ${un}`].filter(Boolean).join(" · ");
    }
    case "ROUTE": {
      const order = (f(/order=(.*)$/) || "").split(" > ").map(nice).join(" → ");
      const words = { image: "images", audio: "audio", file: "files", tools: "tools", json: "JSON" };
      const needs = (f(/needs=(\S+)/) || "").split(",").map((n) => words[n]).filter(Boolean).join(", ");
      return `Auto routing: ${f(/tier=(\w+)/)} request (~${num(f(/input~(\d+)/) || 0)} tokens${needs ? `, with ${needs}` : ""}), trying ${order}`;
    }
  }
  return m;
}
