/**
 * POST /push/subscribe is workspace-scoped on write. The endpoint_hash is
 * globally unique, so without an ownership predicate a second workspace could
 * re-home a device that already belongs to the first — stealing its
 * notifications. Real SQLite so the ON CONFLICT ... DO UPDATE ... WHERE is
 * checked as real SQL, exactly as src/routes/push.ts issues it.
 */
import { describe, it, expect, afterEach, vi } from "vitest";
import worker from "../../src/index";
import { makeSqliteD1, type SqliteD1 } from "../helpers/sqlite-d1";
import { makeTestEnv, makeMemoryKV } from "../helpers/make-env";
import { req } from "../helpers/make-request";
import { initializeDatabase, resetDatabaseInit } from "../../src/db/init";
import { ensureTenantBootstrap } from "../../src/lib/tenancy";
import { createMember } from "../../src/lib/team-admin";
import { setDbReady } from "../../src/runtime/state";
import type { Env } from "../../src/env";

const ctx = { waitUntil: (_: Promise<unknown>) => {} } as any;

let sq: SqliteD1 | null = null;
afterEach(() => { sq?.close(); sq = null; setDbReady(false); vi.restoreAllMocks(); });

const ENDPOINT = "https://push.example.com/owner-e";
const KEYS_A = {
  p256dh: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
  auth: "BTBZMqHH6r4Tts7J_aSIgg",
};
const KEYS_B = {
  p256dh: "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB",
  auth: "CCCCCCCCCCCCCCCCCCCCCC",
};

async function setup() {
  const s = makeSqliteD1();
  sq = s;
  resetDatabaseInit();
  const env = makeTestEnv(undefined, { DB: s.db as unknown as Env["DB"], OAUTH_KV: makeMemoryKV() });
  await initializeDatabase(env);
  await ensureTenantBootstrap(env);
  setDbReady(true);
  return { s, env };
}

describe("POST /push/subscribe endpoint ownership", () => {
  it("refuses an endpoint another workspace owns and leaves the owner's row and keys intact", async () => {
    const { s, env } = await setup();
    const a = await createMember(env, { name: "Ada" });
    const b = await createMember(env, { name: "Bob" });

    const first = await worker.fetch(
      req("POST", "/push/subscribe", { token: a.token, body: { subscription: { endpoint: ENDPOINT, keys: KEYS_A } } }),
      env,
      ctx,
    );
    expect(first.status).toBe(200);
    expect((await first.json() as any).ok).toBe(true);

    // Same endpoint, a different identity: refused, not re-homed.
    const second = await worker.fetch(
      req("POST", "/push/subscribe", { token: b.token, body: { subscription: { endpoint: ENDPOINT, keys: KEYS_B } } }),
      env,
      ctx,
    );
    expect(second.status).toBe(409);
    const body = await second.json() as any;
    expect(body.ok).toBe(false);
    expect(typeof body.error).toBe("string");

    const rows = (await s.db.prepare(`SELECT workspace_id, subscription_json FROM push_subscriptions`).all()).results as any[];
    expect(rows).toHaveLength(1);
    expect(rows[0].workspace_id).toBe(a.member.personalWorkspaceId);
    expect(rows[0].workspace_id).not.toBe(b.member.personalWorkspaceId);
    expect(JSON.parse(rows[0].subscription_json).keys).toEqual(KEYS_A);
  });

  it("still lets the same workspace re-subscribe its own endpoint", async () => {
    const { s, env } = await setup();
    const a = await createMember(env, { name: "Ada" });

    await worker.fetch(
      req("POST", "/push/subscribe", { token: a.token, body: { subscription: { endpoint: ENDPOINT, keys: KEYS_A }, content_free: false } }),
      env,
      ctx,
    );
    const again = await worker.fetch(
      req("POST", "/push/subscribe", { token: a.token, body: { subscription: { endpoint: ENDPOINT, keys: KEYS_A }, content_free: true } }),
      env,
      ctx,
    );
    expect(again.status).toBe(200);

    const rows = (await s.db.prepare(`SELECT content_free FROM push_subscriptions`).all()).results as any[];
    expect(rows).toHaveLength(1);
    expect(rows[0].content_free).toBe(1);
  });
});
