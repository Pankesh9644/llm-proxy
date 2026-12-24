#!/bin/sh
# Start (or restart) the proxy on :4000 (logs: http://localhost:4000/logs, dashboard: http://localhost:4000/dashboard)
cd "$(dirname "$0")"
docker rm -f llm-proxy >/dev/null 2>&1
# The log database lives in the llm-proxy-data volume; the proxy runs as user 65532 (nonroot), so it must own it.
docker run --rm --user root --entrypoint sh -v llm-proxy-data:/app/data ghcr.io/berriai/litellm:main-latest \
  -c 'chown 65532:65532 /app/data' >/dev/null
docker run -d --name llm-proxy --restart unless-stopped -p 4000:4000 --env-file .env \
  -v "$PWD/config.yaml:/app/config.yaml:ro" \
  -v "$PWD/request_logger.py:/app/request_logger.py:ro" \
  -v "$PWD/smart_router.py:/app/smart_router.py:ro" \
  -v "$PWD/log_store.py:/app/log_store.py:ro" \
  -v "$PWD/pages:/app/pages:ro" \
  -v llm-proxy-data:/app/data \
  ghcr.io/berriai/litellm:main-latest --config /app/config.yaml
