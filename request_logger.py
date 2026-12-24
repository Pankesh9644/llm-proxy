"""One log line per LLM attempt: which provider/model actually ran, tokens, latency, and
the error when an attempt failed (a FAIL line followed by an OK line for another group is a
fallback). Printed for ./logs.sh and stored for the /logs page (log_store.py).
"""

from litellm.integrations.custom_logger import CustomLogger

import log_store


def _get(d, *keys, default=None):
    for k in keys:
        if not isinstance(d, dict):
            return default
        d = d.get(k)
    return default if d is None else d


class RequestLogger(CustomLogger):
    def _write(self, line: str, record: dict) -> None:
        log_store.emit(
            record["status"], line, provider=record["group"], model=record["model"], seconds=record["seconds"],
            tokens_in=record["prompt_tokens"], tokens_out=record["completion_tokens"],
        )

    def _record(self, kwargs, start_time, end_time, ok: bool, error: str = "") -> None:
        slo = kwargs.get("standard_logging_object") or {}
        meta = _get(kwargs, "litellm_params", "metadata", default={}) or {}
        group = slo.get("model_group") or meta.get("model_group") or "?"
        provider = slo.get("custom_llm_provider") or _get(kwargs, "litellm_params", "custom_llm_provider") or "?"
        model = slo.get("model") or kwargs.get("model") or "?"
        if provider != "?" and not str(model).startswith(f"{provider}/"):
            model = f"{provider}/{model}"
        seconds = (end_time - start_time).total_seconds() if start_time and end_time else None
        record = {
            "status": "OK" if ok else "FAIL",
            "group": group,
            "model": model,
            "stream": bool(kwargs.get("stream")),
            "prompt_tokens": slo.get("prompt_tokens"),
            "completion_tokens": slo.get("completion_tokens"),
            "total_tokens": slo.get("total_tokens"),
            "seconds": round(seconds, 2) if seconds is not None else None,
        }
        if error:
            record["error"] = error[:300]
        line = f"{record['status']:<4} group={group:<10} model={model}"
        if ok:
            line += f"  tokens={record['prompt_tokens']}+{record['completion_tokens']}={record['total_tokens']}"
        line += f"  {record['seconds']}s" + ("  stream" if record["stream"] else "")
        if error:
            line += f"  error={record['error'][:160]}"
        self._write(line, record)

    async def async_log_success_event(self, kwargs, response_obj, start_time, end_time):
        self._record(kwargs, start_time, end_time, ok=True)

    async def async_log_failure_event(self, kwargs, response_obj, start_time, end_time):
        exc = kwargs.get("exception")
        err = (_get(kwargs, "standard_logging_object", "error_str") or (f"{type(exc).__name__}: {exc}" if exc else "unknown error"))
        self._record(kwargs, start_time, end_time, ok=False, error=" ".join(str(err).split()))


proxy_handler_instance = RequestLogger()
log_store.register_routes()
