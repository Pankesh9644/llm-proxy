# llm-proxy

An OpenAI-compatible endpoint that sends each request to a free LLM provider and fails over to the next one when a provider is out of quota. Point any OpenAI client at it and you get one URL, one key and five free tiers behind them. It runs as a Cloudflare Worker on the free Workers plan, so it needs no server. Anyone can sign up, create their own API keys and see their usage; the admin page shows usage per user.

| Order | Provider | Model |
|---|---|---|
| 1 | Google Gemini | `gemini-3.5-flash-lite` |
| 2 | Groq | `qwen/qwen3.8-27b` |
| 3 | OpenRouter | `liquid/lfm-3-1.7b:free` |
| 4 | Ollama Cloud | `gpt-oss:20b` |
| 5 | Cloudflare Workers AI | `@cf/google/gemma-4-26b-a4b-it` |

Embeddings use Gemini's `gemini-embedding-2` (1536 dimensions by default).

These are the models set in `cloudflare-worker/wrangler.toml`; see [Change a model](#change-a-model).

## What it does

- **Fallback.** If a provider fails or is out of quota, the request moves to the next one. The `x-llm-provider` response header says which provider answered.
- **Pick a provider, keep the fallback.** Asking for `groq-chat` tries Groq first, then the rest of the chain.
- **Routing by size (`auto-chat`).** Small requests go to Groq first, medium ones to Gemini, and large ones to providers with big context windows.
- **Routing by what the request needs.** Images, audio and PDFs only go to providers that can read them, even if you asked for another one: images to Gemini, Groq or Workers AI, audio to Gemini, PDFs to OpenRouter. A mix no provider can read gets HTTP 400. For tools and JSON answers, OpenRouter's very small model is tried last unless you ask for it.
- **Skips providers that can't take the request.** A provider that runs out of credits, or hits a daily or per-minute limit, is skipped until it resets. A request larger than a provider's limit skips that provider. Groq's free tier allows 8,000 tokens per minute, so larger requests go elsewhere.
- **Moves a provider that is down to the end.** After 2 outages in a row (no answer within 30 seconds, unreachable, or HTTP 502-504 / 52x) a provider is only tried when the others fail, for 2 minutes, then up to 10 if it keeps failing. Timeouts of non-streamed requests count half, because a long answer can also take that long. Any answer from it ends the pause.
- **Broken answers fall back too.** An answer that stalls or arrives incomplete goes to the next provider. Once part of a stream has been sent that's no longer possible, so the client gets an error event (`"code": "stream_interrupted"`) instead of a silent stop.
- **Clear error when everything is out.** If no provider is left, you get HTTP 429 with `"code": "credit_limit"` and a `Retry-After` header.
- **Request cleanup for Gemini.** Fields Gemini rejects (for example `thinking`, `seed`, penalties) are dropped or translated. Tool calls get the thought signature Gemini 3 requires, which LangChain clients drop.
- **Daily model check.** Once a day (00:30 UTC) every model gets one tiny request, because free models get retired without notice. `/admin` shows which ones stopped working and since when, and **Check models now** runs it at once. It only reports: requests keep falling back as usual.
- **Logs and dashboard.** `/logs` is a live log written in plain English ("Answered by Gemini · 1.3s · 9,038 tokens", "OpenRouter paused for 60 min: daily limit reached"), with quick filters (answered, problems, your own) and a switch to the raw lines. `/admin` shows what needs attention now on top, then totals for the last 24 hours, requests per hour, provider status, routing order and recent problems.

## Pages and access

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

**Admins** are whoever logs in to `/admin` with the master key (any username), plus accounts marked as admin. Emails aren't verified, so an email address alone never makes someone an admin:

- **The owner** is the account whose email is the first entry in the `ADMIN_EMAILS` secret (or the `OWNER_EMAIL` secret, if set), as long as that account is an admin. Set it once, after signing up:
  ```sh
  npx wrangler secret put ADMIN_EMAILS   # your own email
  ```
  Then log in to `/admin` with the master key and click **Manage** next to your account, then **Make admin**. (Accounts that already existed with an `ADMIN_EMAILS` email when this rule was added were made admins once, automatically.)
- **Other admins:** they sign up first; then the owner, or anyone using the master key, clicks **Manage** next to their account on `/admin`, then **Make admin**. **Remove admin** takes it away. Other admins can't make or remove admins, or disable an admin.
- Requests made with the master key are counted as the owner's (shown as "Master key" in their usage by key), so there is no separate owner row on `/admin`. The owner is never limited, is always an admin, and can't be disabled.

## User accounts

- **Sign up and keys.** Users open the Worker's home page (`/`), create an account with email and password, and create API keys (`sk-llm-…`). A key is shown once; only its SHA-256 is stored. Users can revoke keys.
- **Usage.** Each user sees their tokens and answered requests per day (last 30 days), per key and per provider.
- **Admin.** `/admin` lists every user with tokens today, last 7 and 30 days and all time, keys and last use, and can set a user's limits and disable or re-enable a user. Clicking a user's key count lists their keys (name, start of the key, usage, limits) with **Revoke**; a revoked key stops working within 10 seconds, and the user can still create new keys unless you disable them. `/logs` shows who each request was for.
- **Master key.** Still works on `/v1/*`; its usage is counted as the owner's account (see above).
- **Security.** Passwords are hashed with PBKDF2-SHA256 (100,000 iterations). Session cookies are `__Host-` prefixed, `HttpOnly`, `Secure`, `SameSite=Lax`. State-changing calls must be JSON from the site's own origin. Sign-ups and failed log-ins are limited to 20 per IP per 15 minutes. A revoked key or disabled user stops working at once on the instance that handled it, and within 10 seconds on others.
- **Limits.** By default every user can make 20 requests a minute, with no daily token limit. A daily token limit (input + output, per UTC day) can still be set for everyone in `wrangler.toml`, or per user on `/admin`. See [Traffic limits](#traffic-limits). Usage is counted per UTC day and kept permanently; raw log lines are kept 3 days.

## Traffic limits

Limits apply to `/v1/chat/completions` and `/v1/embeddings` for users' own keys (`sk-llm-…`). The master key and admins are never limited, including by limits set on an admin's own keys.

- **Defaults** are `DEFAULT_DAILY_TOKENS` and `DEFAULT_RPM` in `cloudflare-worker/wrangler.toml` (`0` = no limit). Change them and deploy.
- **Per user:** on `/admin`, **Manage** next to a user sets their own limits. Empty means the default and `0` means no limit. The change takes effect within 10 seconds.
- **Over a limit**, the request gets HTTP 429 in OpenAI's error format, and `/logs` shows "Request refused". The headers are:
  - daily limit: `Retry-After` (seconds to 00:00 UTC) and `x-should-retry: false`, so OpenAI SDKs and LangChain stop retrying;
  - per-minute limit: `Retry-After` of a few seconds, so clients retry by themselves.
- **How it counts.** Tokens come from the daily usage table, so the request that crosses the limit still finishes and the next one is refused. Streamed answers are counted too: the proxy always asks the provider for token usage, and removes that extra usage chunk again if the client didn't ask for it. If the client stops a stream early, or no usage arrives, the tokens are estimated from the text (about 4 characters each) and counted. Requests per minute are counted in D1 (`request_ticks`, shared by all Cloudflare instances, written as soon as a request is accepted) and in memory on each instance; requests arriving at several instances in the same fraction of a second can still pass the limit by one or two.
- Users see their limit and today's use under **Your limits** on `/dashboard`.
- **Per key:** on `/keys`, users can give each key its own tokens per day and requests per minute, when creating it or later with **Limits**. Empty means the key has no limit of its own. The account limits still apply to all the user's keys together, so a key limit can only make a key stricter. A key over its limit is refused while the user's other keys keep working; the error says "this key's" limit, and `/logs` shows the key number.
- **Shared daily cap:** one token budget per UTC day for all non-admin users together (`SHARED_DAILY_TOKENS`, default 2,000,000; `0` = no cap). It stops many new accounts from using up the providers' free quota between them. Change it on `/admin` with **Change** next to "Shared daily cap" (empty = back to the default). Once it is used up, every non-admin user gets a 429 (`shared_daily_token_limit_reached`, `x-should-retry: false`) until 00:00 UTC. Admins' and the owner's tokens don't count toward it.

### Sign-up protection

- **New accounts per IP:** at most `SIGNUPS_PER_IP_DAY` (default 3) a day from one IP; more get a 429. Only a keyed hash of the IP is stored with the account, never the IP itself.
- **"I'm human" check (Cloudflare Turnstile), optional.** On for this deployment. For your own, create a widget for your Worker's hostname (or in the dashboard: **Turnstile → Add widget**, mode **Managed**):
  ```sh
  npx wrangler turnstile widget create "llm-proxy sign-up" --domain <your-worker>.workers.dev --mode managed
  ```
  Put its **site key** (public) in `TURNSTILE_SITE_KEY` in `wrangler.toml` and deploy, then run `npx wrangler secret put TURNSTILE_SECRET` and paste the **secret key**. Sign-up without the check then gets a 403, usually within a minute everywhere. With either key missing, sign-up works without the check.

## Shared provider keys

Users can add their own provider API keys at `/providers`. Every key in the pool serves **everyone's** requests, next to the owner's keys from Worker secrets.

**Privacy:** a request that runs on a pooled key is sent with that user's key, so they may see the prompt in their provider account (for example Groq's or OpenRouter's request logs). The sign-up page, `/keys` and `/providers` say so. Some providers' terms don't allow sharing a key; the `/providers` page asks people to check theirs.

- **Checked first.** A key is tested with one call to its provider before it is saved. Wrong keys are refused; a key whose account has no credits is accepted with a note.
- **Encrypted.** Keys are stored with AES-GCM using the `KEY_SECRET` Worker secret (`openssl rand -base64 32`, then `npx wrangler secret put KEY_SECRET`). Only the last 4 characters are shown again. Keep a copy of `KEY_SECRET`: without it, stored keys can't be read and must be added again.
- **Per-key fallback.** Requests rotate over a provider's keys. A key that is out of credits, rate-limited or rejected is skipped until it should work again, and the next key of the same provider is tried (up to 3) before moving to the next provider. A key the provider rejects as invalid is marked "rejected"; its owner can fix it at the provider and click "Check again", which puts it back in use at once. A provider refusing one prompt (moderation) doesn't block the key. After replacing an owner key in the Worker secrets, click **Try again now** on that provider's card on `/admin`; otherwise a rejected key is skipped for up to 6 hours.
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
| `workers-ai-chat` | Workers AI first, then the others |
| `embed` | Embeddings (`/v1/embeddings`) |

## Change a model

Each provider's model is in `cloudflare-worker/wrangler.toml`, under `[vars.MODELS.<provider>]`. Change it there and run `npm run deploy`; no code changes.

| Setting | Meaning |
|---|---|
| `model` | The provider's model id. Without it the provider isn't used |
| `max_tokens` | Largest request (input + requested output) to send to it |
| `reads` | Attachments it can read besides text: `"image"`, `"audio"`, `"file"` |
| `last_for` | What it does unreliably, so it is tried last for it: `"tools"`, `"json"` |
| `extra` | Fields added to every request to it |

Check all of them when you change `model`, because they describe the model. A mistake here is shown at the top of `/admin`. Changing `[vars.MODELS.embed]` gives vectors that don't match the ones clients have already stored.

## Get the free API keys

All four providers have a free tier, and each key takes a couple of minutes to get. The same steps are on the Worker's `/providers` page.

A key can go in two places:
- the Worker's secrets (`wrangler secret put …`), as the owner's own key;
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

### Cloudflare Workers AI

No key needed. The Worker calls Cloudflare's own GPUs through the `[ai]` binding in `wrangler.toml`, billed to the same Cloudflare account. The free allowance is 10,000 neurons a day (resets at 00:00 UTC); the model is a light one, so that's roughly a few hundred short chats. When it runs out, Workers AI is skipped until the next day, just like a provider at its daily limit. Thinking is off unless the client asks for reasoning (`reasoning_effort` / `thinking`).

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

To test locally, put the same values (plus `KEY_SECRET`) in `cloudflare-worker/.dev.vars` and run `npm run dev`, which serves on `:8787`. `npm run logs` tails the deployed Worker.

`npm test` runs the tests (Node 22.15 or later; no Cloudflare account or provider keys needed): the real Worker code and migrations against an in-memory database and fake providers. GitHub Actions runs them on every push to `main` and every pull request (`.github/workflows/test.yml`); it doesn't deploy.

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
client = OpenAI(base_url="https://<your-worker>.workers.dev/v1", api_key="<your key>")
client.chat.completions.create(model="auto-chat", messages=[{"role": "user", "content": "Hello"}])
```

In any app with an "OpenAI Compatible" provider setting, use the proxy URL as the base URL and the master key as the API key. Add the model names from the table above.

## Files

| File | Purpose |
|---|---|
| `pages/` | Logs page, admin overview page (`/admin`), shared `friendly.js` and `nav.js` (navigation, logo, icons), provider logos |
| `cloudflare-worker/src/index.js` | Entry point: sends each URL to the right file below |
| `cloudflare-worker/src/chat.js`, `embeddings.js` | The two `/v1` endpoints; `chat.js` has the fallback loop |
| `cloudflare-worker/src/providers.js` | Providers, default order, model names clients can ask for |
| `cloudflare-worker/src/routing.js` | Which providers to try for a request, and in what order |
| `cloudflare-worker/src/request.js` | Checks a request, estimates its size, adapts it to each provider |
| `cloudflare-worker/src/availability.js` | Keys and providers to skip: credits, limits, outages, quota |
| `cloudflare-worker/src/provider-errors.js` | What a provider's error means (bad key, out of credits, limit) |
| `cloudflare-worker/src/stream.js`, `workers-ai.js` | Streamed answers and their token count; Workers AI calls |
| `cloudflare-worker/src/auth.js` | Who is calling: API key, master key or logged-in account |
| `cloudflare-worker/src/pages.js`, `logs-api.js`, `status.js` | HTML pages; data and actions for `/logs` and `/admin`; provider status |
| `cloudflare-worker/src/health.js` | Daily model check |
| `cloudflare-worker/src/log.js`, `http.js`, `timeouts.js` | Log lines, responses and security headers, time limits |
| `cloudflare-worker/src/accounts.js` | Sign-up, log-in, sessions, API keys, usage |
| `cloudflare-worker/src/config.js` | Reads and checks the model settings from `wrangler.toml` |
| `cloudflare-worker/src/limits.js` | Per-user and per-key limits: tokens per day, requests per minute |
| `cloudflare-worker/src/pool.js` | Shared provider keys: encryption, checks, pool for routing |
| `cloudflare-worker/src/app.html` | Users' pages: log in / sign up, dashboard, API keys |
| `cloudflare-worker/test/` | Tests (`npm test`) |
| `cloudflare-worker/migrations/` | D1 tables: logs, users, sessions, keys, daily usage, provider keys, limits |

## Security

- Keys live only in Worker secrets and, for local testing, in `cloudflare-worker/.dev.vars` (git-ignored). Keep a copy of `KEY_SECRET`: without it the shared provider keys can't be decrypted.
- A deployed Worker is reachable by anyone who has the URL, so use a long random master key, for example from `openssl rand -hex 24`.
- Users change their password, and log out their other browsers, under **Account settings** on `/dashboard`; changing the password logs out every other session. There is no email, so a forgotten password is reset by an admin: **Manage → Reset password** on `/admin` gives a temporary password to pass on privately (only the owner can reset an admin's). Sessions last 30 days.
- Every response carries security headers: pages get a Content-Security-Policy where only scripts with that response's nonce run (plus Turnstile, loaded by them) and no other site can frame them; all responses get `nosniff`, `Referrer-Policy`, HSTS and `X-Frame-Options: DENY`.
- Wrong keys are counted per IP (API keys, the master key on `/v1`, and the master key on `/admin`). After 20 *different* wrong keys in 15 minutes, every key from that IP is refused with 429 until the 15 minutes pass, even the right one, so keys can't be guessed by trying. The same wrong key sent again (an old saved password, a client not updated yet) counts once, so it can't lock you out. Logging in with an account isn't affected.
- Free tiers change their models and limits often. If a provider starts returning 404 for its model, change its model in `wrangler.toml` ([Change a model](#change-a-model)).
