// Navigation bar shared by every page (served at /logs/nav.js by the Docker proxy and the Worker).
// Usage: <nav id="nav" data-current="logs"></nav> then renderNav().
// The Worker answers /api/session (who is logged in); the Docker proxy has no accounts and answers 404.
(function () {
  // ---- Logo: an octopus whose tentacles are circuit traces (octopus + AI). Original artwork. ----
  let logoCount = 0;
  window.logoSVG = function (size = 28) {
    const id = "octo" + logoCount++;
    return `<svg class="logo" width="${size}" height="${size}" viewBox="0 0 64 64" role="img" aria-label="LLM proxy logo" xmlns="http://www.w3.org/2000/svg">
  <defs><linearGradient id="${id}" x1="8" y1="4" x2="56" y2="60" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#8b5cf6"/><stop offset="1" stop-color="#06b6d4"/></linearGradient></defs>
  <g fill="none" stroke="url(#${id})" stroke-width="3.4" stroke-linecap="round" stroke-linejoin="round">
    <path d="M18 35 L12 41 L12 48"/><path d="M25 37 L25 45 L20 50"/><path d="M32 38 L32 52"/><path d="M39 37 L39 45 L44 50"/><path d="M46 35 L52 41 L52 48"/>
  </g>
  <g fill="#fff" stroke="url(#${id})" stroke-width="2.6">
    <circle cx="12" cy="52" r="3.4"/><circle cx="18" cy="53.5" r="3.4"/><circle cx="32" cy="56" r="3.4"/><circle cx="46" cy="53.5" r="3.4"/><circle cx="52" cy="52" r="3.4"/>
  </g>
  <path d="M11 29C11 16 20.5 6.5 32 6.5S53 16 53 29c0 5-3 8.5-7.5 8.5h-27C14 37.5 11 34 11 29z" fill="url(#${id})"/>
  <path d="M17 24c1-6 5-10.5 10-12" fill="none" stroke="#fff" stroke-opacity=".35" stroke-width="2.4" stroke-linecap="round"/>
  <ellipse cx="24.5" cy="26" rx="4.6" ry="5" fill="#fff"/><ellipse cx="39.5" cy="26" rx="4.6" ry="5" fill="#fff"/>
  <circle cx="25.6" cy="25" r="2.2" fill="#1e1b4b"/><circle cx="40.6" cy="25" r="2.2" fill="#1e1b4b"/>
  <path d="M32 11.5l1.5 3.3 3.3 1.5-3.3 1.5-1.5 3.3-1.5-3.3-3.3-1.5 3.3-1.5z" fill="#fff"/>
  <circle cx="32" cy="31.5" r="1.3" fill="#fff" fill-opacity=".8"/>
</svg>`;
  };

  // ---- Line icons (24px grid, drawn with currentColor) ----
  const P = {
    logs: '<path d="M4 17l6-5-6-5"/><path d="M12 19h8"/>',
    dashboard: '<path d="M3 3v18h18"/><path d="M8 17v-5"/><path d="M13 17V8"/><path d="M18 17v-9"/>',
    key: '<circle cx="7.5" cy="15.5" r="4.5"/><path d="M10.7 12.3 21 2"/><path d="M16 7l3 3"/><path d="M19 4l2 2"/>',
    plug: '<path d="M12 22v-5"/><path d="M9 8V2"/><path d="M15 8V2"/><path d="M18 8v4a6 6 0 0 1-12 0V8z"/>',
    shield: '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>',
    logout: '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><path d="M16 17l5-5-5-5"/><path d="M21 12H9"/>',
    login: '<path d="M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4"/><path d="M10 17l5-5-5-5"/><path d="M15 12H3"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    copy: '<rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/>',
    trash: '<path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M6 6l1 14h10l1-14"/>',
    pause: '<rect x="6" y="5" width="4" height="14" rx="1"/><rect x="14" y="5" width="4" height="14" rx="1"/>',
    play: '<path d="M7 4l13 8-13 8z"/>',
    refresh: '<path d="M21 12a9 9 0 1 1-3-6.7L21 8"/><path d="M21 3v5h-5"/>',
    check: '<path d="M20 6 9 17l-5-5"/>',
    alert: '<path d="M12 9v4"/><path d="M12 17h.01"/><path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/>',
    users: '<circle cx="9" cy="8" r="4"/><path d="M2 21v-1a6 6 0 0 1 12 0v1"/><path d="M16 3.5a4 4 0 0 1 0 7.5"/><path d="M22 21v-1a6 6 0 0 0-4-5.7"/>',
    bolt: '<path d="M13 2 3 14h9l-1 8 10-12h-9z"/>',
    book: '<path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20V3H6.5A2.5 2.5 0 0 0 4 5.5z"/><path d="M4 19.5A2.5 2.5 0 0 0 6.5 22H20v-5"/>',
    mail: '<rect x="2" y="4" width="20" height="16" rx="2"/><path d="m22 7-10 6L2 7"/>',
    lock: '<rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>',
    user: '<circle cx="12" cy="8" r="4"/><path d="M4 21v-1a8 8 0 0 1 16 0v1"/>',
    activity: '<path d="M22 12h-4l-3 9L9 3l-3 9H2"/>',
    coins: '<circle cx="9" cy="9" r="6"/><path d="M15.4 9.6A6 6 0 1 1 9.6 15.4"/>',
    clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
    route: '<circle cx="6" cy="19" r="3"/><circle cx="18" cy="5" r="3"/><path d="M9 19h6.5a3.5 3.5 0 0 0 0-7h-7a3.5 3.5 0 0 1 0-7H15"/>',
    server: '<rect x="3" y="3" width="18" height="8" rx="2"/><rect x="3" y="13" width="18" height="8" rx="2"/><path d="M7 7h.01M7 17h.01"/>',
    eye: '<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>',
    heart: '<path d="M20.8 4.6a5.5 5.5 0 0 0-7.8 0L12 5.7l-1-1.1a5.5 5.5 0 0 0-7.8 7.8L12 21l8.8-8.6a5.5 5.5 0 0 0 0-7.8z"/>',
  };
  // Inline SVG markup for an icon (constant strings only, safe for innerHTML).
  window.icon = function (name, size = 16) {
    return `<svg class="ico" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${P[name] || ""}</svg>`;
  };
  // Element version: icon + optional text, for buttons and headings.
  window.withIcon = function (el, name, text) {
    el.innerHTML = window.icon(name);
    if (text != null) el.append(" " + text);
    return el;
  };
  // Provider badge: a coloured monogram (not the providers' own logos).
  const BADGES = { gemini: ["Ge", "#4f7df3"], groq: ["Gq", "#e8553e"], openrouter: ["OR", "#6467f2"], ollama: ["Ol", "#3d3d3a"], embed: ["Em", "#0e9f8a"] };
  window.providerBadge = function (name, size = 22) {
    const [txt, bg] = BADGES[String(name).split("#")[0]] || ["?", "#888"];
    return `<span class="pbadge" style="width:${size}px;height:${size}px;background:${bg};font-size:${Math.round(size * 0.42)}px" aria-hidden="true">${txt}</span>`;
  };

  // Favicon = the logo.
  if (!document.querySelector("link[rel=icon]")) {
    const fav = document.createElement("link");
    fav.rel = "icon"; fav.type = "image/svg+xml";
    fav.href = "data:image/svg+xml," + encodeURIComponent(window.logoSVG(64));
    document.head.append(fav);
  }

  const css = `
    .nav { display: flex; align-items: center; gap: 4px; flex-wrap: wrap; font: 500 13px/1.4 system-ui, -apple-system, "Segoe UI", sans-serif; }
    .nav .brand { font-weight: 700; font-size: 14.5px; margin-right: 12px; color: inherit; text-decoration: none; display: inline-flex; align-items: center; gap: 8px; }
    .nav a.link, .nav button, .nav a.btn { display: inline-flex; align-items: center; gap: 6px; }
    .ico { flex: none; vertical-align: -3px; }
    .pbadge { display: inline-flex; align-items: center; justify-content: center; border-radius: 6px; color: #fff; font-weight: 700;
              font-family: system-ui, sans-serif; letter-spacing: -.02em; flex: none; vertical-align: middle; }
    .nav a.link { color: inherit; opacity: .72; text-decoration: none; padding: 5px 10px; border-radius: 6px; }
    .nav a.link:hover { opacity: 1; background: rgba(127,127,127,.14); }
    .nav a.link.active { opacity: 1; background: rgba(127,127,127,.2); }
    .nav .spacer { flex: 1; }
    .nav .me { opacity: .7; margin-right: 6px; max-width: 260px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .nav button, .nav a.btn { font: inherit; font-size: 12.5px; padding: 4px 11px; border-radius: 6px; border: 1px solid rgba(127,127,127,.35);
                              background: transparent; color: inherit; cursor: pointer; text-decoration: none; }
    .nav a.btn.primary { background: #2f5fa8; border-color: #2f5fa8; color: #fff; }
    @media (prefers-color-scheme: dark) { .nav a.btn.primary { background: #8fb2ee; border-color: #8fb2ee; color: #10203a; } }`;

  const NAV_ICONS = { logs: "logs", dashboard: "dashboard", keys: "key", providers: "plug", admin: "shield" };
  function link(href, text, current, key) {
    const a = document.createElement("a");
    a.href = href; a.innerHTML = window.icon(NAV_ICONS[key] || "logs"); a.append(text); a.className = "link" + (current === key ? " active" : "");
    if (current === key) a.setAttribute("aria-current", "page");
    return a;
  }

  window.renderNav = async function renderNav() {
    const nav = document.getElementById("nav");
    if (!nav) return null;
    if (!document.getElementById("nav-css")) {
      const style = document.createElement("style"); style.id = "nav-css"; style.textContent = css; document.head.append(style);
    }
    const current = nav.dataset.current || "";
    nav.classList.add("nav");
    let session = null;
    try {
      const res = await fetch("/api/session", { credentials: "same-origin" });
      if (res.ok) session = await res.json();
    } catch {}

    const brand = document.createElement("a");
    brand.className = "brand"; brand.href = "/"; brand.innerHTML = window.logoSVG(26); brand.append("LLM proxy");
    const items = [brand];
    if (!session) {
      // Docker proxy: no accounts, just the two admin pages.
      items.push(link("/logs", "Logs", current, "logs"), link("/dashboard", "Dashboard", current, "admin"));
      nav.replaceChildren(...items);
      return null;
    }
    items.push(link("/logs", "Logs", current, "logs"));
    if (session.logged_in) items.push(link("/dashboard", "Dashboard", current, "dashboard"), link("/keys", "API keys", current, "keys"), link("/providers", "Provider keys", current, "providers"));
    if (session.admin) items.push(link("/admin", "Admin", current, "admin"));
    const spacer = document.createElement("span"); spacer.className = "spacer"; items.push(spacer);
    if (session.logged_in) {
      const me = document.createElement("span"); me.className = "me"; me.innerHTML = window.icon("user", 14); me.append(" " + session.email); me.title = session.email;
      const out = document.createElement("button"); window.withIcon(out, "logout", "Log out");
      out.onclick = async () => {
        await fetch("/auth/logout", { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" }, body: "{}" }).catch(() => {});
        location.href = "/login";
      };
      items.push(me, out);
    } else {
      const login = document.createElement("a"); login.className = "btn"; login.href = "/login"; window.withIcon(login, "login", "Log in");
      const signup = document.createElement("a"); signup.className = "btn primary"; signup.href = "/signup"; signup.textContent = "Sign up";
      items.push(login, signup);
    }
    nav.replaceChildren(...items);
    return session;
  };
})();
