/**
 * The stateless passkey login challenge (security/fixes).
 *
 * POST /auth/passkey/login/options must not write storage, so the challenge it
 * hands out has to be verifiable on its own. These tests pin the properties the
 * route depends on: only a token this server minted for the current origin and
 * rpId is accepted, an expiry is enforced, and a spent challenge is refused.
 */
import { describe, expect, it } from "vitest";
import {
  consumeLoginNonce,
  mintLoginChallenge,
  verifyLoginChallenge,
} from "../../src/lib/passkey-challenge";
import { b64urlDecode, b64urlEncode } from "../../src/lib/webauthn";
import { makeMemoryKV } from "../helpers/make-env";
import type { Env } from "../../src/env";

const TOKEN = "test-token";
const ORIGIN = "https://brain.example";
const RP_ID = "brain.example";
const CTX = { origin: ORIGIN, rpId: RP_ID };

function fakeEnv(kv = makeMemoryKV()): Env {
  return { OAUTH_KV: kv } as unknown as Env;
}

describe("passkey login challenge", () => {
  it("accepts a freshly minted challenge and returns its nonce", async () => {
    const token = await mintLoginChallenge(TOKEN, CTX);
    const checked = await verifyLoginChallenge(TOKEN, token, CTX);
    expect(checked.ok).toBe(true);
    if (checked.ok) expect(b64urlDecode(checked.nonce)).toHaveLength(16);
  });

  it("mints a different challenge each time", async () => {
    const a = await mintLoginChallenge(TOKEN, CTX);
    const b = await mintLoginChallenge(TOKEN, CTX);
    expect(a).not.toBe(b);
  });

  it("refuses a tampered token", async () => {
    const token = await mintLoginChallenge(TOKEN, CTX);
    const bytes = b64urlDecode(token);
    bytes[bytes.length - 1] ^= 0xff; // flip a tag bit
    const checked = await verifyLoginChallenge(TOKEN, b64urlEncode(bytes), CTX);
    expect(checked).toEqual({ ok: false, reason: "bad_tag" });
  });

  it("refuses an expired token", async () => {
    const mintedAt = 1_700_000_000_000;
    const token = await mintLoginChallenge(TOKEN, CTX, mintedAt, 300);
    expect((await verifyLoginChallenge(TOKEN, token, CTX, mintedAt + 299_000)).ok).toBe(true);
    expect(await verifyLoginChallenge(TOKEN, token, CTX, mintedAt + 301_000)).toEqual({
      ok: false,
      reason: "expired",
    });
  });

  it("refuses a token minted for a different origin", async () => {
    const token = await mintLoginChallenge(TOKEN, { origin: "https://evil.example", rpId: RP_ID });
    expect(await verifyLoginChallenge(TOKEN, token, CTX)).toEqual({ ok: false, reason: "bad_tag" });
  });

  it("refuses a token minted for a different rpId", async () => {
    const token = await mintLoginChallenge(TOKEN, { origin: ORIGIN, rpId: "other.example" });
    expect(await verifyLoginChallenge(TOKEN, token, CTX)).toEqual({ ok: false, reason: "bad_tag" });
  });

  it("refuses a token signed with a different secret", async () => {
    const token = await mintLoginChallenge("another-secret", CTX);
    expect(await verifyLoginChallenge(TOKEN, token, CTX)).toEqual({ ok: false, reason: "bad_tag" });
  });

  it("refuses a malformed token", async () => {
    expect(await verifyLoginChallenge(TOKEN, "not-a-challenge", CTX)).toEqual({ ok: false, reason: "malformed" });
  });

  it("fails closed when the signing secret is missing", async () => {
    await expect(mintLoginChallenge(undefined, CTX)).rejects.toThrow();
    const token = await mintLoginChallenge(TOKEN, CTX);
    expect(await verifyLoginChallenge(undefined, token, CTX)).toEqual({ ok: false, reason: "malformed" });
  });

  it("consumes a nonce once, refusing a replay", async () => {
    const env = fakeEnv();
    const expiresAt = Date.now() + 300_000;
    expect(await consumeLoginNonce(env, "nonce-1", expiresAt)).toBe(true);
    expect(await consumeLoginNonce(env, "nonce-1", expiresAt)).toBe(false);
  });

  it("lets only one of two concurrent consumers win", async () => {
    const env = fakeEnv();
    const expiresAt = Date.now() + 300_000;
    const results = await Promise.all([
      consumeLoginNonce(env, "nonce-2", expiresAt),
      consumeLoginNonce(env, "nonce-2", expiresAt),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
  });
});
