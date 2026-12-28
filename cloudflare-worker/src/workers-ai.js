// ---- Workers AI ------------------------------------------------------------------------------
// Calls the AI binding and returns a Response like the HTTP providers', so the same fallback code handles it.
// Errors become HTTP statuses: the daily free allowance (4006) -> 429 "daily", busy -> 503, bad input (5xxx) -> 400.
export async function runWorkersAI(ai, payload, signal) {
  const { model, ...input } = payload;
  const aborted = new Promise((_, reject) =>
    signal.addEventListener("abort", () => reject(Object.assign(new Error("timed out"), { name: "AbortError" }))));
  let out;
  try {
    out = await Promise.race([ai.run(model, input), aborted]);
  } catch (e) {
    if (e.name === "AbortError") throw e; // handled as a timeout by the caller
    const msg = String(e.message || e);
    const status = /4006|allocation|neurons/i.test(msg) ? 429 : /capacity|overloaded|3040/i.test(msg) ? 503 : /^5\d{3}:/.test(msg) ? 400 : 502;
    const text = status === 429 ? `${msg} (daily free allowance used up)` : msg;
    return new Response(JSON.stringify({ error: { message: text } }), { status, headers: { "Content-Type": "application/json" } });
  }
  if (out instanceof ReadableStream) return new Response(openAIStream(out, input), { status: 200, headers: { "Content-Type": "text/event-stream" } });
  if (out?.usage) delete out.usage.neurons;
  return new Response(JSON.stringify(out), { status: 200, headers: { "Content-Type": "application/json" } });
}

// Workers AI streams OpenAI-style chunks, but each carries its own running usage and the last line is
// {"response":"","usage":{...totals}}. Rewritten to plain OpenAI chunks plus one usage chunk at the end.
function openAIStream(body, input) {
  const decoder = new TextDecoder(), encoder = new TextEncoder();
  let buf = "", last = null, usage = null;
  const send = (controller, obj) => controller.enqueue(encoder.encode(`data: ${JSON.stringify(obj)}\n\n`));
  return body.pipeThrough(new TransformStream({
    transform(chunk, controller) {
      buf += decoder.decode(chunk, { stream: true });
      const lines = buf.split("\n");
      buf = lines.pop();
      for (const line of lines) {
        if (!line.startsWith("data:")) continue;
        const data = line.slice(5).trim();
        if (!data || data === "[DONE]") continue;
        let obj;
        try { obj = JSON.parse(data); } catch { continue; }
        if (!Array.isArray(obj.choices)) { if (obj.usage) usage = obj.usage; continue; } // the closing totals line
        delete obj.usage; delete obj.p;
        if (!obj.choices.length) continue;
        last = obj;
        send(controller, obj);
      }
    },
    flush(controller) {
      if (usage && last) {
        const { prompt_tokens = 0, completion_tokens = 0 } = usage;
        send(controller, { id: last.id, object: "chat.completion.chunk", created: last.created, model: last.model, choices: [],
          usage: { prompt_tokens, completion_tokens, total_tokens: prompt_tokens + completion_tokens } });
      }
      controller.enqueue(encoder.encode("data: [DONE]\n\n"));
    },
  }));
}
