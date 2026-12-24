"""Log lines for the local proxy: printed for ./logs.sh and stored for the /logs page.

- emit(): prints "[llm-request] HH:MM:SS <message>" (docker logs) and stores the line in SQLite
  (/app/data/logs.db, in the llm-proxy-data Docker volume; kept LOG_RETENTION_DAYS days).
- register_routes(): adds /logs (terminal view) and /dashboard (pages/*.html, shared with the Cloudflare Worker)
  and /logs/api/{rows,summary,status} to the LiteLLM proxy's own web server on :4000.
  Login: any username, password = LITELLM_MASTER_KEY (browser prompt), or a Bearer token.
"""

import base64
import hmac
import os
import sqlite3
import threading
import time
from datetime import datetime

DB_PATH = os.environ.get("LOGS_DB_PATH", "/app/data/logs.db")
PAGES_DIR = os.environ.get("LOGS_PAGES_DIR", "/app/pages")
LOG_RETENTION_DAYS = 3

_lock = threading.Lock()
_conn = None
_writes = 0


def _db():
    global _conn
    if _conn is None:
        os.makedirs(os.path.dirname(DB_PATH), exist_ok=True)
        _conn = sqlite3.connect(DB_PATH, check_same_thread=False)
        _conn.row_factory = sqlite3.Row
        _conn.execute(
            """CREATE TABLE IF NOT EXISTS logs (
                 id INTEGER PRIMARY KEY AUTOINCREMENT,
                 ts INTEGER NOT NULL, level TEXT NOT NULL, provider TEXT, model TEXT,
                 seconds REAL, tokens_in INTEGER, tokens_out INTEGER, message TEXT NOT NULL)"""
        )
        _conn.execute("CREATE INDEX IF NOT EXISTS logs_ts ON logs (ts)")
        _conn.commit()
    return _conn


def emit(level: str, message: str, provider=None, model=None, seconds=None, tokens_in=None, tokens_out=None) -> None:
    print(f"[llm-request] {datetime.now():%H:%M:%S} {message}", flush=True)
    global _writes
    try:
        with _lock:
            db = _db()
            db.execute(
                "INSERT INTO logs (ts, level, provider, model, seconds, tokens_in, tokens_out, message) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                (int(time.time() * 1000), level, provider, model, seconds, tokens_in, tokens_out, message),
            )
            _writes += 1
            if _writes % 200 == 0:
                db.execute("DELETE FROM logs WHERE ts < ?", (int((time.time() - LOG_RETENTION_DAYS * 86400) * 1000),))
            db.commit()
    except Exception as e:  # logging must never break a request
        print(f"[llm-request] could not store log line: {e}", flush=True)


def _rows(after: int, limit: int) -> list[dict]:
    with _lock:
        cur = _db().execute(
            "SELECT id, ts, level, provider, model, seconds, tokens_in, tokens_out, message FROM logs WHERE id > ? ORDER BY id DESC LIMIT ?",
            (after, limit),
        )
        return [dict(r) for r in cur.fetchall()]


def _summary() -> list[dict]:
    with _lock:
        cur = _db().execute(
            """SELECT provider,
                      SUM(level = 'OK') AS ok, SUM(level = 'FAIL') AS failed,
                      SUM(COALESCE(tokens_in, 0)) AS tokens_in, SUM(COALESCE(tokens_out, 0)) AS tokens_out,
                      AVG(CASE WHEN level = 'OK' THEN seconds END) AS avg_seconds
                 FROM logs WHERE ts > ? AND level IN ('OK', 'FAIL') AND provider IS NOT NULL
                GROUP BY provider ORDER BY ok DESC""",
            (int((time.time() - 86400) * 1000),),
        )
        return [dict(r) for r in cur.fetchall()]


def _hourly(offset_minutes: int) -> list[dict]:
    """Answered/failed attempts and tokens per hour for the last 24 hours. Hours start on the
    viewer's local clock (offset_minutes = their UTC offset), so +5:30 zones line up too."""
    off = int(offset_minutes) * 60_000
    with _lock:
        cur = _db().execute(
            """SELECT CAST((ts + ?) / 3600000 AS INTEGER) * 3600000 - ? AS hour,
                      SUM(level = 'OK') AS ok, SUM(level = 'FAIL') AS failed,
                      SUM(COALESCE(tokens_in, 0) + COALESCE(tokens_out, 0)) AS tokens
                 FROM logs WHERE ts > ? AND level IN ('OK', 'FAIL')
                GROUP BY hour ORDER BY hour""",
            (off, off, int((time.time() - 86400) * 1000)),
        )
        return [dict(r) for r in cur.fetchall()]


def _human(seconds: float) -> str:
    seconds = max(0, int(seconds))
    return f"{seconds}s" if seconds < 90 else f"{round(seconds / 60)} min" if seconds < 5400 else f"{seconds / 3600:.1f} h"


# The routing module whose live state (EXHAUSTED, QUOTA, ...) the status shows. smart_router sets it
# on load: LiteLLM loads callback files itself, so a plain `import smart_router` here could be a second,
# empty copy.
router_state = None


def _status() -> dict:
    smart_router = router_state
    if smart_router is None:
        import smart_router

    models, keys = {}, {}
    try:
        from litellm.proxy.proxy_server import llm_router

        for entry in llm_router.model_list if llm_router else []:
            params = entry.get("litellm_params") or {}
            models[entry.get("model_name")] = str(params.get("model", "")).split("/", 1)[-1]
            keys[entry.get("model_name")] = bool(params.get("api_key"))
    except Exception:
        pass
    now = time.time()
    providers = {}
    for name in smart_router.DEFAULT_ORDER:
        e = smart_router.EXHAUSTED.get(name)
        q = smart_router.QUOTA.get(name, {})
        out = bool(e and e["until"] > now)
        info = {"model": models.get(name, "?"), "key_set": keys.get(name, True), "available": not out}
        if out:
            info.update(reason=smart_router.REASON_TEXT[e["reason"]], back_in=_human(e["until"] - now))
        if q.get("requests") is not None and now < q.get("requests_reset_at", 0):
            info["requests_left"] = q["requests"]
        if q.get("tokens") is not None and now < q.get("tokens_reset_at", 0):
            info["tokens_left_this_minute"] = q["tokens"]
        providers[name] = info
    return {"proxy": "Local Docker proxy", "providers": providers, "default_order": smart_router.DEFAULT_ORDER, "auto_tiers": smart_router.TIERS}


def _authorized(header: str) -> bool:
    expected = os.environ.get("LITELLM_MASTER_KEY") or ""
    if not expected or not header:
        return False
    if header.lower().startswith("bearer "):
        given = header[7:].strip()
    elif header.lower().startswith("basic "):
        try:
            given = base64.b64decode(header[6:].strip()).decode("utf-8", "replace").split(":", 1)[-1]
        except Exception:
            return False
    else:
        return False
    return hmac.compare_digest(given.encode(), expected.encode())


_registered = False


def register_routes() -> None:
    """Add the /logs routes to LiteLLM's FastAPI app (ahead of its own routes). Safe to call twice."""
    global _registered
    if _registered:
        return
    try:
        from fastapi import Request
        from fastapi.responses import HTMLResponse, JSONResponse, PlainTextResponse, Response
        from litellm.proxy.proxy_server import app
    except Exception as e:
        print(f"[llm-request] /logs page not available: {e}", flush=True)
        return

    no_store = {"Cache-Control": "no-store"}

    def guard(request: Request):
        if _authorized(request.headers.get("authorization", "")):
            return None
        return PlainTextResponse(
            "Log in with any username and your proxy master key (LITELLM_MASTER_KEY) as the password.",
            status_code=401,
            headers={"WWW-Authenticate": 'Basic realm="llm-proxy logs", charset="UTF-8"'},
        )

    def page(name: str):
        async def handler(request: Request):
            if (denied := guard(request)) is not None:
                return denied
            path = os.path.join(PAGES_DIR, name)
            try:
                with open(path, encoding="utf-8") as f:
                    return HTMLResponse(f.read(), headers=no_store)
            except OSError:
                return PlainTextResponse(f"{path} is missing: mount the pages folder (see run.sh).", status_code=500)

        return handler

    def script(name: str):
        async def handler(request: Request):
            if (denied := guard(request)) is not None:
                return denied
            try:
                with open(os.path.join(PAGES_DIR, name), encoding="utf-8") as f:
                    return Response(f.read(), media_type="text/javascript", headers=no_store)
            except OSError:
                return PlainTextResponse(f"{name} is missing: mount the pages folder (see run.sh).", status_code=500)

        return handler

    async def rows(request: Request, after: int = 0, limit: int = 300):
        if (denied := guard(request)) is not None:
            return denied
        return JSONResponse({"rows": _rows(max(0, after), max(1, min(500, limit)))}, headers=no_store)

    async def summary(request: Request):
        if (denied := guard(request)) is not None:
            return denied
        return JSONResponse({"rows": _summary()}, headers=no_store)

    async def hourly(request: Request, offset: int = 0):
        if (denied := guard(request)) is not None:
            return denied
        return JSONResponse({"rows": _hourly(max(-840, min(840, offset)))}, headers=no_store)

    async def status(request: Request):
        if (denied := guard(request)) is not None:
            return denied
        return JSONResponse(_status(), headers=no_store)

    before = len(app.router.routes)
    routes = (
        ("/logs", page("logs.html")),
        ("/dashboard", page("dashboard.html")),
        ("/logs/friendly.js", script("friendly.js")),
        ("/logs/nav.js", script("nav.js")),
        ("/logs/api/rows", rows),
        ("/logs/api/summary", summary),
        ("/logs/api/hourly", hourly),
        ("/logs/api/status", status),
    )
    for path, fn in routes:
        app.add_api_route(path, fn, methods=["GET"], include_in_schema=False)
    # Move the new routes to the front so no catch-all route of the proxy answers them first.
    added = app.router.routes[before:]
    del app.router.routes[before:]
    app.router.routes[0:0] = added
    _registered = True
    print("[llm-request] /logs and /dashboard ready (login: any username, password = LITELLM_MASTER_KEY)", flush=True)
