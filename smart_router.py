"""Routing for every request: provider order, skipping providers that are out of credits, and a
clear "credit limit" error when none are left.

- model "auto-chat": order picked from the request's input size (small -> fastest, large -> big
  context window; Groq skipped for large requests: its free tier allows 8,000 tokens/minute).
- model picked by name (gemini, groq-chat, ...): that provider first, then the rest in DEFAULT_ORDER.
- A provider that answers "no credits" (402) or "limit reached" (429) is remembered and left out
  of the order until it should have quota again, so requests go straight to one that has some.
- When every provider in the order is out of credits or rate-limited, the client gets one
  429 "Credit limit reached" error naming each provider and when it resets.
"""

import json
import re
import time
import types
from datetime import datetime

import litellm
from fastapi import HTTPException
from litellm.integrations.custom_logger import CustomLogger

import log_store

DEFAULT_ORDER = ["gemini", "groq-chat", "openrouter-chat", "ollama"]

# Names used before 2026-12-24 still work (existing flows keep running); only the new ones are listed.
OLD_NAMES = {"auto": "auto-chat", "groq": "groq-chat", "openrouter": "openrouter-chat"}

SMALL_MAX_TOKENS = 1_000   # input tokens up to this -> small tier
MEDIUM_MAX_TOKENS = 6_000  # up to this -> medium tier; above -> large tier
TIERS = {
    "small": ["groq-chat", "gemini", "openrouter-chat", "ollama"],
    "medium": ["gemini", "groq-chat", "openrouter-chat", "ollama"],
    "large": ["gemini", "ollama", "openrouter-chat"],
}

# How long a provider is left out after each kind of failure, when it gives no reset time.
SKIP_SECONDS = {"no_credits": 30 * 60, "daily_limit": 60 * 60, "rate_limit": 60}
REASON_TEXT = {"no_credits": "no credits left", "daily_limit": "daily limit reached", "rate_limit": "rate limit reached"}
CREDIT_REASONS = set(REASON_TEXT)

# provider -> {"reason", "until", "detail"}; the proxy is one process, so this is shared by all requests.
EXHAUSTED: dict[str, dict] = {}

# Largest request (input + requested output tokens) each provider's model accepts.
# Groq: its free tier allows 8,000 tokens per minute, so one request can't be bigger than that.
CONTEXT_TOKENS = {"gemini": 1_000_000, "groq-chat": 8_000, "openrouter-chat": 262_144, "ollama": 131_072}

# Embeddings ("embed"): vector size when the client asks for none; 1536 = OpenAI ada-002's, fits pgvector indexes (max 2000).
EMBED_DEFAULT_DIMENSIONS = 1536

# Remaining quota a provider reported in its x-ratelimit-* headers (Groq sends them on every answer):
# provider -> {"requests", "requests_reset_at", "tokens", "tokens_reset_at"}
QUOTA: dict[str, dict] = {}

STATE_FILE = "/tmp/llm-state.json"  # read by ./status.sh


def _log(line: str) -> None:
    # Lines start with their event: ROUTE, SKIP, OUT, BACK, LIMIT (see the /logs page filters).
    level = line.split(None, 1)[0] if line.strip() else "INFO"
    provider = None
    m = re.match(r"(?:OUT|BACK)\s+([\w-]+)", line)
    if m:
        provider = m.group(1).rstrip(":")
    log_store.emit(level, line, provider=provider)


def _human(seconds: float) -> str:
    seconds = max(0, int(seconds))
    if seconds < 90:
        return f"{seconds}s"
    if seconds < 90 * 60:
        return f"{round(seconds / 60)} min"
    return f"{seconds / 3600:.1f} h"


def _retry_after_seconds(exc, message: str) -> float | None:
    """Reset time the provider gave: Retry-After header, or 'retry in 34.5s' / 'try again in 7m12.5s' text."""
    response = getattr(exc, "response", None)
    headers = getattr(response, "headers", None) or {}
    try:
        value = headers.get("retry-after")
        if value:
            return float(value)
    except (TypeError, ValueError, AttributeError):
        pass
    m = re.search(r"(?:retry|try again) in ((?:\d+h)?(?:\d+m(?!s))?(?:[\d.]+s)?)", message, re.I)
    if m and m.group(1):
        parts = {unit: value for value, unit in re.findall(r"([\d.]+)([hms])", m.group(1))}
        return float(parts.get("h", 0)) * 3600 + float(parts.get("m", 0)) * 60 + float(parts.get("s", 0))
    m = re.search(r'"retryDelay":\s*"([\d.]+)s"', message)
    return float(m.group(1)) if m else None


def classify(status: int | None, message: str) -> str:
    text = message.lower()
    if status == 413 or re.search(r"request too large|too large for model|context.length|maximum context", text):
        return "too_large"  # about this request, not the provider's quota
    limited = status == 429 or "rate limit" in text or "ratelimit" in text or "quota" in text or "resource_exhausted" in text
    if status == 402 or (not limited and ("credit" in text or "insufficient_quota" in text or "subscribe" in text)):
        return "no_credits"
    if limited:
        return "daily_limit" if re.search(r"per[ _-]?day|daily|\brpd\b|\btpd\b", text) else "rate_limit"
    if status in (401, 403):
        return "invalid_key"
    if status == 413 or "too large" in text or "context length" in text:
        return "too_large"
    return "error"


def _duration_seconds(text) -> float | None:
    """'134ms', '7.66s', '3h36m0s', '1m30s' -> seconds."""
    if text is None:
        return None
    text = str(text).strip()
    if re.fullmatch(r"[\d.]+", text):
        return float(text)
    total, found = 0.0, False
    for value, unit in re.findall(r"([\d.]+)(ms|h|m|s)", text):
        total += float(value) * {"ms": 0.001, "h": 3600, "m": 60, "s": 1}[unit]
        found = True
    return total if found else None


def save_state() -> None:
    try:
        with open(STATE_FILE, "w") as f:
            json.dump({"time": time.time(), "exhausted": EXHAUSTED, "quota": QUOTA}, f)
    except OSError:
        pass


def record_quota(provider: str, headers: dict) -> None:
    """Remember the remaining requests/tokens a provider reported, from its x-ratelimit-* headers."""
    h = {str(k).lower().removeprefix("llm_provider-"): v for k, v in (headers or {}).items()}
    if "x-ratelimit-remaining-requests" not in h and "x-ratelimit-remaining-tokens" not in h:
        return
    now = time.time()
    q = QUOTA.setdefault(provider, {})
    for kind in ("requests", "tokens"):
        try:
            remaining = int(float(h[f"x-ratelimit-remaining-{kind}"]))
        except (KeyError, TypeError, ValueError):
            continue
        q[kind] = remaining
        q[f"{kind}_reset_at"] = now + (_duration_seconds(h.get(f"x-ratelimit-reset-{kind}")) or 60)
    if q.get("requests") == 0:
        wait = q["requests_reset_at"] - now
        EXHAUSTED[provider] = {"reason": "daily_limit", "until": q["requests_reset_at"], "detail": "no requests left (x-ratelimit headers)"}
        _log(f"OUT   {provider}: request quota used up, skipping it for {_human(wait)}")
    save_state()


def quota_blocks(provider: str, needed_tokens: int) -> str | None:
    """Reason to skip a provider for this request because its reported quota is too low, or None."""
    q = QUOTA.get(provider)
    now = time.time()
    if not q:
        return None
    if q.get("tokens") is not None and now < q.get("tokens_reset_at", 0) and needed_tokens > q["tokens"]:
        return f"only {q['tokens']} tokens left this minute, request needs ~{needed_tokens}"
    return None


def available(provider: str) -> bool:
    entry = EXHAUSTED.get(provider)
    if entry and entry["until"] <= time.time():
        EXHAUSTED.pop(provider, None)
        _log(f"BACK  {provider} may have quota again, trying it again")
        save_state()
        return True
    return entry is None


def credit_error(chain: list[str]) -> HTTPException:
    now = time.time()
    parts = []
    for p in chain:
        e = EXHAUSTED.get(p)
        if e:
            parts.append(f"{p}: {REASON_TEXT[e['reason']]} (try again in {_human(e['until'] - now)})")
        else:
            parts.append(f"{p}: unavailable")
    soonest = min((EXHAUSTED[p]["until"] for p in chain if p in EXHAUSTED), default=now + 60)
    message = (
        "Credit limit reached on all providers. " + "; ".join(parts) + ". "
        f"Try again in {_human(soonest - now)}, or add credits / another provider key."
    )
    _log(f"LIMIT all providers out of credits: {'; '.join(parts)}")
    return HTTPException(
        status_code=429,
        detail={"error": {"message": message, "type": "credit_limit_exceeded", "code": "credit_limit"}},
        headers={"Retry-After": str(max(1, int(soonest - now))), "x-should-retry": "false"},
    )


def estimate_input_tokens(data: dict) -> int:
    try:
        return litellm.token_counter(model="gpt-4o", messages=data.get("messages") or [], tools=data.get("tools"))
    except Exception:
        return len(str(data.get("messages") or "")) // 4


class SmartRouter(CustomLogger):
    async def async_pre_call_hook(self, user_api_key_dict, cache, data, call_type):
        if not isinstance(data, dict):
            return data
        if call_type in ("embeddings", "aembedding") and data.get("model") == "embed":
            data.setdefault("dimensions", EMBED_DEFAULT_DIMENSIONS)
            return data
        if call_type not in ("completion", "acompletion", "text_completion", "atext_completion"):
            return data
        model = OLD_NAMES.get(data.get("model"), data.get("model"))
        if model not in DEFAULT_ORDER and model != "auto-chat":
            return data
        tokens = estimate_input_tokens(data)
        needed = tokens + int(data.get("max_tokens") or data.get("max_completion_tokens") or 0)
        if model == "auto-chat":
            tier = "small" if tokens <= SMALL_MAX_TOKENS else "medium" if tokens <= MEDIUM_MAX_TOKENS else "large"
            chain = TIERS[tier]
            _log(f"ROUTE auto-chat  tier={tier}  input~{tokens} tokens  order={' > '.join(chain)}")
        else:
            chain = [model] + [p for p in DEFAULT_ORDER if p != model]

        usable, skipped, too_large = [], [], []
        for p in chain:
            if not available(p):
                skipped.append(f"{p} ({REASON_TEXT[EXHAUSTED[p]['reason']]})")
            elif needed > CONTEXT_TOKENS.get(p, 10**9):
                too_large.append(p)
                skipped.append(f"{p} (request ~{needed} tokens > its {CONTEXT_TOKENS[p]} limit)")
            elif (why := quota_blocks(p, needed)):
                skipped.append(f"{p} ({why})")
            else:
                usable.append(p)
        if skipped:
            _log(f"SKIP  {', '.join(skipped)}")
        if not usable:
            if len(too_large) == len(chain):
                raise HTTPException(status_code=413, detail={"error": {
                    "message": f"Request too large for every provider (~{needed} tokens). Shorten the prompt or chat history.",
                    "type": "request_too_large", "code": "context_length_exceeded"}}, headers={"x-should-retry": "false"})
            raise credit_error([p for p in chain if p not in too_large])
        data["model"] = usable[0]
        data["fallbacks"] = usable[1:]  # request-level fallbacks replace the config's for this call
        data.setdefault("metadata", {})["llm_chain"] = [p for p in chain if p not in too_large]
        return data

    async def async_log_success_event(self, kwargs, response_obj, start_time, end_time):
        slo = kwargs.get("standard_logging_object") or {}
        provider = slo.get("model_group")
        if provider in DEFAULT_ORDER:
            hidden = getattr(response_obj, "_hidden_params", None) or {}
            headers = (slo.get("hidden_params") or {}).get("additional_headers") or hidden.get("additional_headers") or {}
            record_quota(provider, headers)

    def _mark(self, provider: str, status, message: str, exc=None, default_reason: str | None = None) -> str:
        reason = classify(status, message)
        if reason not in CREDIT_REASONS:
            if not default_reason:
                return reason
            reason = default_reason
        wait = _retry_after_seconds(exc, message)
        until = time.time() + (wait if wait else SKIP_SECONDS[reason])
        if EXHAUSTED.get(provider, {}).get("until", 0) < until:
            EXHAUSTED[provider] = {"reason": reason, "until": until, "detail": message[:200]}
            _log(f"OUT   {provider}: {REASON_TEXT[reason]}, skipping it for {_human(until - time.time())}")
            save_state()
        return reason

    async def async_log_failure_event(self, kwargs, response_obj, start_time, end_time):
        # LiteLLM reports only the first failed attempt of a request here; the fallbacks' errors
        # arrive together in the final error (see async_post_call_failure_hook).
        slo = kwargs.get("standard_logging_object") or {}
        provider = slo.get("model_group")
        if provider in DEFAULT_ORDER:
            exc = kwargs.get("exception")
            self._mark(provider, getattr(exc, "status_code", None), " ".join(str(slo.get("error_str") or exc or "").split()), exc)

    async def async_post_call_failure_hook(self, request_data, original_exception, user_api_key_dict, traceback_str=None):
        data = request_data or {}
        chain = (data.get("metadata") or {}).get("llm_chain")
        if not chain:
            return None
        tried = [data.get("model")] + list(data.get("fallbacks") or [])
        tried = [p for p in tried if p in DEFAULT_ORDER]
        message = " ".join(str(original_exception).split())
        status = getattr(original_exception, "status_code", None)
        # The final error holds the first provider's error, then "Fallback to ... also failed: <error>",
        # where that second error is the first fallback's. LiteLLM tags provider errors
        # (GeminiException, GroqException, ...); without a tag, go by position.
        first_msg, _, second_msg = message.partition(" also failed: ")
        def owner(text: str, default: str | None) -> str | None:
            for tag, provider in (("geminiexception", "gemini"), ("groqexception", "groq-chat"), ("openrouterexception", "openrouter-chat")):
                if tag in text.lower():
                    return provider
            return default
        named = []
        for text, default, st, exc in ((first_msg, tried[0] if tried else None, None, None),
                                       (second_msg, tried[1] if len(tried) > 1 else None, status, original_exception)):
            p = owner(text, default) if text else None
            if p in tried:
                named.append((p, self._mark(p, st, text, exc)))
        # No message survives for the other providers; when the named ones were all out of credits,
        # treat the rest as limited too (for a short while only).
        if named and all(reason in CREDIT_REASONS for _, reason in named):
            for p in tried:
                if p not in dict(named):
                    self._mark(p, None, "", default_reason="rate_limit")
        if all(not available(p) for p in chain):
            return credit_error(chain)
        return None


proxy_handler_instance = SmartRouter()
# The /logs status shows this live state (LiteLLM loads this file itself, so log_store can't import it).
log_store.router_state = types.SimpleNamespace(
    DEFAULT_ORDER=DEFAULT_ORDER, TIERS=TIERS, EXHAUSTED=EXHAUSTED, QUOTA=QUOTA, REASON_TEXT=REASON_TEXT
)
