// Building responses: JSON, errors in OpenAI's format, pages, and the security headers on all of them.

export const json = (status, body, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });

export const openaiError = (status, message, type = "proxy_error") => json(status, { error: { message, type, code: String(status) } });

export const NO_STORE = { "Cache-Control": "no-store" };

// ---- Security headers ---------------------------------------------------------------------------
// Pages: only scripts carrying this response's nonce run (the pages have no inline event handlers);
// 'strict-dynamic' lets them load Turnstile. No page can be framed by another site (clickjacking).
const pageCsp = (nonce) => [
  "default-src 'self'",
  `script-src 'nonce-${nonce}' 'strict-dynamic' https:`, // https: only for old browsers without strict-dynamic
  "style-src 'self' 'unsafe-inline'", // inline style attributes (badges, bars)
  "img-src 'self' data:",
  "connect-src 'self'",
  "frame-src https://challenges.cloudflare.com", // Turnstile widget
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "object-src 'none'",
].join("; ");
// Everything else (JSON, scripts, streams): nothing to run or frame.
const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Strict-Transport-Security": "max-age=31536000",
  "X-Frame-Options": "DENY",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=()",
};
const API_CSP = "default-src 'none'; frame-ancestors 'none'";

export function withSecurityHeaders(res) {
  const out = new Response(res.body, res);
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) if (!out.headers.has(k)) out.headers.set(k, v);
  if (!out.headers.has("Content-Security-Policy")) out.headers.set("Content-Security-Policy", API_CSP);
  return out;
}

export const page = (body, status = 200, headers = {}) => {
  const nonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
  return new Response(String(body).replace(/<script\b/g, `<script nonce="${nonce}"`), {
    status, headers: { "Content-Type": "text/html; charset=utf-8", ...NO_STORE, "Content-Security-Policy": pageCsp(nonce), ...headers },
  });
};
export const redirect = (to) => new Response(null, { status: 302, headers: { Location: to, ...NO_STORE } });
export const script = (body) => new Response(body, { headers: { "Content-Type": "text/javascript; charset=utf-8", ...NO_STORE } });
