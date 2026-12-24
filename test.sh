#!/bin/sh
# Usage: ./test.sh [model]   (default: gemini = start of the chain)
cd "$(dirname "$0")"; . ./.env
curl -s -D - http://localhost:4000/v1/chat/completions \
  -H "Authorization: Bearer $LITELLM_MASTER_KEY" -H "Content-Type: application/json" \
  -d "{\"model\":\"${1:-gemini}\",\"max_tokens\":50,\"messages\":[{\"role\":\"user\",\"content\":\"Say hi in 3 words\"}]}" \
  | grep -iE '^x-litellm-model-group|^x-litellm-attempted-fallbacks|"model"|"content"|"message"|^HTTP'
echo
