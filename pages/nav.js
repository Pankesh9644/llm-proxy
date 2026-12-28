// Navigation bar shared by every page (served at /logs/nav.js).
// Usage: <nav id="nav" data-current="logs"></nav> then renderNav().
// /api/session says who is logged in.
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
  // Provider logos (pages/provider-logos/*.png, 96px, embedded so both proxies serve them without extra routes),
  // shown on a white tile so dark marks (Ollama) stay visible in dark mode. "embed" keeps a monogram.
  const LOGOS = {
    gemini: "data:image/png;base64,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",
    groq: "data:image/png;base64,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",
    openrouter: "data:image/png;base64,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",
    ollama: "data:image/png;base64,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",
  };
  const BADGES = { embed: ["Em", "#0e9f8a"], workersai: ["AI", "#f38020"] }; // Workers AI: monogram in orange
  window.providerBadge = function (name, size = 22) {
    const key = String(name).split("#")[0];
    if (LOGOS[key]) {
      const pad = Math.max(2, Math.round(size * 0.12));
      return `<span class="pbadge plogo" style="width:${size}px;height:${size}px;padding:${pad}px" aria-hidden="true"><img src="${LOGOS[key]}" alt="" width="${size - 2 * pad}" height="${size - 2 * pad}"></span>`;
    }
    const [txt, bg] = BADGES[key] || ["?", "#888"];
    return `<span class="pbadge" style="width:${size}px;height:${size}px;background:${bg};font-size:${Math.round(size * 0.42)}px" aria-hidden="true">${txt}</span>`;
  };

  // Favicon = the logo.
  if (!document.querySelector("link[rel=icon]")) {
    const fav = document.createElement("link");
    fav.rel = "icon"; fav.type = "image/svg+xml";
    fav.href = "data:image/svg+xml," + encodeURIComponent(window.logoSVG(64));
    document.head.append(fav);
  }

  // ---- Small helpers for every page ----
  // A short message at the bottom of the window.
  let toastTimer;
  window.toast = function (text, bad) {
    let t = document.getElementById("toast");
    if (!t) { t = document.createElement("div"); t.id = "toast"; t.setAttribute("role", "status"); document.body.append(t); }
    t.textContent = text; t.className = bad ? "show bad" : "show";
    clearTimeout(toastTimer); toastTimer = setTimeout(() => (t.className = ""), bad ? 6000 : 2500);
  };
  // Makes a button copy getText() and say so.
  window.copyOnClick = function (button, getText, what) {
    button.addEventListener("click", async () => {
      try { await navigator.clipboard.writeText(getText()); window.toast((what || "Text") + " copied"); }
      catch { window.toast("Couldn't copy. Select the text and copy it yourself.", true); }
    });
    return button;
  };
  // On narrow screens a <table class="cards"> shows each row as a card; every cell needs its column's name.
  window.labelCells = function (table) {
    const names = [...table.tHead.rows[0].cells].map((c) => c.textContent);
    for (const body of table.tBodies) for (const row of body.rows) [...row.cells].forEach((c, i) => { if (c.colSpan === 1 && names[i]) c.dataset.label = names[i]; });
  };

  const css = `
    #toast { position: fixed; left: 50%; bottom: 24px; transform: translate(-50%, 20px); opacity: 0; pointer-events: none; z-index: 10; max-width: 90vw;
             background: #1d1d1b; color: #fff; font: 500 13px/1.4 system-ui, sans-serif; padding: 9px 16px; border-radius: 8px; border: 1px solid rgba(255,255,255,.18); transition: opacity .15s, transform .15s; }
    #toast.show { opacity: 1; transform: translate(-50%, 0); }
    #toast.bad { background: #b42318; }
    :focus-visible { outline: 2px solid var(--accent, var(--info, #2f5fa8)); outline-offset: 2px; }
    @media (prefers-reduced-motion: reduce) { #toast { transition: none; } }
    @media (max-width: 700px) {
      table.cards thead { display: none; }
      table.cards, table.cards > tbody, table.cards > tbody > tr, table.cards > tbody > tr > td { display: block; width: auto; min-width: 0; }
      table.cards > tbody > tr { border: 1px solid var(--line); border-radius: 8px; padding: 6px 12px; margin-bottom: 10px; }
      table.cards > tbody > tr > td { border: 0; padding: 4px 0; text-align: left; white-space: normal !important; max-width: none; }
      table.cards > tbody > tr > td[data-label] { display: flex; justify-content: space-between; gap: 16px; text-align: right; overflow-wrap: anywhere; }
      table.cards > tbody > tr > td[data-label]::before { content: attr(data-label); color: var(--muted); font: 500 12px/1.6 system-ui, sans-serif; text-align: left; flex: none; }
      table.cards > tbody > tr > td[data-label]:first-child { display: block; text-align: left; font-weight: 600; }
      table.cards > tbody > tr > td[data-label]:first-child::before { content: none; }
      table.cards > tbody > tr > td:empty { display: none; }
    }
    .nav { display: flex; align-items: center; gap: 4px; flex-wrap: wrap; font: 500 13px/1.4 system-ui, -apple-system, "Segoe UI", sans-serif; }
    .nav .brand { font-weight: 700; font-size: 14.5px; margin-right: 12px; color: inherit; text-decoration: none; display: inline-flex; align-items: center; gap: 8px; }
    .nav a.link, .nav button, .nav a.btn { display: inline-flex; align-items: center; gap: 6px; }
    .ico { flex: none; vertical-align: -3px; }
    .pbadge { display: inline-flex; align-items: center; justify-content: center; border-radius: 6px; color: #fff; font-weight: 700;
              font-family: system-ui, sans-serif; letter-spacing: -.02em; flex: none; vertical-align: middle; }
    .pbadge.plogo { background: #fff; box-shadow: inset 0 0 0 1px rgba(0,0,0,.08); box-sizing: border-box; }
    .pbadge.plogo img { display: block; object-fit: contain; }
    .nav a.link { color: inherit; opacity: .72; text-decoration: none; padding: 5px 10px; border-radius: 6px; }
    .nav a.link:hover { opacity: 1; background: rgba(127,127,127,.14); }
    .nav a.link.active { opacity: 1; background: rgba(127,127,127,.2); }
    .nav .links { display: flex; align-items: center; gap: 4px; flex: 1; min-width: 0; }
    .nav a.link, .nav button, .nav a.btn { white-space: nowrap; }
    .nav .me { color: inherit; text-decoration: none; opacity: .8; margin-right: 6px; max-width: 260px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .nav button, .nav a.btn { font: inherit; font-size: 12.5px; padding: 4px 11px; border-radius: 6px; border: 1px solid rgba(127,127,127,.35);
                              background: transparent; color: inherit; cursor: pointer; text-decoration: none; }
    .nav a.me:hover { opacity: 1; text-decoration: underline; }
    @media (max-width: 700px) {
      .topnav.nav { padding: 8px 14px 0; }
      .nav .brand { flex: 1; margin-right: 0; }
      .nav .links { order: 3; flex: 1 0 100%; overflow-x: auto; scrollbar-width: none; margin-top: 4px; }
      .nav .links .ico { display: none; }
      .nav .links a.link { padding: 8px 10px; border-radius: 0; background: none; border-bottom: 2px solid transparent; }
      .nav .links a.link.active { border-bottom-color: currentColor; }
      .nav .me span { display: none; }
      .nav .me { padding: 6px; }
    }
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
    const links = document.createElement("div"); links.className = "links";
    const items = [brand, links];
    if (session?.logged_in) links.append(link("/dashboard", "Dashboard", current, "dashboard"), link("/keys", "API keys", current, "keys"), link("/providers", "Provider keys", current, "providers"));
    links.append(link("/logs", "Logs", current, "logs"));
    if (!session) { nav.replaceChildren(...items); return null; } // session check failed (network error): public page only
    if (session.admin) links.append(link("/admin", "Admin", current, "admin"));
    if (session.logged_in) {
      const me = document.createElement("a"); me.className = "me"; me.href = "/dashboard#account"; me.title = "Account settings (" + session.email + ")"; me.setAttribute("aria-label", me.title);
      const mail = document.createElement("span"); mail.textContent = " " + session.email;
      me.innerHTML = window.icon("user", 14); me.append(mail);
      const out = document.createElement("button"); window.withIcon(out, "logout", "Log out");
      out.onclick = async () => {
        await fetch("/auth/logout", { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" }, body: "{}" }).catch(() => {});
        location.href = "/login";
      };
      items.push(me, out);
    } else {
      const login = document.createElement("a"); login.className = "btn"; login.href = "/login"; window.withIcon(login, "login", "Log in");
      items.push(login);
      if (!session.admin) { // an admin without an account came in with the master key
        const signup = document.createElement("a"); signup.className = "btn primary"; signup.href = "/signup"; signup.textContent = "Sign up";
        items.push(signup);
      }
    }
    nav.replaceChildren(...items);
    const active = links.querySelector(".active"); // narrow screens: the links scroll sideways
    if (active) links.scrollLeft = active.offsetLeft - links.offsetLeft - 40;
    return session;
  };
})();
