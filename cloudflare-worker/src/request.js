// Reading, checking and sizing a client's request, and turning it into what each provider accepts.

import { openaiError } from "./http.js";

// ---- Request checks -----------------------------------------------------------------------
const MAX_BODY_BYTES = 10 * 1024 * 1024; // larger bodies are refused before they're read
const MAX_OUTPUT_TOKENS = 65_536; // max_tokens above this is lowered to it (no free model writes more)
const MAX_MESSAGES = 5_000;
export const MAX_EMBED_INPUTS = 2_048;

// Reads a JSON body within MAX_BODY_BYTES. Returns { body } or { error: Response }.
export async function readJson(request) {
  const declared = Number(request.headers.get("Content-Length") || 0);
  if (declared > MAX_BODY_BYTES) return { error: openaiError(413, `Request body too large (max ${MAX_BODY_BYTES / 1024 / 1024} MB).`, "invalid_request_error") };
  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) return { error: openaiError(413, `Request body too large (max ${MAX_BODY_BYTES / 1024 / 1024} MB).`, "invalid_request_error") };
  try {
    const body = JSON.parse(text);
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("not an object");
    return { body };
  } catch {
    return { error: openaiError(400, "Request body must be a JSON object", "invalid_request_error") };
  }
}

// Chat request checks: an error message, or null. Lowers max_tokens / max_completion_tokens to MAX_OUTPUT_TOKENS.
export function chatRequestProblem(body) {
  if (!Array.isArray(body.messages) || !body.messages.length) return "'messages' must be a non-empty array.";
  if (body.messages.length > MAX_MESSAGES) return `Too many messages (max ${MAX_MESSAGES}).`;
  if (body.n != null && body.n !== 1) return "Only n=1 is supported: free providers return one answer per request.";
  for (const f of ["max_tokens", "max_completion_tokens"]) {
    if (body[f] == null) continue;
    if (!Number.isInteger(body[f]) || body[f] < 1) return `'${f}' must be a whole number above 0.`;
    if (body[f] > MAX_OUTPUT_TOKENS) body[f] = MAX_OUTPUT_TOKENS;
  }
  return null;
}

// Rough input size: ~4 characters per token over the message text and tool definitions. Attachments aren't
// text: an image costs about the same whatever its file size, audio and files a small share of their base64.
const IMAGE_TOKENS = 1_100;
export const ATTACHMENTS = { image_url: "image", input_image: "image", input_audio: "audio", file: "file" }; // part type -> kind
export const isAttachment = (part) => Boolean(part && typeof part === "object" && Object.hasOwn(ATTACHMENTS, part.type));
const attachmentTokens = (part) => (ATTACHMENTS[part.type] === "image" ? IMAGE_TOKENS
  : Math.max(300, Math.ceil(String(part.input_audio?.data || part.file?.file_data || "").length / 500)));

export function estimateInputTokens(body) {
  let attached = 0;
  const messages = (body.messages || []).map((m) => {
    if (!Array.isArray(m?.content)) return m;
    return { ...m, content: m.content.filter((part) => {
      if (!isAttachment(part)) return true;
      attached += attachmentTokens(part);
      return false;
    }) };
  });
  const text = JSON.stringify(messages) + (body.tools ? JSON.stringify(body.tools) : "");
  return Math.ceil(text.length / 4) + attached;
}

// ---- Request cleaning ---------------------------------------------------------------------
// Only fields each provider accepts are forwarded (an unknown field is a 400 on Gemini, e.g.
// Hermes' "thinking"). "thinking" is translated to reasoning_effort where the model supports it.
const OPENAI_FIELDS = [
  "model", "messages", "tools", "tool_choice", "parallel_tool_calls", "temperature", "top_p", "stop", "n", "user",
  "stream", "stream_options", "max_tokens", "max_completion_tokens", "response_format", "seed", "presence_penalty",
  "frequency_penalty", "logit_bias", "logprobs", "top_logprobs", "reasoning_effort",
];
const PROVIDER_FIELDS = {
  // Checked against Gemini's OpenAI-compatible API on 2026-12-24.
  gemini: OPENAI_FIELDS.filter((f) => !["seed", "presence_penalty", "frequency_penalty", "logit_bias", "logprobs", "top_logprobs"].includes(f)),
  groq: OPENAI_FIELDS.filter((f) => f !== "reasoning_effort"), // qwen on Groq only takes "none"/"default"
  openrouter: OPENAI_FIELDS,
  ollama: OPENAI_FIELDS,
  workersai: OPENAI_FIELDS.filter((f) => f !== "reasoning_effort"), // reasoning is switched with chat_template_kwargs
};

// Gemini 3 attaches a thought signature to each tool call and needs it back on the next turn;
// LangChain (Hermes) drops it. Signatures seen here are re-attached by tool-call id; an unknown one
// gets Google's documented placeholder that skips the check.
const THOUGHT_SIGNATURES = new Map(); // tool_call id -> signature (this instance only)
const SIGNATURE_PLACEHOLDER = "skip_thought_signature_validator";

export function rememberSignatures(message) {
  for (const call of message?.tool_calls || []) {
    const sig = call?.extra_content?.google?.thought_signature;
    if (call?.id && sig) THOUGHT_SIGNATURES.set(call.id, sig);
  }
  while (THOUGHT_SIGNATURES.size > 5000) THOUGHT_SIGNATURES.delete(THOUGHT_SIGNATURES.keys().next().value);
}

function effortFromThinking(thinking) {
  if (!thinking || typeof thinking !== "object" || thinking.type === "disabled") return null;
  const budget = Number(thinking.budget_tokens || 0);
  return budget && budget <= 2048 ? "low" : budget && budget <= 8192 ? "medium" : budget ? "high" : "medium";
}

export function requestFor(name, body, model, extra) {
  const allowed = PROVIDER_FIELDS[name] || OPENAI_FIELDS;
  const out = { ...(extra || {}) };
  for (const f of allowed) if (body[f] !== undefined) out[f] = body[f];
  const effort = body.reasoning_effort ?? effortFromThinking(body.thinking);
  if (effort && allowed.includes("reasoning_effort")) out.reasoning_effort = effort;
  if (name === "workersai" && effort && effort !== "none") out.chat_template_kwargs = { enable_thinking: true };
  if (out.max_tokens != null && out.max_completion_tokens != null) delete out.max_completion_tokens;
  // Streams: always ask for token usage (Gemini sends none otherwise, so the tokens weren't counted toward
  // limits). If the client didn't ask for it, the usage-only chunk is taken out again (see loggedStream).
  if (body.stream && name !== "workersai") out.stream_options = { ...(body.stream_options || {}), include_usage: true };
  out.model = model;
  out.messages = (body.messages || []).map((m) => {
    if (m?.role !== "assistant" || !Array.isArray(m.tool_calls)) return m;
    const tool_calls = m.tool_calls.map((c) => {
      if (name !== "gemini") {
        const { extra_content, ...rest } = c; // other providers reject Gemini's extra field
        return rest;
      }
      if (c?.extra_content?.google?.thought_signature) return c;
      const signature = THOUGHT_SIGNATURES.get(c?.id) || SIGNATURE_PLACEHOLDER;
      return { ...c, extra_content: { ...(c.extra_content || {}), google: { ...(c.extra_content?.google || {}), thought_signature: signature } } };
    });
    return { ...m, tool_calls };
  });
  return out;
}
