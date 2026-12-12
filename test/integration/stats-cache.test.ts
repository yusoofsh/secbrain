import { describe, it, expect, beforeEach } from "vitest";
import worker from "../../src/index";
import { makeTestEnv, makeTestDb, makeMemoryKV } from "../helpers/make-env";
import { req } from "../helpers/make-request";
import type { Env } from "../../src/env";
import type { D1Mock } from "../helpers/d1-mock";

const ctx = { waitUntil: (_: Promise<any>) => {} } as any;

function entry(id: string) {
  return { id, content: `Content ${id}`, tags: "[]", source: "api", created_at: Date.now(), vector_ids: "[]", recall_count: 0, importance_score: 5 };
}

describe("GET /stats cache", () => {
  let env: Env;
  let db: D1Mock;

  beforeEach(() => {
    db = makeTestDb();
    env = makeTestEnv(db, { OAUTH_KV: makeMemoryKV() });
  });

  it("serves the second call from the cache instead of rescanning entries", async () => {
    db.entries.push(entry("a"));
    const first = await (await worker.fetch(req("GET", "/stats"), env, ctx)).json() as any;
    expect(first.count).toBe(1);

    db.entries.push(entry("b"));
    const second = await (await worker.fetch(req("GET", "/stats"), env, ctx)).json() as any;
    expect(second).toEqual(first);
  });

  it("drops the cached body after a repair endpoint runs", async () => {
    db.entries.push(entry("a"));
    await worker.fetch(req("GET", "/stats"), env, ctx);
    db.entries.push(entry("b"));
    await worker.fetch(req("POST", "/classify-pending"), env, ctx);
    const after = await (await worker.fetch(req("GET", "/stats"), env, ctx)).json() as any;
    expect(after.count).toBe(2);
  });

  it("falls back to D1 when KV fails", async () => {
    db.entries.push(entry("a"));
    const broken = {
      get: async () => { throw new Error("kv down"); },
      put: async () => { throw new Error("kv down"); },
      delete: async () => { throw new Error("kv down"); },
    };
    const res = await worker.fetch(req("GET", "/stats"), { ...env, OAUTH_KV: broken } as unknown as Env, ctx);
    expect(res.status).toBe(200);
    expect(((await res.json()) as any).count).toBe(1);
  });

  it("does not cache an unauthenticated call", async () => {
    const res = await worker.fetch(req("GET", "/stats", { token: null }), env, ctx);
    expect(res.status).toBe(401);
  });
});
