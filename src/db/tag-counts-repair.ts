import type { Env } from "../env";
import { ftsErrorMessage } from "./fts-repair";
import {
  TAG_COUNTS_TABLE_DDL,
  TAG_COUNTS_INSERT_TRIGGER_DDL,
  TAG_COUNTS_UPDATE_TRIGGER_DDL,
  TAG_COUNTS_DELETE_TRIGGER_DDL,
  TAG_COUNTS_SEED_SQL,
} from "./init";

// The tag_counts counterpart of src/db/entry-counts-repair.ts. Its triggers fire inside the same
// guarded entries statement, so a manually dropped table would otherwise fail every entries write
// in this isolate until the next cold start recreates it. Repair on the hot path, retry once.
//
// Unlike the entry_counts and FTS repairs there is no liveness probe for the dependency the
// caught error did NOT name: one retry heals the table the error identifies, and a second broken
// dependency heals on the next write. A manually dropped table is the only way a trigger fails
// this way, and two such drops at once is not a state worth an extra query on every retry.
const MISSING_TAG_COUNTS_TABLE_PATTERN = /no such table:\s*(?:main\.)?tag_counts\b/i;

export function isTagCountsFailure(e: unknown): boolean {
  return MISSING_TAG_COUNTS_TABLE_PATTERN.test(ftsErrorMessage(e));
}

/**
 * The table, its three triggers and a fresh GROUP BY seed are recreated together in ONE atomic
 * batch, the same shape applySchema uses to create it the first time. "Already exists" (a racing
 * isolate's repair or applySchema's own creation batch won first) is a no-op, not an error.
 */
export async function repairTagCounts(env: Env): Promise<void> {
  try {
    await env.DB.batch([
      env.DB.prepare(TAG_COUNTS_TABLE_DDL),
      env.DB.prepare(TAG_COUNTS_INSERT_TRIGGER_DDL),
      env.DB.prepare(TAG_COUNTS_UPDATE_TRIGGER_DDL),
      env.DB.prepare(TAG_COUNTS_DELETE_TRIGGER_DDL),
      env.DB.prepare(TAG_COUNTS_SEED_SQL),
    ]);
  } catch (e) {
    if (!/table tag_counts already exists/i.test(ftsErrorMessage(e))) throw e;
  }
}
