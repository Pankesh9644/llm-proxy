// Who is calling: API keys on /v1, and the master key or a logged-in account on the pages.

import { json, NO_STORE } from "./http.js";
import { lookupKey, sessionUser, keyGuessBlocked, recordKeyFailure, KEY_BLOCK_SECONDS } from "./accounts.js";
import { isAdmin, isOwner, ownerEmail } from "./limits.js";

// API caller: the master key (counted as the owner's account, key_id 0) or a user's personal key. null = refused.
// { blocked: true } = this IP sent too many wrong keys lately; every key from it is refused until that passes.
export async function authenticate(request, env, ctx) {
  const given = (request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "").trim();
  if (!given) return null;
  const db = env.LOGS_DB;
  const resolve = async () => {
    if (env.MASTER_KEY && sameSecret(given, env.MASTER_KEY)) return { ...(await ownerAccount(env)), key_id: 0, owner: true };
    return db ? lookupKey(db, given, ctx) : null;
  };
  const [blocked, who] = await Promise.all([db ? keyGuessBlocked(db, request) : false, resolve()]);
  if (blocked) return { blocked: true }; // even a right key: otherwise guessing could go on
  if (!who && db) recordKeyFailure(db, request, ctx, given);
  return who;
}

export const tooManyWrongKeys = () => json(429, { error: {
  message: `Too many wrong API keys from your network. Wait ${KEY_BLOCK_SECONDS / 60} minutes, then try again with the right key.`,
  type: "authentication_error", code: "too_many_wrong_keys" } }, { "Retry-After": String(KEY_BLOCK_SECONDS), "x-should-retry": "false", ...NO_STORE });

// The owner's account id for master-key requests (cached 5 min). No owner account yet -> user 0, as before.
let OWNER_CACHE = { email: null, id: 0, until: 0 };
async function ownerAccount(env) {
  const email = ownerEmail(env);
  if (!email || !env.LOGS_DB) return { user_id: 0, email: "owner" };
  const now = Date.now();
  if (OWNER_CACHE.email !== email || OWNER_CACHE.until < now) {
    const row = await env.LOGS_DB.prepare("SELECT id FROM users WHERE email = ? AND is_admin = 1").bind(email).first().catch(() => null);
    OWNER_CACHE = { email, id: row?.id || 0, until: now + (row ? 5 * 60e3 : 30e3) };
  }
  return { user_id: OWNER_CACHE.id, email: OWNER_CACHE.id ? email : "owner" };
}

// ---- Master key check for admin pages (browser Basic login: any username, password = MASTER_KEY) --
function sameSecret(given, expected) {
  if (!expected || given.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < given.length; i++) diff |= given.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}

// The key a request presents for the admin pages: Bearer, or the password of a browser Basic login.
function presentedKey(request) {
  const header = request.headers.get("Authorization") || "";
  if (/^Bearer\s+/i.test(header)) return header.replace(/^Bearer\s+/i, "");
  if (!/^Basic\s+/i.test(header)) return header;
  try {
    const decoded = atob(header.replace(/^Basic\s+/i, ""));
    return decoded.slice(decoded.indexOf(":") + 1);
  } catch {
    return header;
  }
}

// ---- Who is looking ---------------------------------------------------------------------------
// admin = the master key (browser Basic login or Bearer) or a logged-in admin account (users.is_admin).
// owner = the master key or the owner's account: only they can make or remove admins.
// Everyone else sees public pages only.
// A wrong master key counts toward the IP's wrong-key limit; once over it, the master key isn't checked
// at all (blocked: true) until the window passes. Logging in with an admin account still works.
export async function viewer(request, env, ctx) {
  const db = env.LOGS_DB;
  const hasKey = Boolean(request.headers.get("Authorization"));
  const [user, blocked] = await Promise.all([
    db ? sessionUser(request, db) : null,
    hasKey && db ? keyGuessBlocked(db, request) : false,
  ]);
  let master = false;
  if (hasKey && !blocked) {
    const given = presentedKey(request);
    master = sameSecret(given, env.MASTER_KEY);
    if (!master && db && ctx) recordKeyFailure(db, request, ctx, given);
  }
  return { user, admin: master || isAdmin(user), owner: master || isOwner(user, env), blocked };
}
