import { within } from "./timeouts.js";

// Text in one streamed event, for estimating tokens when the provider's own count never arrives.
const STREAMED_TEXT = /"(?:content|reasoning|reasoning_content|arguments)"\s*:\s*"((?:[^"\\]|\\.)*)"/g;

// Passes a streamed answer through (first = the chunk already read from it) and calls onDone exactly once, however
// the stream ends: onDone(usage, end, estimatedOutputTokens), where usage is the provider's count (if it sent one)
// and end is "done", "cancelled" (the client left), "timed out" or "connection lost".
// stripUsage: the client didn't ask for usage (we did, for counting), so the usage-only chunk
// (choices: []) is dropped and the client gets the same stream as it would without our request.
export function loggedStream(reader, first, { idleMs, stripUsage, signal, onDone }) {
  const decoder = new TextDecoder(), encoder = new TextEncoder();
  let buf = "", usage, chars = 0, finished = false, pending = first;
  const finish = (end) => {
    if (finished) return;
    finished = true;
    signal?.removeEventListener("abort", clientLeft);
    onDone(usage, end, Math.ceil(chars / 4));
  };
  const clientLeft = () => {
    finish("cancelled");
    reader.cancel().catch(() => {}); // stop the provider too
  };
  // One SSE event ("data: {...}"): counts it; true to pass it on.
  const keep = (event) => {
    for (const m of event.matchAll(STREAMED_TEXT)) chars += m[1].length;
    const line = event.split("\n").find((l) => l.startsWith("data:"));
    if (!line || !line.includes('"usage"')) return true;
    try {
      const obj = JSON.parse(line.slice(5));
      if (obj.usage) usage = obj.usage;
      return !(Array.isArray(obj.choices) && obj.choices.length === 0);
    } catch {
      return true;
    }
  };
  if (signal?.aborted) clientLeft();
  else signal?.addEventListener("abort", clientLeft);

  return new ReadableStream({
    async pull(controller) {
      try {
        while (true) {
          const { value, done } = pending ?? await within(reader.read(), idleMs);
          pending = null;
          if (done) {
            if (buf && keep(buf) && stripUsage) controller.enqueue(encoder.encode(buf));
            finish("done");
            return controller.close();
          }
          buf = (buf + decoder.decode(value, { stream: true })).replace(/\r\n/g, "\n");
          const events = buf.split("\n\n");
          buf = events.pop();
          const out = events.filter(keep).map((e) => e + "\n\n").join("");
          if (!stripUsage) return controller.enqueue(value);
          if (out) return controller.enqueue(encoder.encode(out));
        }
      } catch (e) {
        if (finished) return; // the client is gone
        const end = e.name === "AbortError" ? "timed out" : "connection lost";
        finish(end);
        reader.cancel().catch(() => {});
        // Part of the answer is already sent, so another provider can't take over: say so instead of just stopping.
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ error: { message: `The answer was cut off: ${end}. Try again.`, type: "proxy_error", code: "stream_interrupted" } })}\n\n`));
        controller.close();
      }
    },
    cancel: clientLeft,
  });
}
