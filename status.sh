#!/bin/sh
# Which providers are available now, which are out of credits and when they reset.
docker exec llm-proxy cat /tmp/llm-state.json 2>/dev/null > /tmp/llm-proxy-state.$$ || echo '{}' > /tmp/llm-proxy-state.$$
python3 -I - /tmp/llm-proxy-state.$$ <<'EOF'
import json, sys, time
try:
    s = json.load(open(sys.argv[1]))
except Exception:
    s = {}
exhausted, quota, now = s.get("exhausted", {}), s.get("quota", {}), time.time()

def human(x):
    return f"{int(x)}s" if x < 90 else f"{round(x / 60)} min" if x < 5400 else f"{x / 3600:.1f} h"

for p in ("gemini", "groq-chat", "openrouter-chat", "ollama"):
    e, q = exhausted.get(p), quota.get(p, {})
    if e and e["until"] > now:
        state = f"OUT ({e['reason'].replace('_', ' ')}, back in {human(e['until'] - now)})"
    else:
        state = "ok"
    left = "".join(f"  {k} left: {q[k]}" for k in ("requests", "tokens") if k in q and q.get(f"{k}_reset_at", 0) > now)
    print(f"{p:<16} {state}{left}")
EOF
rm -f /tmp/llm-proxy-state.$$
