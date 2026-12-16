import { describe, it, expect, beforeEach, afterEach } from "vitest";
import worker from "../../src/index";
import { resetDatabaseInit } from "../../src/db/init";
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

  beforeEach(() => {
    resetDatabaseInit();
    d1 = makeSqliteD1();
    env = makeTestEnv(undefined, { DB: d1.db as unknown as D1Database, OAUTH_KV: makeMemoryKV() });
  });

  afterEach(() => {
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
});
