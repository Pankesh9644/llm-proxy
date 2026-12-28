import { usageStatements } from "./accounts.js";
import { tickStatements } from "./limits.js";
import { poolStatements } from "./pool.js";

// ---- Logging ------------------------------------------------------------------------------
// Every line goes to the console (`npx wrangler tail`) and to D1 (LOGS_DB), shown at /logs.
const LOG_BUFFER = []; // lines not yet written to D1 (shared by concurrent requests; each line written once)
const LOG_RETENTION_MS = 3 * 24 * 3600 * 1000;

// Who made a request: { user_id, key_id, email }. user_id 0 = the master key (owner).
export const whoFields = (who) => (who ? { user_id: who.user_id, key_id: who.key_id } : {});

export function emit(level, message, fields = {}) {
  console.log(`[llm-request] ${message}`);
  LOG_BUFFER.push({ ts: Date.now(), level, message, ...fields });
}

export async function flushLogs(env) {
  if (!env.LOGS_DB || !LOG_BUFFER.length) return; // counted requests (ticks) always come with log lines
  const rows = LOG_BUFFER.splice(0, LOG_BUFFER.length);
  try {
    const stmt = env.LOGS_DB.prepare(
      "INSERT INTO logs (ts, level, provider, model, seconds, tokens_in, tokens_out, message, user_id, pool_key_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    const batch = rows.map((r) =>
      stmt.bind(r.ts, r.level, r.provider ?? null, r.model ?? null, r.seconds ?? null, r.tokens_in ?? null, r.tokens_out ?? null, r.message, r.user_id ?? null, r.pool_key_id ?? null),
    );
    batch.push(...usageStatements(env.LOGS_DB, rows), ...poolStatements(env.LOGS_DB, rows), ...tickStatements(env.LOGS_DB));
    if (Math.random() < 0.02) batch.push(env.LOGS_DB.prepare("DELETE FROM logs WHERE ts < ?").bind(Date.now() - LOG_RETENTION_MS));
    await env.LOGS_DB.batch(batch);
  } catch (err) {
    console.log(`[llm-request] could not save logs: ${err.message}`);
  }
}

// slot: which key answered ({ poolId, error, invalid } for a pooled key; null/undefined = owner's own key).
export function log(status, group, model, ms, extra = "", usage, who, slot) {
  const keyText = slot?.poolId != null ? `  key=#${slot.poolId}` : "";
  emit(status, `${status.padEnd(4)} group=${group.padEnd(10)} model=${model}${keyText}  ${(ms / 1000).toFixed(2)}s${usageText(usage)}${extra}`, {
    pool_key_id: slot?.poolId ?? null,
    key_error: slot?.error ?? null,
    key_invalid: Boolean(slot?.invalid),
    provider: group,
    model,
    seconds: Math.round(ms) / 1000,
    tokens_in: usage?.prompt_tokens,
    tokens_out: usage?.completion_tokens,
    ...whoFields(who),
  });
}

const usageText = (u) => (u ? `  tokens=${u.prompt_tokens}+${u.completion_tokens}=${u.total_tokens}` : "");
