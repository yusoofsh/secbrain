/**
 * tag_counts: the exact per-workspace tag counter GET /stats reads for top_tags in place of a
 * json_each scan. Real SQLite (test/helpers/sqlite-d1.ts), because trigger correctness is what the
 * string-matching D1 mock cannot evaluate. Every case compares the counter with the json_each
 * query it replaces.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { initializeDatabase, resetDatabaseInit } from "../../src/db/init";
import { repairTagCounts } from "../../src/db/tag-counts-repair";
import { makeSqliteD1, type SqliteD1 } from "../helpers/sqlite-d1";
import { makeTestEnv, makeMemoryKV } from "../helpers/make-env";
import type { Env } from "../../src/env";

let d1: SqliteD1;
const envFor = (sqlite: SqliteD1): Env =>
  makeTestEnv(undefined, { DB: sqlite.db as unknown as D1Database, OAUTH_KV: makeMemoryKV() });

type Rows = { workspace_id: string; tag: string; n: number }[];

async function counter(sqlite: SqliteD1): Promise<Rows> {
  const { results } = await sqlite.db.prepare(
    `SELECT workspace_id, tag, n FROM tag_counts WHERE n > 0 ORDER BY workspace_id, tag`,
  ).all() as { results: Rows };
  return results;
}

async function truth(sqlite: SqliteD1): Promise<Rows> {
  const { results } = await sqlite.db.prepare(
    `SELECT entries.workspace_id AS workspace_id, j.value AS tag, count(*) AS n
     FROM entries, json_each(CASE WHEN json_valid(entries.tags) THEN entries.tags ELSE '[]' END) AS j
     GROUP BY entries.workspace_id, j.value ORDER BY entries.workspace_id, j.value`,
  ).all() as { results: Rows };
  return results;
}

async function insertEntry(sqlite: SqliteD1, id: string, workspaceId: string, tags: string): Promise<void> {
  await sqlite.db.prepare(
    `INSERT INTO entries (id, content, tags, source, created_at, vector_ids, workspace_id) VALUES (?, 'memory', ?, 'api', 1, '[]', ?)`,
  ).bind(id, tags, workspaceId).run();
}

describe("tag_counts triggers, against real SQLite", () => {
  beforeEach(() => {
    d1 = makeSqliteD1();
  });
  afterEach(() => d1?.close());

  it("matches the json_each result after inserts across workspaces", async () => {
    await insertEntry(d1, "a1", "ws-a", '["work","react"]');
    await insertEntry(d1, "a2", "ws-a", '["work"]');
    await insertEntry(d1, "b1", "ws-b", '["work","kind:note"]');

    expect(await counter(d1)).toEqual(await truth(d1));
    expect(await counter(d1)).toContainEqual({ workspace_id: "ws-a", tag: "work", n: 2 });
  });

  it("follows a tag edit", async () => {
    await insertEntry(d1, "a1", "ws-a", '["work","react"]');
    await d1.db.prepare(`UPDATE entries SET tags = '["work","svelte"]' WHERE id = 'a1'`).run();

    expect(await counter(d1)).toEqual(await truth(d1));
    expect((await counter(d1)).map(r => r.tag)).toEqual(["svelte", "work"]);
  });

  it("follows a workspace move", async () => {
    await insertEntry(d1, "a1", "ws-a", '["work"]');
    await d1.db.prepare(`UPDATE entries SET workspace_id = 'ws-b' WHERE id = 'a1'`).run();

    expect(await counter(d1)).toEqual(await truth(d1));
    expect(await counter(d1)).toEqual([{ workspace_id: "ws-b", tag: "work", n: 1 }]);
  });

  it("follows a delete", async () => {
    await insertEntry(d1, "a1", "ws-a", '["work"]');
    await insertEntry(d1, "a2", "ws-a", '["work"]');
    await d1.db.prepare(`DELETE FROM entries WHERE id = 'a1'`).run();

    expect(await counter(d1)).toEqual(await truth(d1));
  });

  it("writes nothing for an update that leaves tags and workspace alone", async () => {
    await insertEntry(d1, "a1", "ws-a", '["work"]');
    const before = (await d1.db.prepare(`SELECT total_changes() AS n`).first() as { n: number }).n;
    await d1.db.prepare(`UPDATE entries SET recall_count = recall_count + 1, tags = '["work"]' WHERE id = 'a1'`).run();
    const after = (await d1.db.prepare(`SELECT total_changes() AS n`).first() as { n: number }).n;

    // One row for the entries UPDATE itself and none for tag_counts.
    expect(after - before).toBe(1);
  });

  it("never fails an entries write on malformed tags", async () => {
    await insertEntry(d1, "bad", "ws-a", "not json");
    await insertEntry(d1, "ok", "ws-a", '["work"]');
    await d1.db.prepare(`DELETE FROM entries WHERE id = 'bad'`).run();

    expect(await counter(d1)).toEqual([{ workspace_id: "ws-a", tag: "work", n: 1 }]);
  });
});

describe("tag_counts creation and repair", () => {
  beforeEach(() => {
    d1 = makeSqliteD1();
    resetDatabaseInit();
  });
  afterEach(() => d1?.close());

  async function dropTagCounts(sqlite: SqliteD1): Promise<void> {
    for (const t of ["tag_counts_insert", "tag_counts_update", "tag_counts_delete"]) {
      await sqlite.db.prepare(`DROP TRIGGER ${t}`).run();
    }
    await sqlite.db.prepare(`DROP TABLE tag_counts`).run();
  }

  it("seeds an upgraded brain from the rows it already holds", async () => {
    await dropTagCounts(d1);
    await insertEntry(d1, "a1", "ws-a", '["work","react"]');
    await insertEntry(d1, "a2", "ws-b", '["work"]');

    await initializeDatabase(envFor(d1));

    expect(await counter(d1)).toEqual(await truth(d1));
  });

  it("repairs a dropped table in one batch so entries writes succeed again", async () => {
    await insertEntry(d1, "a1", "ws-a", '["work"]');
    await d1.db.prepare(`DROP TABLE tag_counts`).run();
    await expect(insertEntry(d1, "a2", "ws-a", '["work"]')).rejects.toThrow(/no such table: main\.tag_counts/);

    // Dropping the table left its triggers behind, as a manual drop would; the repair recreates all of it.
    for (const t of ["tag_counts_insert", "tag_counts_update", "tag_counts_delete"]) {
      await d1.db.prepare(`DROP TRIGGER ${t}`).run();
    }
    await repairTagCounts(envFor(d1));
    await insertEntry(d1, "a3", "ws-a", '["work"]');

    expect(await counter(d1)).toEqual(await truth(d1));
  });
});
