#!/bin/sh
# Follow which provider/model handles each request (one line per attempt). Same in the browser: http://localhost:4000/logs
docker logs -f --tail 50 llm-proxy 2>&1 | grep --line-buffered '\[llm-request\]'
