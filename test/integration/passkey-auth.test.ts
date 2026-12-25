import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import worker from "../../src/index";
import { resetDatabaseInit } from "../../src/db/init";
import { MAX_UNAUTH_KV_WRITES_PER_DAY, UNAUTH_KV_WRITE_COUNT_KEY, utcDate } from "../../src/lib/unauth-kv-budget";
import { SPENT_NONCE_PREFIX, resetLoginChallengeKeyCache } from "../../src/lib/passkey-challenge";
import { ensureOAuthNoExpiryMigration, resetOAuthNoExpiryMigrationLatch } from "../../src/oauth/no-expiry-migration";
import { makeMemoryKV, makeTestEnv } from "../helpers/make-env";
import { makeSqliteD1, type SqliteD1 } from "../helpers/sqlite-d1";
import { makePasskeyFixture } from "../helpers/webauthn-fixture";
import type { Env } from "../../src/env";

const ctx = { waitUntil: (_: Promise<any>) => {} } as any;
const ORIGIN = "https://brain.example";
const RP_ID = "brain.example";

describe("Passkey authentication", () => {
  let d1: SqliteD1;
  let env: Env;
  let kv: KVNamespace;

  beforeEach(async () => {
    resetDatabaseInit();
    d1 = makeSqliteD1();
    kv = makeMemoryKV();
    env = makeTestEnv(undefined, { DB: d1.db as unknown as D1Database, OAUTH_KV: kv });
    // Cold key cache: each test starts with an empty KV, so the first options
    // call creates the MAC key and the write counts are deterministic.
    resetLoginChallengeKeyCache();
    // Settle the OAuth no-expiry migration before anything is measured:
    // worker.fetch starts it off the response path, and its one KV write would
    // otherwise land inside a "writes nothing" window.
    resetOAuthNoExpiryMigrationLatch();
    await ensureOAuthNoExpiryMigration(env);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    d1?.close();
  });

  async function call(method: string, path: string, body?: unknown, token?: string | null) {
    const headers: Record<string, string> = {};
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await worker.fetch(
      new Request(`${ORIGIN}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
      env,
      ctx,
    );
    const data: any = await res.json().catch(() => ({}));
    return { res, data };
  }

  it("registers a passkey, signs in with it, lists it, and deletes it", async () => {
    const fixture = await makePasskeyFixture({ rpId: RP_ID, origin: ORIGIN });

    const options = await call("POST", "/auth/passkey/register/options", {}, env.AUTH_TOKEN);
    expect(options.res.status).toBe(200);
    expect(options.data.rp.id).toBe(RP_ID);
    expect(options.data.challenge).toBeTruthy();

    const registration = await fixture.makeRegistration(options.data.challenge);
    const verified = await call(
      "POST",
      "/auth/passkey/register/verify",
      { credential: registration, name: "Test key" },
      env.AUTH_TOKEN,
    );
    expect(verified.res.status).toBe(201);
    expect(verified.data.passkey.id).toBe(fixture.credentialId);
    expect(verified.data.passkey.name).toBe("Test key");

    const listed = await call("GET", "/auth/passkeys", undefined, env.AUTH_TOKEN);
    expect(listed.res.status).toBe(200);
    expect(listed.data.passkeys).toHaveLength(1);
    expect(listed.data.passkeys[0].id).toBe(fixture.credentialId);

    const loginOptions = await call("POST", "/auth/passkey/login/options", {});
    expect(loginOptions.res.status).toBe(200);
    expect(loginOptions.data.rpId).toBe(RP_ID);

    const assertion = await fixture.makeAssertion(loginOptions.data.challenge, 1);
    const login = await call("POST", "/auth/passkey/login/verify", { credential: assertion });
    expect(login.res.status).toBe(200);
    expect(login.data.ok).toBe(true);
    expect(login.data.token).toBeTruthy();

    // The session token authenticates ordinary REST routes.
    const list = await call("GET", "/list?n=1", undefined, login.data.token);
    expect(list.res.status).toBe(200);

    // And the passkey list route.
    const listedWithSession = await call("GET", "/auth/passkeys", undefined, login.data.token);
    expect(listedWithSession.res.status).toBe(200);
    expect(listedWithSession.data.passkeys).toHaveLength(1);

    // Logging out revokes the passkey session token.
    const logout = await call("POST", "/auth/passkey/logout", {}, login.data.token);
    expect(logout.res.status).toBe(200);
    const afterLogout = await call("GET", "/list?n=1", undefined, login.data.token);
    expect(afterLogout.res.status).toBe(401);

    // Deleting the passkey removes it and prevents further sign-in.
    const deleted = await call(
      "POST",
      "/auth/passkeys/delete",
      { id: fixture.credentialId },
      env.AUTH_TOKEN,
    );
    expect(deleted.res.status).toBe(200);
    const empty = await call("GET", "/auth/passkeys", undefined, env.AUTH_TOKEN);
    expect(empty.data.passkeys).toHaveLength(0);

    const loginOptions2 = await call("POST", "/auth/passkey/login/options", {});
    const assertion2 = await fixture.makeAssertion(loginOptions2.data.challenge, 2);
    const login2 = await call("POST", "/auth/passkey/login/verify", { credential: assertion2 });
    expect(login2.res.status).toBe(401);
  });

  it("rejects a login assertion with the wrong challenge", async () => {
    const fixture = await makePasskeyFixture({ rpId: RP_ID, origin: ORIGIN });
    const options = await call("POST", "/auth/passkey/register/options", {}, env.AUTH_TOKEN);
    await call(
      "POST",
      "/auth/passkey/register/verify",
      { credential: await fixture.makeRegistration(options.data.challenge) },
      env.AUTH_TOKEN,
    );
    const loginOptions = await call("POST", "/auth/passkey/login/options", {});
    const assertion = await fixture.makeAssertion("not-the-challenge", 1);
    const login = await call("POST", "/auth/passkey/login/verify", { credential: assertion });
    expect(login.res.status).toBe(400);
  });

  it("requires authentication to register or list passkeys", async () => {
    const options = await call("POST", "/auth/passkey/register/options", {});
    expect(options.res.status).toBe(401);
    const list = await call("GET", "/auth/passkeys");
    expect(list.res.status).toBe(401);
  });

  it("reports a suspended member for both a passkey session and a fresh sign-in", async () => {
    const fixture = await makePasskeyFixture({ rpId: RP_ID, origin: ORIGIN });
    const options = await call("POST", "/auth/passkey/register/options", {}, env.AUTH_TOKEN);
    await call(
      "POST",
      "/auth/passkey/register/verify",
      { credential: await fixture.makeRegistration(options.data.challenge) },
      env.AUTH_TOKEN,
    );
    const loginOptions = await call("POST", "/auth/passkey/login/options", {});
    const login = await call(
      "POST",
      "/auth/passkey/login/verify",
      { credential: await fixture.makeAssertion(loginOptions.data.challenge, 1) },
    );
    expect(login.res.status).toBe(200);

    const owner = await d1.db.prepare(`SELECT id FROM users WHERE role = 'admin' LIMIT 1`).first() as { id: string };
    await d1.db.prepare(`UPDATE users SET suspended = 1 WHERE id = ?`).bind(owner.id).run();

    const session = await call("GET", "/list?n=1", undefined, login.data.token);
    expect(session.res.status).toBe(401);
    expect(session.data.code).toBe("suspended");

    const loginOptions2 = await call("POST", "/auth/passkey/login/options", {});
    const login2 = await call(
      "POST",
      "/auth/passkey/login/verify",
      { credential: await fixture.makeAssertion(loginOptions2.data.challenge, 2) },
    );
    expect(login2.res.status).toBe(401);
    expect(login2.data.code).toBe("suspended");
  });

  async function registeredFixture() {
    const fixture = await makePasskeyFixture({ rpId: RP_ID, origin: ORIGIN });
    const options = await call("POST", "/auth/passkey/register/options", {}, env.AUTH_TOKEN);
    const verified = await call(
      "POST",
      "/auth/passkey/register/verify",
      { credential: await fixture.makeRegistration(options.data.challenge) },
      env.AUTH_TOKEN,
    );
    expect(verified.res.status).toBe(201);
    return fixture;
  }

  it("serves 500 login options with at most one KV write and no D1 access, and a real sign-in still succeeds", async () => {
    const fixture = await registeredFixture();

    const putSpy = vi.spyOn(kv as unknown as { put: (...args: unknown[]) => Promise<void> }, "put");
    const d1CallsBefore = d1.issued.length;
    for (let i = 0; i < 500; i++) {
      const res = await call("POST", "/auth/passkey/login/options", {});
      expect(res.res.status).toBe(200);
    }
    // One write creates the MAC key; every later challenge is signed with the
    // cached key. Options touches D1 not at all.
    expect(putSpy.mock.calls.length).toBe(1);
    expect(d1.issued.length).toBe(d1CallsBefore);
    putSpy.mockRestore();

    const loginOptions = await call("POST", "/auth/passkey/login/options", {});
    const login = await call(
      "POST",
      "/auth/passkey/login/verify",
      { credential: await fixture.makeAssertion(loginOptions.data.challenge, 1) },
    );
    expect(login.res.status).toBe(200);
    expect(login.data.token).toBeTruthy();
  });

  it("does not block passkey sign-in when the registration budget is exhausted", async () => {
    const fixture = await registeredFixture();

    // Spend the whole unauthenticated KV budget, as POST /oauth/register would.
    await kv.put(
      UNAUTH_KV_WRITE_COUNT_KEY,
      JSON.stringify({ date: utcDate(), count: MAX_UNAUTH_KV_WRITES_PER_DAY }),
    );

    const loginOptions = await call("POST", "/auth/passkey/login/options", {});
    expect(loginOptions.res.status).toBe(200);
    const login = await call(
      "POST",
      "/auth/passkey/login/verify",
      { credential: await fixture.makeAssertion(loginOptions.data.challenge, 1) },
    );
    expect(login.res.status).toBe(200);
  });

  it("refuses a replay with ten seconds of the challenge left, after the isolate key cache is dropped", async () => {
    // Real KV rejects an expirationTtl below 60s; mirror that so a return to a
    // KV-TTL-based single use cannot pass here.
    const realPut = kv.put.bind(kv) as (k: string, v: string, o?: { expirationTtl?: number }) => Promise<void>;
    (kv as unknown as { put: typeof realPut }).put = async (key, value, options) => {
      if (options?.expirationTtl !== undefined && options.expirationTtl < 60) {
        throw new Error("KV rejects expirationTtl below 60");
      }
      return realPut(key, value, options);
    };

    const fixture = await registeredFixture();
    const loginOptions = await call("POST", "/auth/passkey/login/options", {});
    const challenge = loginOptions.data.challenge;

    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 290_000);
    const first = await call(
      "POST",
      "/auth/passkey/login/verify",
      { credential: await fixture.makeAssertion(challenge, 1) },
    );
    expect(first.res.status).toBe(200);
    nowSpy.mockRestore();

    resetLoginChallengeKeyCache(); // the next verify re-reads the key from KV
    const replay = await call(
      "POST",
      "/auth/passkey/login/verify",
      { credential: await fixture.makeAssertion(challenge, 2) },
    );
    expect(replay.res.status).toBe(401);
    expect(replay.data.token).toBeUndefined();
  });

  it("does not let a spent-challenge marker authenticate", async () => {
    const fixture = await registeredFixture();
    const loginOptions = await call("POST", "/auth/passkey/login/options", {});
    const login = await call(
      "POST",
      "/auth/passkey/login/verify",
      { credential: await fixture.makeAssertion(loginOptions.data.challenge, 1) },
    );
    expect(login.res.status).toBe(200);

    const marker = (await d1.db
      .prepare(`SELECT token_hash FROM passkey_sessions WHERE token_hash LIKE ?`)
      .bind(`${SPENT_NONCE_PREFIX}%`)
      .first()) as { token_hash: string } | null;
    expect(marker?.token_hash).toBeTruthy();

    const list = await call("GET", "/list?n=1", undefined, marker!.token_hash);
    expect(list.res.status).toBe(401);
  });

  it("issues one session when two verifies of the same assertion race", async () => {
    const fixture = await registeredFixture();
    const loginOptions = await call("POST", "/auth/passkey/login/options", {});
    const challenge = loginOptions.data.challenge;
    const first = await fixture.makeAssertion(challenge, 1);
    const second = await fixture.makeAssertion(challenge, 2);

    const [a, b] = await Promise.all([
      call("POST", "/auth/passkey/login/verify", { credential: first }),
      call("POST", "/auth/passkey/login/verify", { credential: second }),
    ]);
    expect([a.res.status, b.res.status].sort()).toEqual([200, 401]);

    const sessions = (await d1.db
      .prepare(`SELECT COUNT(*) AS n FROM passkey_sessions WHERE token_hash NOT LIKE ?`)
      .bind(`${SPENT_NONCE_PREFIX}%`)
      .first()) as { n: number } | null;
    expect(sessions?.n).toBe(1);
  });

  it("refuses sign-in when the single-use claim cannot be written", async () => {
    const fixture = await registeredFixture();
    const loginOptions = await call("POST", "/auth/passkey/login/options", {});
    const credential = await fixture.makeAssertion(loginOptions.data.challenge, 1);

    const realPrepare = d1.db.prepare.bind(d1.db);
    vi.spyOn(d1.db as unknown as { prepare: (sql: string) => unknown }, "prepare").mockImplementation(
      (sql: string) => {
        if (sql.includes("ON CONFLICT")) throw new Error("D1 is unavailable");
        return realPrepare(sql);
      },
    );

    let refused = false;
    let body: { token?: unknown } = {};
    let outcome = "";
    try {
      const res = await call("POST", "/auth/passkey/login/verify", { credential });
      outcome = `status ${res.res.status}`;
      refused = res.res.status >= 400;
      body = res.data;
    } catch (e) {
      outcome = `threw ${(e as Error).message}`;
      refused = true;
    }
    expect(outcome).toContain("D1 is unavailable");
    expect(refused).toBe(true);
    expect(body.token).toBeUndefined();
    const sessions = (await d1.db
      .prepare(`SELECT COUNT(*) AS n FROM passkey_sessions WHERE token_hash NOT LIKE ?`)
      .bind(`${SPENT_NONCE_PREFIX}%`)
      .first()) as { n: number } | null;
    expect(sessions?.n).toBe(0);
  });
});
