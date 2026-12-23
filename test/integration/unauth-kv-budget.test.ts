/**
 * Unauthenticated KV writes are bounded (security/fixes).
 *
 * POST /oauth/register and POST /auth/passkey/login/options each write a KV key
 * with no credential, so an unauthenticated loop could exhaust the account-wide
 * daily KV write quota that OAuth grants, config, the stats cache and
 * integrations also need. Both now pass through reserveUnauthKvWrites
 * (src/lib/unauth-kv-budget.ts), which caps them at MAX_UNAUTH_KV_WRITES_PER_DAY
 * per UTC day and answers 429 past it, without writing anything more.
 *
 * The real @cloudflare/workers-oauth-provider serves /oauth/register, so this
 * file stubs `cloudflare:workers` and un-mocks the provider (as
 * test/integration/oauth-client-expiry.test.ts does): the allowed registrations
 * must really be 201s, otherwise "not 429" would pass on a 404.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({ WorkerEntrypoint: class {} }));
vi.unmock("@cloudflare/workers-oauth-provider");
import worker from "../../src/index";
import { MAX_UNAUTH_KV_WRITES_PER_DAY, UNAUTH_KV_WRITE_COUNT_KEY } from "../../src/lib/unauth-kv-budget";
import { ensureOAuthNoExpiryMigration, resetOAuthNoExpiryMigrationLatch } from "../../src/oauth/no-expiry-migration";
import { makeMemoryKV, makeTestEnv } from "../helpers/make-env";
import type { Env } from "../../src/env";

const ctx = { waitUntil: (_p: Promise<unknown>) => {}, passThroughOnException() {} } as unknown as ExecutionContext;
const ORIGIN = "https://brain.example";

function postJson(path: string, body: unknown): Request {
  return new Request(`${ORIGIN}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("unauthenticated KV writes are bounded", () => {
  let kv: KVNamespace;
  let env: Env;

  beforeEach(async () => {
    // A fresh KV per test: the counter is one shared key, so a KV reused across
    // tests would leave the second test already at the cap.
    kv = makeMemoryKV();
    env = makeTestEnv(undefined, { OAUTH_KV: kv });
    // Settle the OAuth no-expiry migration before anything is measured: worker.fetch
    // starts it off the response path, and its one write would otherwise land inside
    // the put-count windows below.
    resetOAuthNoExpiryMigrationLatch();
    await ensureOAuthNoExpiryMigration(env);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("stops POST /oauth/register at the cap, and writes nothing after it", async () => {
    const register = () =>
      worker.fetch(
        postJson("/oauth/register", {
          redirect_uris: ["https://client.example/cb"],
          client_name: "Claude",
          token_endpoint_auth_method: "none",
        }),
        env,
        ctx,
      );

    const first = await register();
    expect(first.status).toBe(201);

    const putSpy = vi.spyOn(kv as unknown as { put: (...args: unknown[]) => Promise<void> }, "put");
    for (let i = 1; i < MAX_UNAUTH_KV_WRITES_PER_DAY; i++) {
      expect((await register()).status).not.toBe(429);
    }
    const writesAtCap = putSpy.mock.calls.length;

    const refused = await register();
    expect(refused.status).toBe(429);
    const body = (await refused.json()) as { ok: boolean; error: string };
    expect(body.ok).toBe(false);
    expect(Number(refused.headers.get("Retry-After"))).toBeGreaterThan(0);

    // The cap is a cap: the refused request wrote nothing, and the recorded count
    // stopped at the maximum instead of climbing.
    expect(putSpy.mock.calls.length).toBe(writesAtCap);
    expect(JSON.parse((await kv.get(UNAUTH_KV_WRITE_COUNT_KEY)) as string)).toEqual({
      date: expect.any(String),
      count: MAX_UNAUTH_KV_WRITES_PER_DAY,
    });
  });

  it("stops POST /auth/passkey/login/options at the cap, and writes nothing after it", async () => {
    const loginOptions = () => worker.fetch(postJson("/auth/passkey/login/options", {}), env, ctx);

    const first = await loginOptions();
    expect(first.status).toBe(200);

    const putSpy = vi.spyOn(kv as unknown as { put: (...args: unknown[]) => Promise<void> }, "put");
    for (let i = 1; i < MAX_UNAUTH_KV_WRITES_PER_DAY; i++) {
      expect((await loginOptions()).status).not.toBe(429);
    }
    const writesAtCap = putSpy.mock.calls.length;

    const refused = await loginOptions();
    expect(refused.status).toBe(429);
    expect(Number(refused.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect(putSpy.mock.calls.length).toBe(writesAtCap);
  });
});
