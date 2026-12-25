/**
 * Stateless passkey login challenges.
 *
 * POST /auth/passkey/login/options serves anyone, so it must not write storage.
 * A route that writes on demand can be driven in a loop, and any ceiling placed
 * on it (a daily KV budget, a per-IP cap) spends a shared allowance that one
 * caller can exhaust to deny every other user their sign-in. So the challenge is
 * made verifiable on its own instead of stored: a WebAuthn-valid base64url
 * string carrying a random nonce, an expiry and an HMAC-SHA-256 tag over a
 * domain-separation label, the nonce, the expiry and the request's origin and
 * rpId. Verification recomputes the tag, so a challenge is accepted only if this
 * server minted it for this origin and rpId. Minting one touches no storage.
 *
 * The MAC key is derived from AUTH_TOKEN, the deployment's server-only secret
 * binding, with HKDF-SHA-256 and a fixed info string so the subkey is distinct
 * from every other use of that secret. An absent secret fails closed: no
 * challenge is minted and none is accepted.
 *
 * Single use is a separate, best-effort step taken only after a passkey
 * assertion has verified, so an unauthenticated caller cannot cause a write. See
 * consumeLoginNonce for its race limits.
 */
import type { Env } from "../env";
import { b64urlDecode, b64urlEncode } from "./webauthn";

/** How long a minted challenge stays acceptable. */
export const CHALLENGE_TTL_SECONDS = 300;

const VERSION = 0x01;
const NONCE_BYTES = 16; // 128 bits, the WebAuthn minimum
const EXPIRY_BYTES = 8; // Unix ms, big-endian
const TAG_BYTES = 32; // HMAC-SHA-256
const TOKEN_BYTES = 1 + NONCE_BYTES + EXPIRY_BYTES + TAG_BYTES;
const LABEL = "secbrain/passkey/login-challenge/v1";
const KEY_INFO = "secbrain/passkey/login-challenge-key/v1";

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

/** HKDF-SHA-256 subkey for the challenge MAC. Fails closed when AUTH_TOKEN is unset. */
async function challengeMacKey(authToken: string | undefined): Promise<CryptoKey> {
  if (!authToken) throw new Error("AUTH_TOKEN is not configured");
  const base = await crypto.subtle.importKey("raw", encoder.encode(authToken), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: encoder.encode(KEY_INFO) },
    base,
    { name: "HMAC", hash: "SHA-256", length: 256 },
    false,
    ["sign", "verify"],
  );
}

/** label 0x00 nonce expiry 0x00 origin 0x00 rpId — no field can be ambiguous with another. */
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

export interface LoginChallengeContext {
  origin: string;
  rpId: string;
}

/**
 * Mints a challenge for `origin`/`rpId` that expires `ttlSeconds` from `now`.
 * `nonce` is test-only; production always draws a fresh random one.
 */
export async function mintLoginChallenge(
  authToken: string | undefined,
  { origin, rpId }: LoginChallengeContext,
  now = Date.now(),
  ttlSeconds = CHALLENGE_TTL_SECONDS,
  nonce?: Uint8Array,
): Promise<string> {
  const key = await challengeMacKey(authToken);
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
 * or KV access. The tag comparison is `crypto.subtle.verify`, which is constant
 * time in the tag. A challenge minted for another origin or rpId fails the tag.
 */
export async function verifyLoginChallenge(
  authToken: string | undefined,
  token: string,
  { origin, rpId }: LoginChallengeContext,
  now = Date.now(),
): Promise<LoginChallengeCheck> {
  let key: CryptoKey;
  try {
    key = await challengeMacKey(authToken);
  } catch {
    return { ok: false, reason: "malformed" };
  }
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

// Nonces already spent, by this isolate and still live. The map is a process
// cache in front of the KV record, not a second source of truth: see below.
const consumedInIsolate = new Map<string, number>();

/** Prune spent-and-expired entries so the map cannot grow without bound. */
function pruneConsumed(now: number): void {
  for (const [nonce, expiresAt] of consumedInIsolate) {
    if (expiresAt <= now) consumedInIsolate.delete(nonce);
  }
}

/**
 * Records a verified nonce as consumed, returning false when it already was.
 *
 * Within one isolate the claim is atomic: the check and the set run with no
 * await between them, so two concurrent verifies of the same assertion cannot
 * both win. Across isolates the KV record is the backstop, and KV is eventually
 * consistent (a write can take up to about 60s to reach every location), so a
 * replay or a concurrent verify landing in another isolate inside that window
 * can still be accepted; the cost is one extra session token for the same user.
 * A KV failure fails open, matching the rest of sign-in: losing the cross-isolate
 * record is the whole cost, and refusing a real sign-in on a KV blip is not.
 */
export async function consumeLoginNonce(
  env: Env,
  nonce: string,
  expiresAt: number,
  now = Date.now(),
): Promise<boolean> {
  const held = consumedInIsolate.get(nonce);
  if (held !== undefined && held > now) return false;
  if (consumedInIsolate.size >= 1000) pruneConsumed(now);
  consumedInIsolate.set(nonce, expiresAt);
  const key = `passkey:login-nonce:${nonce}`;
  try {
    if (await env.OAUTH_KV.get(key)) return false;
    await env.OAUTH_KV.put(key, "1", { expirationTtl: Math.max(1, Math.ceil((expiresAt - now) / 1000)) });
  } catch (e) {
    console.error("passkey-challenge: nonce KV read/write failed; allowing the sign-in (failing open):", e);
  }
  return true;
}
