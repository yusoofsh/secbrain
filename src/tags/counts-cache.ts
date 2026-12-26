/**
 * GET /tags?counts=1 response cache, in KV.
 *
 * The counts route caps its scan at TAG_COUNTS_SCAN_LIMIT (5,000) rows and tallies
 * per-tag counts in JS. The scan is bounded, but it still runs on every
 * project-detail open, and rows_read is min(readable rows, 5,000) — the cap is hit
 * on any brain past 5,000 entries, so reopening the detail view spends D1's free
 * read allowance the same way /stats did before src/lib/stats-cache.ts.
 *
 * The key is derived from the caller's resolved scope clause and bindings, so one
 * caller's cached tally is never served to a caller who reads a different set of
 * workspaces. Every KV failure reads as a miss and never fails the request.
 *
 * The value carries the BODY and the `approx` flag together, because the
 * X-Counts-Approximate header has to survive a cache hit: whether the scan hit its
 * cap is a property of the scan that produced the body, not of the request that
 * reads it back.
 *
 * The TTL bounds KV writes too: at most one write per TTL per distinct scope, which
 * stays inside the Free-plan write budget the stats and prompt-capsule caches spend.
 */
import type { Env } from "../env";
import type { ScopeClause } from "../lib/scope";
import { sha256Hex } from "../prompt-capsule/etag";

export const TAG_COUNTS_CACHE_TTL_SECONDS = 600;

const CACHE_PREFIX = "tags:counts:v1:";

export interface TagCount {
  tag: string;
  count: number;
}

export interface CachedTagCounts {
  body: TagCount[];
  /** The producing scan hit TAG_COUNTS_SCAN_LIMIT, so the counts undercount. */
  approx: boolean;
}

async function tagCountsCacheKey(scope: ScopeClause): Promise<string> {
  return `${CACHE_PREFIX}${await sha256Hex(JSON.stringify([scope.clause, scope.bindings]))}`;
}

export async function readCachedTagCounts(env: Env, scope: ScopeClause): Promise<CachedTagCounts | null> {
  try {
    const raw = await env.OAUTH_KV.get(await tagCountsCacheKey(scope));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    const { body, approx } = parsed as Record<string, unknown>;
    if (!Array.isArray(body)) return null;
    return { body: body as TagCount[], approx: approx === true };
  } catch {
    return null;
  }
}

export async function writeCachedTagCounts(env: Env, scope: ScopeClause, cached: CachedTagCounts): Promise<void> {
  try {
    await env.OAUTH_KV.put(
      await tagCountsCacheKey(scope),
      JSON.stringify(cached),
      { expirationTtl: TAG_COUNTS_CACHE_TTL_SECONDS },
    );
  } catch {
    console.error("Tag counts cache write failed (non-fatal)");
  }
}
