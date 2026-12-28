// ---- Reading provider errors -----------------------------------------------------------------
// The provider's own words only (message, code, type, status). The rest of an error can repeat the user's prompt
// or the model's output (OpenRouter's flagged_input, Groq's failed_generation), which must not decide anything.
export function errorWords(text) {
  try {
    let e = JSON.parse(text);
    if (Array.isArray(e)) e = e[0];
    e = e?.error ?? e;
    if (typeof e === "string") return e;
    return [e?.message, e?.code, e?.type, e?.status].filter((v) => ["string", "number"].includes(typeof v)).join(" ");
  } catch {
    return text.slice(0, 500);
  }
}

const KEY_REJECTED = /api key not valid|api_key_invalid|pass a valid api key|invalid api key|invalid_api_key|incorrect api key|invalid authentication|api key (?:was|has been|is) (?:reported|leaked|disabled|revoked|expired)|api key expired/;
const ACCOUNT_REFUSED = /permission_denied|suspended|denied access|(?:account|organization|project)[^.]{0,40}(?:disabled|deactivated|restricted)/;
export const isModeration = (status, text) => status === 403 && /moderation|flagged/.test(text);

// Why this key can't be used for now, or null when the key isn't the problem.
export function classify(status, text) {
  const t = errorWords(text).toLowerCase();
  if (status === 401) return "invalid_key";
  if (isModeration(status, t)) return null; // this prompt was refused, not the key
  if ((status === 400 || status === 403) && KEY_REJECTED.test(t)) return "invalid_key";
  if (status === 403 && ACCOUNT_REFUSED.test(t)) return "invalid_key";
  if (status === 413 || /request too large|too large for model|context.length|maximum context/.test(t)) return null;
  const limited = status === 429 || /rate.?limit|quota|resource_exhausted/.test(t);
  if (status === 402 || (!limited && /credit|insufficient_quota|subscribe/.test(t))) return "no_credits";
  // On a limit error the details matter too: Gemini names the daily quota only there.
  if (limited) return /per[ _-]?day|daily|\brpd\b|\btpd\b/.test(status === 429 ? text.toLowerCase() : t) ? "daily_limit" : "rate_limit";
  return null; // other errors (bad request, too large, outage) are not credit problems
}

// Reset time the provider gave: Retry-After header, or "retry in 34.5s" / "try again in 7m12.5s" / retryDelay.
export function retryAfterSeconds(headers, text) {
  const h = Number(headers.get("retry-after"));
  if (h > 0) return h;
  const m = text.match(/(?:retry|try again) in ((?:\d+h)?(?:\d+m(?!s))?(?:[\d.]+s)?)/i);
  if (m && m[1]) {
    let secs = 0;
    for (const [, v, u] of m[1].matchAll(/([\d.]+)([hms])/g)) secs += Number(v) * { h: 3600, m: 60, s: 1 }[u];
    if (secs > 0) return secs;
  }
  const d = text.match(/"retryDelay":\s*"([\d.]+)s"/);
  return d ? Number(d[1]) : null;
}
