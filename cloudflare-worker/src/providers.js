// The providers, their default order and the model names clients can ask for.

import { applyModels } from "./config.js";

// Models and their settings (model, reads, lastFor, maxTokens, extra) come from wrangler.toml, see config.js.
export const PROVIDERS = {
  gemini: {
    url: "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
    key: "GEMINI_API_KEY",
  },
  groq: {
    url: "https://api.groq.com/openai/v1/chat/completions",
    key: "GROQ_API_KEY",
  },
  openrouter: {
    url: "https://openrouter.ai/api/v1/chat/completions",
    key: "OPENROUTER_API_KEY",
  },
  ollama: {
    url: "https://ollama.com/v1/chat/completions",
    key: "OLLAMA_API_KEY",
  },
  // Cloudflare Workers AI: runs on Cloudflare's GPUs through the Worker's AI binding (wrangler.toml [ai]), no key.
  // Free allowance: 10,000 neurons a day per account. Thinking is off unless the client asks for reasoning.
  workersai: {
    binding: "AI",
  },
};

// Reads the models once per instance; problems go to the log and to /admin.
export let CONFIG_PROBLEMS = null;
export function loadModels(env) {
  if (CONFIG_PROBLEMS) return;
  CONFIG_PROBLEMS = applyModels(env, PROVIDERS, EMBED);
  for (const problem of CONFIG_PROBLEMS) console.log(`[llm-request] wrangler.toml ${problem}`);
}

// Embeddings (model "embed"): Gemini's free embedding model. Never falls back to another provider:
// vectors from different models can't be mixed in one index. 1536 dims unless the client asks
// (= OpenAI ada-002's size, fits pgvector indexes, max 2000).
export const EMBED = {
  url: "https://generativelanguage.googleapis.com/v1beta/openai/embeddings",
  key: "GEMINI_API_KEY",
};

// Default order. The provider picked as the model is tried first, then the rest in this order.
export const DEFAULT_ORDER = ["gemini", "groq", "openrouter", "ollama", "workersai"];
export const CHAINS = Object.fromEntries(DEFAULT_ORDER.map((first) => [first, [first, ...DEFAULT_ORDER.filter((p) => p !== first)]]));

// Model names clients pick -> provider id. Names ending in "-chat" are tagged as chat models by Hermes.
// The names used before 2026-12-24 (auto, groq, openrouter) still work but are not listed.
export const MODEL_NAMES = { "auto-chat": "auto", gemini: "gemini", "groq-chat": "groq", "openrouter-chat": "openrouter", ollama: "ollama", "workers-ai-chat": "workersai" };
export const OLD_NAMES = { auto: "auto", groq: "groq", openrouter: "openrouter" };
