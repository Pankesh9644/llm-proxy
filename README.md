# llm-proxy

An OpenAI-compatible endpoint that sends each request to a free LLM provider and fails over to the next one when a provider is out of quota. Point any OpenAI client at it and you get one URL, one key and four free tiers behind them.

| Order | Provider | Model |
|---|---|---|
| 1 | Google Gemini | `gemini-3.5-flash-lite` |
| 2 | Groq | `qwen/qwen3.8-27b` |
| 3 | OpenRouter | `liquid/lfm-3-1.7b:free` |
| 4 | Ollama Cloud | `gpt-oss:20b` |

Embeddings use Gemini's `gemini-embedding-2` (1536 dimensions by default).

The same proxy comes in two forms:

- **Local Docker** (`./`), a [LiteLLM](https://github.com/BerriAI/litellm) proxy on `http://localhost:4000`.
- **Cloudflare Worker** (`cloudflare-worker/`), which runs on the free Workers plan and needs no server.

## What it does

- **Fallback.** If a provider fails or is out of quota, the request moves to the next one. The response header says which provider answered: `x-llm-provider` on the Worker, `x-litellm-model-group` on Docker.
- **Pick a provider, keep the fallback.** Asking for `groq-chat` tries Groq first, then the rest of the chain.
- **Routing by size (`auto-chat`).** Small requests go to Groq first, medium ones to Gemini, and large ones to providers with big context windows.
- **Skips providers that can't take the request.** A provider that runs out of credits, or hits a daily or per-minute limit, is skipped until it resets. A request larger than a provider's limit skips that provider. Groq's free tier allows 8,000 tokens per minute, so larger requests go elsewhere.
- **Clear error when everything is out.** If no provider is left, you get HTTP 429 with `"code": "credit_limit"` and a `Retry-After` header.
- **Request cleanup for Gemini.** Fields Gemini rejects (for example `thinking`, `seed`, penalties) are dropped or translated. Tool calls get the thought signature Gemini 3 requires, which LangChain clients drop.
- **Logs and dashboard.** `/logs` is a live, terminal-style log written in plain English ("Answered by Gemini · 1.3s · 9,038 tokens", "OpenRouter paused for 60 min: daily limit reached"), with a switch to the raw lines. `/dashboard` shows totals for the last 24 hours, requests per hour, provider status, routing order and recent problems.

## Models to request

| Name | Meaning |
|---|---|
| `auto-chat` | Choose by request size |
| `gemini` | Gemini first, then the others |
| `groq-chat` | Groq first, then the others |
| `openrouter-chat` | OpenRouter first, then the others |
| `ollama` | Ollama first, then the others |
| `embed` | Embeddings (`/v1/embeddings`) |

## Get the free API keys

| Provider | Where |
|---|---|
| Gemini | https://aistudio.google.com/apikey |
| Groq | https://console.groq.com/keys |
| OpenRouter | https://openrouter.ai/keys |
| Ollama Cloud | https://ollama.com/settings/keys (free use may need credits on some accounts) |

You can leave any key out. That provider's requests fail and the chain moves on.

## Run locally with Docker

```sh
cp .env.example .env    # add your keys and choose a LITELLM_MASTER_KEY
./run.sh                # starts the proxy on :4000
./test.sh               # one test request (optional model name: ./test.sh groq-chat)
./logs.sh               # follow which provider handles each request
./status.sh             # which providers are available, and when exhausted ones reset
```

Live logs are at http://localhost:4000/logs and the dashboard is at http://localhost:4000/dashboard. In the browser sign-in prompt, enter any username and use your master key as the password.

## Deploy the Cloudflare Worker

```sh
cd cloudflare-worker
npm install
npx wrangler login

# Create your own storage, then put the printed IDs in wrangler.toml
npx wrangler kv namespace create LLM_STATE
npx wrangler d1 create llm-logs
npx wrangler d1 migrations apply llm-logs --remote

# Secrets
npx wrangler secret put MASTER_KEY          # the key clients will use
npx wrangler secret put GEMINI_API_KEY
npx wrangler secret put GROQ_API_KEY
npx wrangler secret put OPENROUTER_API_KEY
npx wrangler secret put OLLAMA_API_KEY

npm run deploy
```

To test locally, put the same five values in `cloudflare-worker/.dev.vars` and run `npm run dev`, which serves on `:8787`. `npm run logs` tails the deployed Worker.

Worker routes:

| Route | Purpose |
|---|---|
| `POST /v1/chat/completions` | Chat, with streaming |
| `POST /v1/embeddings` | Embeddings |
| `GET /v1/models` | Model list |
| `GET /status` | Provider availability |
| `GET /logs` | Live logs, plain English |
| `GET /dashboard` | Dashboard |
| `GET /health` | Health check, no key needed |

## Use it from a client

Every route except `/health` needs `Authorization: Bearer <master key>`.

```sh
curl https://<your-worker>.workers.dev/v1/chat/completions \
  -H "Authorization: Bearer $MASTER_KEY" -H "Content-Type: application/json" \
  -d '{"model":"auto-chat","messages":[{"role":"user","content":"Hello"}]}'
```

```python
from openai import OpenAI
client = OpenAI(base_url="http://localhost:4000/v1", api_key="<master key>")
client.chat.completions.create(model="auto-chat", messages=[{"role": "user", "content": "Hello"}])
```

In any app with an "OpenAI Compatible" provider setting, use the proxy URL as the base URL and the master key as the API key. Add the model names from the table above.

## Files

| File | Purpose |
|---|---|
| `config.yaml` | LiteLLM models and fallback chains |
| `smart_router.py` | Provider priority, size routing, credit tracking, credit-limit error |
| `request_logger.py` | One log line per attempt |
| `log_store.py` | Log storage (SQLite) and the `/logs` and `/dashboard` routes for Docker |
| `pages/` | `/logs` and `/dashboard` pages and their shared `friendly.js`, used by both proxies |
| `cloudflare-worker/src/index.js` | The whole Worker |
| `cloudflare-worker/migrations/` | D1 table for the Worker's logs |

## Security

- Keys live only in `.env` and `.dev.vars` (both git-ignored) and in Worker secrets.
- A deployed Worker is reachable by anyone who has the URL, so use a long random master key, for example from `openssl rand -hex 24`.
- Free tiers change their models and limits often. If a provider starts returning 404 for its model, update the model name in `config.yaml` and `cloudflare-worker/src/index.js`.
