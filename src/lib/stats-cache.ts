/**
 * GET /stats response cache, in KV.
 *
 * /stats scans the whole entries table several times per call (json_each over every
 * tag, a corpus-wide CASE sum), about 23k rows read per call. A dashboard that polls it
 * spent most of D1's 5M/day free allowance on it. The numbers are a dashboard summary,
 * so a short TTL is the right staleness.
 *
 * The key is derived from the caller's resolved scope clause and bindings, so one
 * admin's cached body is never served to a caller who reads a different set of
 * workspaces. Every KV failure reads as a miss and never fails the request.
 *
 * The TTL bounds KV writes too: at most one write per TTL per distinct scope, which
 * stays inside the Free-plan write budget the prompt-capsule cache also spends.
 */
import type { Env } from "../env";
import type { ScopeClause } from "./scope";
import { sha256Hex } from "../prompt-capsule/etag";

export const STATS_CACHE_TTL_SECONDS = 600;

const CACHE_PREFIX = "stats:v1:";

async function statsCacheKey(scope: ScopeClause): Promise<string> {
  return `${CACHE_PREFIX}${await sha256Hex(JSON.stringify([scope.clause, scope.bindings]))}`;
}

export async function readCachedStats(env: Env, scope: ScopeClause): Promise<Record<string, unknown> | null> {
  try {
    const raw = await env.OAUTH_KV.get(await statsCacheKey(scope));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export async function writeCachedStats(env: Env, scope: ScopeClause, body: Record<string, unknown>): Promise<void> {
  try {
    await env.OAUTH_KV.put(await statsCacheKey(scope), JSON.stringify(body), { expirationTtl: STATS_CACHE_TTL_SECONDS });
  } catch {
    console.error("Stats cache write failed (non-fatal)");
  }
}

/**
 * Drop the caller's cached body after a repair that changes `unvectorized` or
 * `unclassified`, so the button that just ran shows its effect. Another scope's body
 * expires on its own TTL.
 */
export async function invalidateCachedStats(env: Env, scope: ScopeClause): Promise<void> {
  try {
    await env.OAUTH_KV.delete(await statsCacheKey(scope));
  } catch {
    console.error("Stats cache invalidation failed (non-fatal)");
  }
}
