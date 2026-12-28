// The HTML pages and who may open them.

import LOGS_HTML from "../../pages/logs.html"; // imported as text (see wrangler.toml)
import DASHBOARD_HTML from "../../pages/dashboard.html";
import APP_HTML from "./app.html";
import NAV_JS from "../../pages/nav.js";
import FRIENDLY_JS from "../../pages/friendly.js";
import { page as htmlPage, redirect } from "./http.js";
import { viewer } from "./auth.js";
import { KEY_BLOCK_SECONDS, turnstileSiteKey } from "./accounts.js";

// The shared scripts go inside the page. As separate requests, a page and its scripts could come from two
// different versions for a minute after a deploy, and the page would break.
const SCRIPTS = { nav: NAV_JS, friendly: FRIENDLY_JS };
const page = (html, ...rest) => htmlPage(html.replace(/<script src="\/logs\/(nav|friendly)\.js"><\/script>/g, (_, name) => `<script>\n${SCRIPTS[name]}</script>`), ...rest);

function nextPath(url) {
  const n = url.searchParams.get("next") || "";
  return /^\/(?!\/)[\w\-\/]*$/.test(n) ? n : "/dashboard"; // same-site paths only (no open redirect)
}

function simplePage(title, html) {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title>
<style>body{margin:0;font:15px/1.5 system-ui,sans-serif;background:#f7f7f5;color:#1d1d1b}@media(prefers-color-scheme:dark){body{background:#141413;color:#ecece8}a{color:#8fb2ee}}
.topnav{padding:10px 24px;border-bottom:1px solid rgba(127,127,127,.25)}main{max-width:560px;margin:64px auto;padding:0 24px}h1{font-size:20px}</style></head>
<body><nav id="nav" class="topnav" data-current="admin"></nav><main><h1>${title}</h1>${html}</main><script src="/logs/nav.js"></script><script>renderNav()</script></body></html>`;
}

// The account page, with the public Turnstile site key filled in (empty = no check on sign-up).
const appPage = (env) => page(APP_HTML.replace("__TURNSTILE_SITE_KEY__", turnstileSiteKey(env)));

// Pages. Returns null for paths that aren't pages (API calls like GET /v1/models never reach viewer()).
const PAGE_PATHS = new Set(["", "/", "/app", "/login", "/signup", "/dashboard", "/keys", "/providers", "/admin"]);
export async function handlePage(request, env, url, path, ctx) {
  if (path === "/logs") return page(LOGS_HTML); // public
  if (!PAGE_PATHS.has(path)) return null;
  const v = await viewer(request, env, ctx);
  if (path === "" || path === "/") return redirect(v.user ? "/dashboard" : "/login");
  if (path === "/app") return redirect("/dashboard"); // old address
  if (path === "/login" || path === "/signup") return v.user ? redirect(nextPath(url)) : appPage(env);
  if (path === "/dashboard" || path === "/keys" || path === "/providers") return v.user ? appPage(env) : redirect(`/login?next=${path}`);
  if (path === "/admin") {
    if (v.admin) return page(DASHBOARD_HTML);
    if (v.blocked) return page(simplePage("Too many wrong keys", `<p>Too many wrong master keys were tried from your network. Wait ${KEY_BLOCK_SECONDS / 60} minutes and try again, or <a href="/login?next=/admin">log in</a> with an admin account.</p>`), 429, { "Retry-After": String(KEY_BLOCK_SECONDS) });
    if (v.user) return page(simplePage("Admins only", `<p>You're logged in as ${v.user.email.replace(/[<>&"]/g, "")}, which isn't an admin account.</p><p><a href="/dashboard">Back to your dashboard</a></p>`), 403);
    // Not logged in: the browser asks for the master key (any username); cancelling shows this page.
    return page(simplePage("Admin sign-in", `<p>Enter any username and the proxy's master key as the password, or <a href="/login?next=/admin">log in</a> with an admin account.</p><p><a href="/admin">Try again</a></p>`), 401,
      { "WWW-Authenticate": 'Basic realm="llm-proxy admin", charset="UTF-8"' });
  }
  return null;
}
