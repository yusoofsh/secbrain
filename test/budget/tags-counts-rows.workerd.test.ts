/**
 * GET /tags?counts=1 rows_read on workerd: the count scan is capped at 5,000 rows and
 * runs on every project-detail open, so on a brain past the cap every open reads 5,000
 * rows from entries. The KV tally cache (src/tags/counts-cache.ts) makes the second and
 * every later call serve from KV with no entries rows at all.
 *
 * "miss" is the first counts call with the vocabulary already warm, so it is the count
 * scan alone; "hit" is the second, after the deferred put has landed. Rows are counted
 * for statements that read `entries` (meterD1); the ~13 rows identity resolution reads
 * on every request are excluded, since the cache is about the count scan and not auth.
 * Opt-in: EVAL_WORKERD=1 (boots a local workerd D1, no Cloudflare account).
 *
 * BEFORE is origin/main's uncached shape measured by this same harness with
 * src/routes/entries.ts reverted and src/tags/counts-cache.ts removed, so miss == hit
 * == min(rows, 5000).
 */
import { afterAll, describe, expect, it } from "vitest";
import { openD1 } from "../eval/d1";
import { cleanTemp } from "../helpers/tmp";
import { meterD1 } from "./t1-meter";
import { makeMemoryKV, makeTestEnv } from "../helpers/make-env";
import worker from "../../src/index";
import { initializeDatabase, resetDatabaseInit } from "../../src/db/init";
import { ensureTenantBootstrap } from "../../src/lib/tenancy";
import type { Env } from "../../src/env";

afterAll(cleanTemp);

const CAP = 5000;
const BEFORE: Record<number, { miss: number; hit: number }> = {
  1000: { miss: 1003, hit: 1003 },
  6000: { miss: 5002, hit: 5002 },
};

describe.runIf(process.env.EVAL_WORKERD === "1")("tags counts rows_read on workerd", () => {
  for (const N of [1000, 6000]) {
    it(`serves the second counts call from KV with zero entries rows at ${N}`, async () => {
      const d1 = await openD1("workerd");
      try {
        resetDatabaseInit();
        const kv = makeMemoryKV();
        const boot = makeTestEnv(undefined, { DB: d1.db as any, OAUTH_KV: kv });
        await initializeDatabase(boot);
        const ws = (await ensureTenantBootstrap(boot)).ownerPersonalWorkspaceId;
        const now = Date.now();
        for (let start = 0; start < N; start += 2000) {
          await d1.db.prepare(`INSERT INTO entries (id, content, tags, source, created_at, vector_ids, workspace_id, actor_id)
            WITH RECURSIVE c(x) AS (SELECT ? UNION ALL SELECT x+1 FROM c WHERE x < ?)
            SELECT 'e'||x, 'memory '||x, '["work"]', 'api', ?, '[]', ?, '' FROM c`).bind(start + 1, Math.min(start + 2000, N), now, ws).run();
        }

        const { db: metered, meter } = meterD1(d1.db as unknown as D1Database);
        const env = makeTestEnv(undefined, { DB: metered as unknown as Env["DB"], OAUTH_KV: kv });
        let pending: Promise<unknown>[] = [];
        const ctx = { waitUntil: (p: Promise<unknown>) => { pending.push(p); } } as unknown as ExecutionContext;
        const settle = async () => { while (pending.length) { const b = pending; pending = []; await Promise.all(b); } };
        const entriesRowsOf = async (path: string) => {
          meter.reset();
          const res = await worker.fetch(new Request(`http://localhost${path}`, { headers: { Authorization: "Bearer test-token" } }), env, ctx);
          expect(res.status).toBe(200);
          await res.text();
          return meter.statements
            .filter(s => /\bFROM entries\b/i.test(s.sql))
            .reduce((n, s) => n + s.rows_read, 0);
        };

        await entriesRowsOf("/tags"); // warms the KV vocabulary, not the counts tally
        await settle();
        const miss = await entriesRowsOf("/tags?counts=1");
        await settle();
        const hit = await entriesRowsOf("/tags?counts=1");

        console.log(JSON.stringify({ N, miss, hit, cap: CAP, before: BEFORE[N] }));
        const before = BEFORE[N];
        expect(before.hit).toBe(before.miss); // uncached: a repeat costs the scan again
        expect(before.miss).toBeGreaterThanOrEqual(Math.min(N, CAP));
        expect(miss).toBeGreaterThanOrEqual(Math.min(N, CAP)); // a miss still pays the scan
        expect(miss).toBeLessThanOrEqual(CAP + 10);
        expect(hit).toBe(0); // a hit pays no entries rows at all
      } finally {
        await d1.close();
      }
    }, 600_000);
  }
});
