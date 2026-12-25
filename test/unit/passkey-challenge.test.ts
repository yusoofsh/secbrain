/**
 * The stateless passkey login challenge (security/fixes).
 *
 * POST /auth/passkey/login/options writes nothing, so the challenge it hands out
 * has to be verifiable on its own. These tests pin the properties the route
 * depends on: only a token minted for the current origin and rpId is accepted,
 * an expiry is enforced, the MAC key is a stored random secret rather than one
 * derived from another, and a verified nonce can be claimed only once.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  CHALLENGE_KEY_KV_KEY,
  SPENT_NONCE_PREFIX,
  claimLoginNonce,
  loginChallengeKey,
  mintLoginChallenge,
  resetLoginChallengeKeyCache,
  verifyLoginChallenge,
} from "../../src/lib/passkey-challenge";
import { b64urlDecode, b64urlEncode } from "../../src/lib/webauthn";
import { makeMemoryKV, makeTestEnv } from "../helpers/make-env";
import { makeSqliteD1, type SqliteD1 } from "../helpers/sqlite-d1";
import type { Env } from "../../src/env";

const ORIGIN = "https://brain.example";
const RP_ID = "brain.example";
const CTX = { origin: ORIGIN, rpId: RP_ID };

function envWithKv(kv: KVNamespace): Env {
  return makeTestEnv(undefined, { OAUTH_KV: kv });
}

function randomKey(): string {
  return b64urlEncode(crypto.getRandomValues(new Uint8Array(32)));
}

describe("passkey login challenge", () => {
  beforeEach(() => resetLoginChallengeKeyCache());

  it("accepts a freshly minted challenge and returns its nonce", async () => {
    const env = envWithKv(makeMemoryKV());
    const token = await mintLoginChallenge(env, CTX);
    const checked = await verifyLoginChallenge(env, token, CTX);
    expect(checked.ok).toBe(true);
    if (checked.ok) expect(b64urlDecode(checked.nonce)).toHaveLength(16);
  });

  it("mints a different challenge each time", async () => {
    const env = envWithKv(makeMemoryKV());
    expect(await mintLoginChallenge(env, CTX)).not.toBe(await mintLoginChallenge(env, CTX));
  });

  it("creates a 256-bit MAC key and keeps it in KV", async () => {
    const kv = makeMemoryKV();
    await loginChallengeKey(envWithKv(kv));
    const stored = (await kv.get(CHALLENGE_KEY_KV_KEY)) as string;
    expect(typeof stored).toBe("string");
    expect(b64urlDecode(stored)).toHaveLength(32);
  });

  it("does not derive the MAC key from AUTH_TOKEN", async () => {
    const kvA = makeMemoryKV();
    await kvA.put(CHALLENGE_KEY_KV_KEY, randomKey());
    const kvB = makeMemoryKV();
    await kvB.put(CHALLENGE_KEY_KV_KEY, randomKey());
    // The same AUTH_TOKEN on both, so a key derived from it would have to match.
    const token = await mintLoginChallenge(
      makeTestEnv(undefined, { OAUTH_KV: kvA, AUTH_TOKEN: "shared-token" }),
      CTX,
    );
    resetLoginChallengeKeyCache();
    const other = makeTestEnv(undefined, { OAUTH_KV: kvB, AUTH_TOKEN: "shared-token" });
    expect(await verifyLoginChallenge(other, token, CTX)).toEqual({ ok: false, reason: "bad_tag" });
  });

  it("refuses a tampered token", async () => {
    const env = envWithKv(makeMemoryKV());
    const bytes = b64urlDecode(await mintLoginChallenge(env, CTX));
    bytes[bytes.length - 1] ^= 0xff; // flip a tag bit
    expect(await verifyLoginChallenge(env, b64urlEncode(bytes), CTX)).toEqual({ ok: false, reason: "bad_tag" });
  });

  it("refuses an expired token", async () => {
    const env = envWithKv(makeMemoryKV());
    const mintedAt = 1_700_000_000_000;
    const token = await mintLoginChallenge(env, CTX, mintedAt, 300);
    expect((await verifyLoginChallenge(env, token, CTX, mintedAt + 299_000)).ok).toBe(true);
    expect(await verifyLoginChallenge(env, token, CTX, mintedAt + 301_000)).toEqual({
      ok: false,
      reason: "expired",
    });
  });

  it("refuses a token minted for a different origin", async () => {
    const env = envWithKv(makeMemoryKV());
    const token = await mintLoginChallenge(env, { origin: "https://evil.example", rpId: RP_ID });
    expect(await verifyLoginChallenge(env, token, CTX)).toEqual({ ok: false, reason: "bad_tag" });
  });

  it("refuses a token minted for a different rpId", async () => {
    const env = envWithKv(makeMemoryKV());
    const token = await mintLoginChallenge(env, { origin: ORIGIN, rpId: "other.example" });
    expect(await verifyLoginChallenge(env, token, CTX)).toEqual({ ok: false, reason: "bad_tag" });
  });

  it("refuses a malformed token", async () => {
    const env = envWithKv(makeMemoryKV());
    expect(await verifyLoginChallenge(env, "not-a-challenge", CTX)).toEqual({ ok: false, reason: "malformed" });
  });

  it("fails closed when the key cannot be loaded", async () => {
    const broken = {
      get: async () => {
        throw new Error("KV unavailable");
      },
      put: async () => {
        throw new Error("KV unavailable");
      },
    } as unknown as KVNamespace;
    await expect(mintLoginChallenge(envWithKv(broken), CTX)).rejects.toThrow();
    resetLoginChallengeKeyCache();
    await expect(verifyLoginChallenge(envWithKv(broken), "whatever", CTX)).rejects.toThrow();
  });
});

describe("spent login nonces", () => {
  let d1: SqliteD1;
  let env: Env;

  beforeEach(() => {
    d1 = makeSqliteD1();
    env = makeTestEnv(undefined, { DB: d1.db as unknown as D1Database, OAUTH_KV: makeMemoryKV() });
  });

  afterEach(() => d1.close());

  it("claims a nonce once, refusing the second claim", async () => {
    const expiresAt = Date.now() + 300_000;
    expect(await claimLoginNonce(env, "nonce-1", expiresAt)).toBe(true);
    expect(await claimLoginNonce(env, "nonce-1", expiresAt)).toBe(false);
  });

  it("still refuses a replay with ten seconds of the challenge left", async () => {
    const expiresAt = Date.now() + 10_000;
    expect(await claimLoginNonce(env, "nonce-2", expiresAt)).toBe(true);
    expect(await claimLoginNonce(env, "nonce-2", expiresAt)).toBe(false);
  });

  it("records the claim under a prefix a session lookup cannot match", async () => {
    await claimLoginNonce(env, "nonce-3", Date.now() + 300_000);
    const row = (await d1.db
      .prepare(`SELECT token_hash, user_id FROM passkey_sessions`)
      .first()) as { token_hash: string; user_id: string } | null;
    expect(row?.token_hash.startsWith(SPENT_NONCE_PREFIX)).toBe(true);
    // hashToken() emits 64 lowercase hex characters; the marker cannot be one.
    expect(/^[0-9a-f]{64}$/.test(row!.token_hash)).toBe(false);
  });

  it("throws rather than fail open when D1 is unavailable", async () => {
    const broken = {
      prepare: () => {
        throw new Error("D1 unavailable");
      },
    } as unknown as D1Database;
    const failing = makeTestEnv(undefined, { DB: broken });
    await expect(claimLoginNonce(failing, "nonce-4", Date.now() + 300_000)).rejects.toThrow();
  });
});
