// Which providers to try for a request, and in what order.

import { PROVIDERS } from "./providers.js";
import { ATTACHMENTS, isAttachment, estimateInputTokens } from "./request.js";
import { whoFields, emit } from "./log.js";

// Smart routing for model "auto": the provider order depends on the request's input size.
// Small -> fastest provider; large -> big context window, Groq skipped (free tier: 8,000 tokens/minute).
const SMALL_MAX_TOKENS = 1_000;
const MEDIUM_MAX_TOKENS = 6_000;
export const TIERS = {
  small: ["groq", "gemini", "openrouter", "ollama", "workersai"],
  medium: ["gemini", "groq", "openrouter", "ollama", "workersai"],
  large: ["gemini", "ollama", "openrouter", "workersai"],
};

// ---- Routing by what the request needs -------------------------------------------------------
const KIND_TEXT = { image: "images", audio: "audio", file: "files" };
export const kindsText = (kinds) => kinds.map((k) => KIND_TEXT[k]).join(" and ");

// { attachments: ["image", "audio", "file"], uses: ["tools", "json"] }, each only if the request has it.
export function requestNeeds(body) {
  const kinds = new Set();
  for (const m of body.messages) {
    if (Array.isArray(m?.content)) for (const part of m.content) if (isAttachment(part)) kinds.add(ATTACHMENTS[part.type]);
  }
  const uses = [];
  if (Array.isArray(body.tools) && body.tools.length) uses.push("tools");
  if (/^json/.test(body.response_format?.type || "")) uses.push("json");
  return { attachments: Object.keys(KIND_TEXT).filter((k) => kinds.has(k)), uses };
}

export const unreadable = (p, needs) => needs.attachments.filter((k) => !PROVIDERS[p].reads.includes(k));
export const canRead = (p, needs) => !unreadable(p, needs).length;

// Moves providers that are unreliable at something the request uses to the end. picked: the client asked for the
// first provider by name, so it stays first.
export function reliableFirst(chain, needs, picked) {
  const weak = (p, i) => !(picked && i === 0) && PROVIDERS[p].lastFor.some((u) => needs.uses.includes(u));
  return [...chain.filter((p, i) => !weak(p, i)), ...chain.filter(weak)];
}

export function autoChain(body, needs, who) {
  const tokens = estimateInputTokens(body);
  // Attachments are never "small": Gemini goes first.
  const tier = tokens <= SMALL_MAX_TOKENS && !needs.attachments.length ? "small" : tokens <= MEDIUM_MAX_TOKENS ? "medium" : "large";
  const chain = reliableFirst(TIERS[tier], needs, false).filter((p) => canRead(p, needs));
  const all = [...needs.attachments, ...needs.uses];
  if (chain.length) emit("ROUTE", `ROUTE auto-chat  tier=${tier}  input~${tokens} tokens${all.length ? `  needs=${all.join(",")}` : ""}  order=${chain.join(" > ")}`, { provider: chain[0], ...whoFields(who) });
  return chain;
}
