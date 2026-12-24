// Navigation bar shared by every page (served at /logs/nav.js by the Docker proxy and the Worker).
// Usage: <nav id="nav" data-current="logs"></nav> then renderNav().
// The Worker answers /api/session (who is logged in); the Docker proxy has no accounts and answers 404.
(function () {
  const css = `
    .nav { display: flex; align-items: center; gap: 4px; flex-wrap: wrap; font: 500 13px/1.4 system-ui, -apple-system, "Segoe UI", sans-serif; }
    .nav .brand { font-weight: 700; margin-right: 12px; color: inherit; text-decoration: none; }
    .nav a.link { color: inherit; opacity: .72; text-decoration: none; padding: 5px 10px; border-radius: 6px; }
    .nav a.link:hover { opacity: 1; background: rgba(127,127,127,.14); }
    .nav a.link.active { opacity: 1; background: rgba(127,127,127,.2); }
    .nav .spacer { flex: 1; }
    .nav .me { opacity: .7; margin-right: 6px; max-width: 260px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .nav button, .nav a.btn { font: inherit; font-size: 12.5px; padding: 4px 11px; border-radius: 6px; border: 1px solid rgba(127,127,127,.35);
                              background: transparent; color: inherit; cursor: pointer; text-decoration: none; }
    .nav a.btn.primary { background: #2f5fa8; border-color: #2f5fa8; color: #fff; }
    @media (prefers-color-scheme: dark) { .nav a.btn.primary { background: #8fb2ee; border-color: #8fb2ee; color: #10203a; } }`;

  function link(href, text, current, key) {
    const a = document.createElement("a");
    a.href = href; a.textContent = text; a.className = "link" + (current === key ? " active" : "");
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
    brand.className = "brand"; brand.href = "/"; brand.textContent = "LLM proxy";
    const items = [brand];
    if (!session) {
      // Docker proxy: no accounts, just the two admin pages.
      items.push(link("/logs", "Logs", current, "logs"), link("/dashboard", "Dashboard", current, "admin"));
      nav.replaceChildren(...items);
      return null;
    }
    items.push(link("/logs", "Logs", current, "logs"));
    if (session.logged_in) items.push(link("/dashboard", "Dashboard", current, "dashboard"), link("/keys", "API keys", current, "keys"));
    if (session.admin) items.push(link("/admin", "Admin", current, "admin"));
    const spacer = document.createElement("span"); spacer.className = "spacer"; items.push(spacer);
    if (session.logged_in) {
      const me = document.createElement("span"); me.className = "me"; me.textContent = session.email; me.title = session.email;
      const out = document.createElement("button"); out.textContent = "Log out";
      out.onclick = async () => {
        await fetch("/auth/logout", { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" }, body: "{}" }).catch(() => {});
        location.href = "/login";
      };
      items.push(me, out);
    } else {
      const login = document.createElement("a"); login.className = "btn"; login.href = "/login"; login.textContent = "Log in";
      const signup = document.createElement("a"); signup.className = "btn primary"; signup.href = "/signup"; signup.textContent = "Sign up";
      items.push(login, signup);
    }
    nav.replaceChildren(...items);
    return session;
  };
})();
