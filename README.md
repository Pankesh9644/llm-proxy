# llm-proxy

An OpenAI-compatible endpoint that sends each request to a free LLM provider and fails over to the next one when a provider is out of quota. Point any OpenAI client at it and you get one URL, one key and four free tiers behind them (five on the Cloudflare Worker).

| Order | Provider | Model |
|---|---|---|
| 1 | Google Gemini | `gemini-3.5-flash-lite` |
| 2 | Groq | `qwen/qwen3.8-27b` |
| 3 | OpenRouter | `liquid/lfm-3-1.7b:free` |
| 4 | Ollama Cloud | `gpt-oss:20b` |
| 5 | Cloudflare Workers AI (Worker only) | `@cf/google/gemma-4-26b-a4b-it` |

Embeddings use Gemini's `gemini-embedding-2` (1536 dimensions by default).

The same proxy comes in two forms:

- **Local Docker** (`./`), a [LiteLLM](https://github.com/BerriAI/litellm) proxy on `http://localhost:4000`. One master key, for your own use.
- **Cloudflare Worker** (`cloudflare-worker/`), which runs on the free Workers plan and needs no server. Anyone can sign up, create their own API keys and see their usage; the dashboard shows usage per user.

## What it does

- **Fallback.** If a provider fails or is out of quota, the request moves to the next one. The response header says which provider answered: `x-llm-provider` on the Worker, `x-litellm-model-group` on Docker.
- **Pick a provider, keep the fallback.** Asking for `groq-chat` tries Groq first, then the rest of the chain.
- **Routing by size (`auto-chat`).** Small requests go to Groq first, medium ones to Gemini, and large ones to providers with big context windows.
- **Skips providers that can't take the request.** A provider that runs out of credits, or hits a daily or per-minute limit, is skipped until it resets. A request larger than a provider's limit skips that provider. Groq's free tier allows 8,000 tokens per minute, so larger requests go elsewhere.
- **Clear error when everything is out.** If no provider is left, you get HTTP 429 with `"code": "credit_limit"` and a `Retry-After` header.
- **Request cleanup for Gemini.** Fields Gemini rejects (for example `thinking`, `seed`, penalties) are dropped or translated. Tool calls get the thought signature Gemini 3 requires, which LangChain clients drop.
- **Logs and dashboard.** `/logs` is a live, terminal-style log written in plain English ("Answered by Gemini · 1.3s · 9,038 tokens", "OpenRouter paused for 60 min: daily limit reached"), with a switch to the raw lines. `/dashboard` shows totals for the last 24 hours, requests per hour, provider status, routing order and recent problems.

## Pages and access (Cloudflare Worker)

| Route | Not logged in | Logged in |
|---|---|---|
| `/` | goes to `/login` | goes to `/dashboard` |
| `/login`, `/signup` | log-in / sign-up form | goes to `/dashboard` (or `?next=`) |
| `/dashboard` | goes to `/login` | your usage: per day, per provider, per key |
| `/keys` | goes to `/login` | create and revoke your API keys, how-to-use |
| `/providers` | goes to `/login` | add your own Gemini / Groq / OpenRouter / Ollama key to the shared pool |
| `/logs` | public live log with each requester's display name (never emails) | your own requests marked "for you" (admins also see emails) |
| `/admin` | asks for the master key | admins only (see below); others get 403 |
| `/v1/*` | needs a key | needs a key: your own, or the master key |

**Admins** are whoever logs in to `/admin` with the master key (any username), plus users whose email is listed in the `ADMIN_EMAILS` secret:

```sh
npx wrangler secret put ADMIN_EMAILS   # e.g. you@example.com,teammate@example.com
```

**The owner** is the first email in `ADMIN_EMAILS`, or the `OWNER_EMAIL` secret if you set one. Requests made with the master key are counted as the owner's (shown as "Master key" in their usage by key), so there is no separate owner row on `/admin`. The owner is never limited and can't be disabled.

## User accounts (Cloudflare Worker)

- **Sign up and keys.** Users open the Worker's home page (`/`), create an account with email and password, and create API keys (`sk-llm-…`). A key is shown once; only its SHA-256 is stored. Users can revoke keys.
- **Usage.** Each user sees their tokens and answered requests per day (last 30 days), per key and per provider.
- **Admin.** `/admin` lists every user with tokens today, last 7 and 30 days and all time, keys and last use, and can set a user's limits and disable or re-enable a user. Clicking a user's key count lists their keys (name, start of the key, usage, limits) with **Revoke**; a revoked key stops working within a minute, and the user can still create new keys unless you disable them. `/logs` shows who each request was for.
- **Master key.** Still works on `/v1/*`; its usage is counted as the owner's account (see above).
- **Security.** Passwords are hashed with PBKDF2-SHA256 (100,000 iterations). Session cookies are `HttpOnly`, `Secure`, `SameSite=Lax`. State-changing calls must be JSON from the site's own origin. Sign-ups and failed log-ins are limited to 20 per IP per 15 minutes. A revoked key or disabled user stops working at once on the instance that handled it, and within a minute on others.
- **Limits.** By default every user can make 20 requests a minute, with no daily token limit. A daily token limit (input + output, per UTC day) can still be set for everyone in `wrangler.toml`, or per user on `/admin`. See [Traffic limits](#traffic-limits). Usage is counted per UTC day and kept permanently; raw log lines are kept 3 days.

## Traffic limits

Limits apply to `/v1/chat/completions` and `/v1/embeddings` for users' own keys (`sk-llm-…`). The master key and admins (`ADMIN_EMAILS`) are never limited, including by limits set on an admin's own keys.

- **Defaults** are `DEFAULT_DAILY_TOKENS` and `DEFAULT_RPM` in `cloudflare-worker/wrangler.toml` (`0` = no limit). Change them and deploy.
- **Per user:** on `/admin`, **Limits** next to a user sets their own values. Empty means the default and `0` means no limit. The change takes effect within a minute.
- **Over a limit**, the request gets HTTP 429 in OpenAI's error format, and `/logs` shows "Request refused". The headers are:
  - daily limit: `Retry-After` (seconds to 00:00 UTC) and `x-should-retry: false`, so OpenAI SDKs and LangChain stop retrying;
  - per-minute limit: `Retry-After` of a few seconds, so clients retry by themselves.
- **How it counts.** Tokens come from the daily usage table, so the request that crosses the limit still finishes and the next one is refused. Requests per minute are counted in D1 (`request_ticks`, shared by all Cloudflare instances) and in memory on each instance; a burst spread over several instances within a second or two can pass the limit by a few requests.
- Users see their limit and today's use under **Your limits** on `/dashboard`.
- **Per key:** on `/keys`, users can give each key its own tokens per day and requests per minute, when creating it or later with **Limits**. Empty means the key has no limit of its own. The account limits still apply to all the user's keys together, so a key limit can only make a key stricter. A key over its limit is refused while the user's other keys keep working; the error says "this key's" limit, and `/logs` shows the key number.

## Shared provider keys (Cloudflare Worker)

Users can add their own provider API keys at `/providers`. Every key in the pool serves **everyone's** requests, next to the owner's keys from Worker secrets.

- **Checked first.** A key is tested with one call to its provider before it is saved. Wrong keys are refused; a key whose account has no credits is accepted with a note.
- **Encrypted.** Keys are stored with AES-GCM using the `KEY_SECRET` Worker secret (`openssl rand -base64 32`, then `npx wrangler secret put KEY_SECRET`). Only the last 4 characters are shown again. Keep a copy of `KEY_SECRET`: without it, stored keys can't be read and must be added again.
- **Per-key fallback.** Requests rotate over a provider's keys. A key that is out of credits, rate-limited or rejected is skipped until it should work again, and the next key of the same provider is tried (up to 3) before moving to the next provider. A key the provider rejects as invalid is marked "rejected"; its owner can fix it at the provider and click "Check again".
- **Credit.** Each key shows how many requests and tokens it has served. Owners can pause or remove their keys; admins can pause any key at `/admin`.
- **Use free-tier keys.** On a paid account, other people's requests would cost the key's owner money; the page warns about this.
- **How to get a key.** `/providers` has step-by-step instructions for each provider, the same as [Get the free API keys](#get-the-free-api-keys) (sign-up link, where the key is, what it starts with, free-tier notes). Pasting a key in a known format (`AIza…` Gemini, `gsk_…` Groq, `sk-or-…` OpenRouter) selects its provider.

## Models to request

| Name | Meaning |
|---|---|
| `auto-chat` | Choose by request size |
| `gemini` | Gemini first, then the others |
| `groq-chat` | Groq first, then the others |
| `openrouter-chat` | OpenRouter first, then the others |
| `ollama` | Ollama first, then the others |
| `workers-ai-chat` | Workers AI first, then the others (Worker only) |
| `embed` | Embeddings (`/v1/embeddings`) |

## Get the free API keys

All four providers have a free tier, and each key takes a couple of minutes to get. The same steps are on the Worker's `/providers` page.

A key can go in three places:
- `.env` for the Docker proxy;
- the Worker's secrets (`wrangler secret put …`);
- the shared pool on `/providers`, where any user can add one.

You can leave any key out. That provider's requests fail and the chain moves on.

### Gemini

1. Open [Google AI Studio → API keys](https://aistudio.google.com/apikey) and sign in with a Google account.
2. Accept the terms if it asks (first visit only).
3. Click **Create API key**. If it asks for a Google Cloud project, pick one or let it create a new one.
4. Copy the key. Gemini keys start with `AIza`.

Free tier: no card needed. Don't turn on billing for that project, so it stays free.

### Groq

1. Open the [Groq console](https://console.groq.com/keys) and sign up or log in (Google, GitHub or email).
2. Go to **API Keys** in the menu.
3. Click **Create API Key**, give it a name (e.g. `llm-proxy`) and confirm.
4. Copy the key straight away, because Groq shows it only once. Groq keys start with `gsk_`.

Free tier: no card needed. Limits are per Groq account, not per key, so a second key from the same account adds no capacity. A key from another account does.

### OpenRouter

1. Open [OpenRouter](https://openrouter.ai) and sign in (Google, GitHub or email).
2. Open your profile menu → **Keys** ([openrouter.ai/settings/keys](https://openrouter.ai/settings/keys)).
3. Click **Create Key** and give it a name. You can set its credit limit to **0** to be sure it never spends money.
4. Copy the key, which is shown only once. OpenRouter keys start with `sk-or-`.

This proxy only uses OpenRouter's free models (names ending in `:free`), so the key isn't charged.

### Ollama Cloud

1. Create an account or sign in at [ollama.com](https://ollama.com/signup).
2. Open [Settings → Keys](https://ollama.com/settings/keys).
3. Create a new API key, give it a name and copy it.

Ollama Cloud has a free plan with usage limits on cloud models.

### Cloudflare Workers AI (Worker only)

No key needed. The Worker calls Cloudflare's own GPUs through the `[ai]` binding in `wrangler.toml`, billed to the same Cloudflare account. The free allowance is 10,000 neurons a day (resets at 00:00 UTC); the model is a light one, so that's roughly a few hundred short chats. When it runs out, Workers AI is skipped until the next day, just like a provider at its daily limit. Thinking is off unless the client asks for reasoning (`reasoning_effort` / `thinking`). The Docker proxy doesn't have it, because it would need a Cloudflare API token.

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
npx wrangler d1 migrations apply llm-logs --remote   # creates the log, user, key, usage and limit tables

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
| `GET /login`, `/signup`, `/dashboard`, `/keys` | Users' pages (see the table above) |
| `POST /v1/chat/completions` | Chat, with streaming |
| `POST /v1/embeddings` | Embeddings |
| `GET /v1/models` | Model list |
| `GET /status` | Provider availability |
| `GET /logs` | Live logs, plain English (public) |
| `GET /admin` | Proxy overview, per-user usage and limits (admins) |
| `GET /health` | Health check, no key needed |

## Use it from a client

Every `/v1` route needs `Authorization: Bearer <key>`: a user's own key, or the master key.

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
| `pages/` | Logs page, overview page (`/admin` on the Worker, `/dashboard` on Docker), shared `friendly.js` and `nav.js` (navigation, logo, icons) |
| `cloudflare-worker/src/index.js` | Worker: routing, fallback, logs |
| `cloudflare-worker/src/accounts.js` | Sign-up, log-in, sessions, API keys, usage |
| `cloudflare-worker/src/limits.js` | Per-user and per-key limits: tokens per day, requests per minute |
| `cloudflare-worker/src/pool.js` | Shared provider keys: encryption, checks, pool for routing |
| `cloudflare-worker/src/app.html` | Users' pages: log in / sign up, dashboard, API keys |
| `cloudflare-worker/migrations/` | D1 tables: logs, users, sessions, keys, daily usage, provider keys, limits |

## Security

- Keys live only in `.env` and `.dev.vars` (both git-ignored) and in Worker secrets.
- A deployed Worker is reachable by anyone who has the URL, so use a long random master key, for example from `openssl rand -hex 24`.
- Free tiers change their models and limits often. If a provider starts returning 404 for its model, update the model name in `config.yaml` and `cloudflare-worker/src/index.js`.
