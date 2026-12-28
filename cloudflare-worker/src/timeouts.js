// Time allowed for a provider to start answering before moving on to the next one, and then for the rest of a
// non-streamed answer or the next piece of a stream. (Env overrides are for tests.)
export const attemptTimeout = (env) => Number(env.ATTEMPT_TIMEOUT_MS) || 30_000;
export const bodyTimeout = (env) => Number(env.BODY_TIMEOUT_MS) || 60_000;

// The promise's result, or an AbortError after ms.
export async function within(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error("timed out"), { name: "AbortError" })), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}
