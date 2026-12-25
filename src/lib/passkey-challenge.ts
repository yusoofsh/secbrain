/**
 * Stateless passkey login challenges.
 *
 * POST /auth/passkey/login/options writes nothing: the challenge it returns is
 * self-verifying, so issuing one needs no storage and the route needs no
 * ceiling. It is a WebAuthn-valid base64url string holding a version byte, a
 * random 128-bit nonce, an expiry (Unix ms) and an HMAC-SHA-256 tag over a
 * domain-separation label, the nonce, the expiry and the request's origin and
 * rpId. Verification recomputes the tag, so a challenge is accepted only if this
 * server minted it for that origin and rpId.
 *
 * The MAC key is 256 random bits, created on first use and kept in OAUTH_KV. It
 * is never derived from another secret and never leaves the server. Signing and
 * verification both fail closed when the key cannot be loaded.
 */
import type { Env } from "../env";
import { b64urlDecode, b64urlEncode } from "./webauthn";

/** How long a minted challenge stays acceptable. */
export const CHALLENGE_TTL_SECONDS = 300;

/** Where the deployment's challenge MAC key lives in OAUTH_KV. */
export const CHALLENGE_KEY_KV_KEY = "passkey:login-challenge-key";

/** Marker prefix for spent nonces in passkey_sessions; see claimLoginNonce. */
export const SPENT_NONCE_PREFIX = "spent-challenge:";

const VERSION = 0x01;
const KEY_BYTES = 32;
const NONCE_BYTES = 16; // 128 bits, the WebAuthn minimum
const EXPIRY_BYTES = 8; // Unix ms, big-endian
const TAG_BYTES = 32; // HMAC-SHA-256
const TOKEN_BYTES = 1 + NONCE_BYTES + EXPIRY_BYTES + TAG_BYTES;
const LABEL = "secbrain/passkey/login-challenge/v1";

const encoder = new TextEncoder();

function concatBytes(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function uint64BE(value: number): Uint8Array {
  const out = new Uint8Array(EXPIRY_BYTES);
  new DataView(out.buffer).setBigUint64(0, BigInt(value));
  return out;
}

function readUint64BE(bytes: Uint8Array): number {
  return Number(new DataView(bytes.buffer, bytes.byteOffset, EXPIRY_BYTES).getBigUint64(0));
}

/** label 0x00 nonce expiry 0x00 origin 0x00 rpId — no field is ambiguous with another. */
function macInput(nonce: Uint8Array, expiry: Uint8Array, origin: string, rpId: string): Uint8Array {
  return concatBytes([
    encoder.encode(LABEL),
    new Uint8Array([0]),
    nonce,
    expiry,
    new Uint8Array([0]),
    encoder.encode(origin),
    new Uint8Array([0]),
    encoder.encode(rpId),
  ]);
}

let cachedKey: CryptoKey | null = null;

/** Test-only: drop the in-isolate key cache so the next call re-reads KV. */
export function resetLoginChallengeKeyCache(): void {
  cachedKey = null;
}

async function importChallengeKey(encoded: string): Promise<CryptoKey> {
  const raw = b64urlDecode(encoded);
  if (raw.length !== KEY_BYTES) throw new Error("stored challenge key is not 32 bytes");
  return crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

/**
 * The deployment's challenge MAC key, cached in this isolate. Only the first
 * ever call writes. A concurrent isolate may create one at the same time; the
 * re-read after the write settles same-colo races, and the result is not cached
 * here so the next call picks up whichever value settled.
 */
export async function loginChallengeKey(env: Env): Promise<CryptoKey> {
  if (cachedKey) return cachedKey;
  const stored = await env.OAUTH_KV.get(CHALLENGE_KEY_KV_KEY);
  if (stored) {
    cachedKey = await importChallengeKey(stored);
    return cachedKey;
  }
  await env.OAUTH_KV.put(CHALLENGE_KEY_KV_KEY, b64urlEncode(crypto.getRandomValues(new Uint8Array(KEY_BYTES))));
  const settled = await env.OAUTH_KV.get(CHALLENGE_KEY_KV_KEY);
  if (!settled) throw new Error("challenge key did not persist");
  return importChallengeKey(settled);
}

export interface LoginChallengeContext {
  origin: string;
  rpId: string;
}

/**
 * Mints a challenge for `origin`/`rpId` that expires `ttlSeconds` from `now`.
 * `nonce` is test-only; production always draws a fresh random one.
 */
export async function mintLoginChallenge(
  env: Env,
  { origin, rpId }: LoginChallengeContext,
  now = Date.now(),
  ttlSeconds = CHALLENGE_TTL_SECONDS,
  nonce?: Uint8Array,
): Promise<string> {
  const key = await loginChallengeKey(env);
  const bytes = nonce ?? crypto.getRandomValues(new Uint8Array(NONCE_BYTES));
  if (bytes.length !== NONCE_BYTES) throw new Error(`nonce must be ${NONCE_BYTES} bytes`);
  const expiry = uint64BE(now + ttlSeconds * 1000);
  const tag = new Uint8Array(await crypto.subtle.sign("HMAC", key, macInput(bytes, expiry, origin, rpId)));
  return b64urlEncode(concatBytes([new Uint8Array([VERSION]), bytes, expiry, tag]));
}

export type LoginChallengeCheck =
  | { ok: true; nonce: string; expiresAt: number }
  | { ok: false; reason: "malformed" | "expired" | "bad_tag" };

/**
 * Recomputes the tag and checks the expiry against `origin`/`rpId`, with no D1
 * or KV access. The tag comparison is `crypto.subtle.verify`, constant time in
 * the tag. Throws only when the key cannot be loaded.
 */
export async function verifyLoginChallenge(
  env: Env,
  token: string,
  { origin, rpId }: LoginChallengeContext,
  now = Date.now(),
): Promise<LoginChallengeCheck> {
  const key = await loginChallengeKey(env);
  let bytes: Uint8Array;
  try {
    bytes = b64urlDecode(token);
  } catch {
    return { ok: false, reason: "malformed" };
  }
  if (bytes.length !== TOKEN_BYTES || bytes[0] !== VERSION) return { ok: false, reason: "malformed" };
  const nonce = bytes.slice(1, 1 + NONCE_BYTES);
  const expiry = bytes.slice(1 + NONCE_BYTES, 1 + NONCE_BYTES + EXPIRY_BYTES);
  const tag = bytes.slice(TOKEN_BYTES - TAG_BYTES);
  const expiresAt = readUint64BE(expiry);
  if (!(expiresAt > now)) return { ok: false, reason: "expired" };
  if (!(await crypto.subtle.verify("HMAC", key, tag, macInput(nonce, expiry, origin, rpId)))) {
    return { ok: false, reason: "bad_tag" };
  }
  return { ok: true, nonce: b64urlEncode(nonce), expiresAt };
}

/**
 * Claims a verified nonce, returning false when it was already claimed.
 *
 * The claim is one row in passkey_sessions, keyed on a token_hash that carries
 * SPENT_NONCE_PREFIX, which hashToken never emits, so no session lookup can
 * match it. `ON CONFLICT DO NOTHING ... RETURNING` makes the insert atomic and
 * answers with the row only for the caller that inserted it; D1 documents
 * result.meta.changes as approximate, so the returned row is what decides the
 * win. The row's expires_at is the challenge expiry, so the expired-session
 * cleanup removes it with the sessions. A D1 error propagates, refusing sign-in
 * rather than failing open.
 */
export async function claimLoginNonce(env: Env, nonce: string, expiresAt: number, now = Date.now()): Promise<boolean> {
  const row = await env.DB.prepare(
    `INSERT INTO passkey_sessions (token_hash, user_id, expires_at, created_at, last_used_at) VALUES (?, ?, ?, ?, NULL) ON CONFLICT(token_hash) DO NOTHING RETURNING token_hash`,
  )
    .bind(SPENT_NONCE_PREFIX + nonce, SPENT_NONCE_PREFIX, expiresAt, now)
    .first<{ token_hash: string }>();
  return row !== null;
}
