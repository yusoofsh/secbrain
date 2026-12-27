/**
 * GET /stats, the "already digested?" half of digest_candidates, and what it costs.
 *
 * Once the candidate tags are chosen, /stats has to drop the ones that already
 * have a synthesized digest. That used to be one existence query PER candidate
 * — up to ten statement bills for one question — after the candidate scan had
 * already run. It is one statement now, and these tests hold both halves of
 * that: the single statement is pinned by counting the prepared statements off
 * the binding, and the answer is pinned against the per-tag semantics the loop
 * used, run for real so a quoting or wildcard drift in the collapsed SQL shows
 * up as a wrong candidate list rather than a string that merely looks right.
 *
 * Real SQLite, not d1-mock: the mock matches query text, so it cannot evaluate
 * the LIKE patterns this change has to preserve. The escaped-tag cases below
 * (`_`, `%`, `"`) exist exactly because a mock that decodes tags cannot see
 * them.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import worker from "../../src/index";
import { makeSqliteD1, type SqliteD1 } from "../helpers/sqlite-d1";
import { makeTestEnv, makeMemoryKV } from "../helpers/make-env";
import { resetDatabaseInit, initializeDatabase } from "../../src/db/init";
import { ensureTenantBootstrap } from "../../src/lib/tenancy";
import { compressionEligibilitySql, isTopicTagSql, COMPRESSION_MIN_AGE_MS } from "../../src/compression/eligibility";
import { tagLikePattern, TAG_LIKE_ESCAPE } from "../../src/memory/tag-sql";
import type { Env } from "../../src/env";

const BASE = "http://localhost";
const ALICE = "test-token";
/** An hour ago: past the existence check's 1-day cutoff, inside compression's 60-day one. */
const SEEDED_AT = Date.now() - 3600_000;

let pending: Promise<unknown>[] = [];
const ctx = { waitUntil: (p: Promise<unknown>) => { pending.push(p); } } as unknown as ExecutionContext;

let sqlite: SqliteD1;
let env: Env;
let aliceWs = "";
let aliceId = "";

const call = (path: string) =>
  worker.fetch(new Request(`${BASE}${path}`, { headers: { Authorization: `Bearer ${ALICE}` } }), env, ctx);

function seed(id: string, tags: string[]) {
  sqlite.db
    .prepare(`INSERT INTO entries (id, content, tags, source, created_at, updated_at, vector_ids, workspace_id, actor_id) VALUES (?, ?, ?, 'test', ?, ?, '[]', ?, ?)`)
    .bind(id, `note ${id}`, JSON.stringify(tags), SEEDED_AT, SEEDED_AT, aliceWs, aliceId)
    .run();
}

/** `count` eligible rows carrying `tags`, all on the captured personal workspace. */
function seedMany(prefix: string, tags: string[], count: number) {
  for (let i = 0; i < count; i++) seed(`${prefix}-${i}`, tags);
}

beforeEach(async () => {
  resetDatabaseInit();
  pending = [];
  sqlite = makeSqliteD1();
  env = makeTestEnv(undefined, { DB: sqlite.db as unknown as Env["DB"], OAUTH_KV: makeMemoryKV() });
  await initializeDatabase(env);
  const roots = await ensureTenantBootstrap(env);
  aliceWs = roots.ownerPersonalWorkspaceId;
  aliceId = roots.ownerUserId;
});

afterEach(() => sqlite?.close());

async function stats(): Promise<any> {
  const res = await call("/stats");
  expect(res.status).toBe(200);
  return res.json();
}

/**
 * The candidate query as the route issues it, then the OLD per-tag existence
 * loop verbatim — the reference the collapsed statement must agree with.
 * Seeded rows all live on the one workspace, so binding that alone reads the
 * same rows the route's wider scope does.
 */
async function expectedDigestCandidates(): Promise<{ tag: string; count: number }[]> {
  const cutoff = Date.now() - 86400000;
  const candidates = (await sqlite.db.prepare(`
    SELECT value as tag, COUNT(*) as count
    FROM entries, json_each(entries.tags)
    WHERE ${isTopicTagSql()}
      AND entries.tags NOT LIKE '%"rolled-up"%'
      AND entries.tags NOT LIKE '%"synthesized"%'
      AND entries.tags NOT LIKE '%"auto-pattern"%'
      AND entries.tags NOT LIKE '%"auto-insight"%'
      AND ${compressionEligibilitySql("entries.")}
      AND entries.workspace_id IN (?)
    GROUP BY value
    HAVING count > 10
    ORDER BY count DESC
    LIMIT 10
  `).bind(Date.now() - COMPRESSION_MIN_AGE_MS, aliceWs).all()).results as { tag: string; count: number }[];

  const out: { tag: string; count: number }[] = [];
  for (const row of candidates) {
    const existing = await sqlite.db.prepare(
      `SELECT id FROM entries WHERE tags LIKE '%"synthesized"%' AND tags LIKE ? ${TAG_LIKE_ESCAPE} AND created_at > ? AND workspace_id IN (?) LIMIT 1`
    ).bind(tagLikePattern(row.tag), cutoff, aliceWs).first();
    if (!existing) out.push(row);
  }
  return out;
}

/** tag → count, so tie order in the candidate query cannot flake the assertion. */
const byTag = (rows: { tag: string; count: number }[]) =>
  Object.fromEntries([...rows].sort((a, b) => a.tag.localeCompare(b.tag)).map(r => [r.tag, r.count]));

describe("GET /stats digest-candidate existence check", () => {
  it("costs one statement no matter how many candidates there are", async () => {
    // Ten candidates, the cap. Before the collapse this was ten existence
    // statements; the pin is what stops a future edit from reintroducing the loop.
    for (let t = 0; t < 10; t++) seedMany(`cand-${t}`, [`topic-${t}`], 11);

    const prepare = vi.spyOn(env.DB, "prepare");
    await stats();
    const sql = prepare.mock.calls.map(c => String(c[0]));
    prepare.mockRestore();

    // The summary and candidate queries also name `synthesized`, but negated;
    // only the existence check asks whether a row HAS it.
    const existence = sql.filter(s => s.includes(`'%"synthesized"%'`) && !s.includes("NOT LIKE"));
    expect(existence).toHaveLength(1);

    // One statement, but it must still be the same cheap shape: a correlated
    // seek on the workspace/created index per candidate, not a full scan of
    // entries dressed up as a single statement.
    const n = (existence[0].match(/\?/g) ?? []).length;
    const plan: any = await (sqlite.db as any)
      .prepare(`EXPLAIN QUERY PLAN ${existence[0]}`)
      .bind(...Array(n).fill("x"))
      .all();
    const details = (plan.results as any[]).map(r => r.detail).join("\n");
    expect(details).toMatch(/SEARCH e .*INDEX idx_entries_workspace_created/);
    expect(details).not.toMatch(/SCAN entries/);
  });

  it("agrees with the per-tag existence semantics, escaping included", async () => {
    // has a synthesized digest → dropped
    seedMany("work", ["work"], 11);
    seed("work-synth", ["work", "synthesized"]);

    // no synthesized digest → kept
    seedMany("alone", ["alone"], 11);

    // `_` is a LIKE wildcard: synthesized sits on `q3-planning`, so an
    // unescaped pattern would wrongly drop the `q3_planning` candidate.
    seedMany("under", ["q3_planning"], 11);
    seedMany("under-dash", ["q3-planning", "synthesized"], 11);

    // `%` likewise: synthesized sits on `pctXtag`, not `pct%tag`.
    seedMany("pct", ["pct%tag"], 11);
    seedMany("pct-x", ["pctXtag", "synthesized"], 11);

    // A tag containing `"` is stored escaped in the JSON text, which the LIKE
    // pattern deliberately (and historically) does not match: the candidate
    // survives even though a synthesized row carries it. Collapsing onto the
    // decoded json_each value instead would silently change this.
    seedMany("quote", ['a"b'], 11);
    seed("quote-synth", ['a"b', "synthesized"]);

    const body = await stats();
    const actual = byTag(body.digest_candidates);

    // Pinned directly, so the reference below cannot ratify a shared mistake
    // about which of these tags should survive.
    expect(actual).toEqual({ alone: 11, "q3_planning": 11, "pct%tag": 11, 'a"b': 11 });
    expect(actual).toEqual(byTag(await expectedDigestCandidates()));
  });

  it("keeps every candidate when nothing has been digested yet", async () => {
    seedMany("work", ["work"], 11);
    seedMany("alone", ["alone"], 11);

    const body = await stats();
    expect(byTag(body.digest_candidates)).toEqual({ alone: 11, work: 11 });
  });
});
