import type { Env } from "../env";
import { json } from "../lib/http";
import { extractToken, hashToken, requireIdentity, resolveIdentityByUserId } from "../lib/identity";
import { CHALLENGE_TTL_SECONDS, consumeLoginNonce, mintLoginChallenge, verifyLoginChallenge } from "../lib/passkey-challenge";
import {
  b64urlDecode,
  b64urlEncode,
  generateChallenge,
  randomToken,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from "../lib/webauthn";

const RP_NAME = "Second Brain";
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

function requestOriginAndRpId(request: Request): { origin: string; rpId: string } {
  const url = new URL(request.url);
  return { origin: url.origin, rpId: url.hostname };
}

function registrationChallengeKey(userId: string): string {
  return `passkey:challenge:reg:${userId}`;
}

function parseTransports(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === "string");
  if (typeof value !== "string" || !value) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

async function readJson(request: Request): Promise<Record<string, any> | null> {
  try {
    const body = await request.json();
    return body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, any>) : null;
  } catch {
    return null;
  }
}

async function readStoredChallenge(env: Env, key: string): Promise<{ challenge: string; origin: string; rpId: string; expiresAt: number } | null> {
  const raw = await env.OAUTH_KV.get(key);
  if (!raw) return null;
  await env.OAUTH_KV.delete(key);
  try {
    const parsed = JSON.parse(raw);
    if (
      !parsed ||
      typeof parsed.challenge !== "string" ||
      typeof parsed.origin !== "string" ||
      typeof parsed.rpId !== "string" ||
      typeof parsed.expiresAt !== "number" ||
      parsed.expiresAt < Date.now()
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export async function handlePasskeyRoutes(
  request: Request,
  url: URL,
  env: Env,
  _ctx: ExecutionContext,
): Promise<Response | null> {
  // POST /auth/passkey/register/options — start adding a passkey for the signed-in user.
  if (url.pathname === "/auth/passkey/register/options" && request.method === "POST") {
    const auth = await requireIdentity(request, env);
    if (auth instanceof Response) return auth;
    const { origin, rpId } = requestOriginAndRpId(request);
    const challenge = generateChallenge();
    await env.OAUTH_KV.put(
      registrationChallengeKey(auth.userId),
      JSON.stringify({ challenge, origin, rpId, expiresAt: Date.now() + CHALLENGE_TTL_SECONDS * 1000 }),
      { expirationTtl: CHALLENGE_TTL_SECONDS },
    );
    const existing = await env.DB.prepare(`SELECT id, transports FROM passkeys WHERE user_id = ?`)
      .bind(auth.userId)
      .all<{ id: string; transports: string }>();
    const excludeCredentials = (existing.results ?? []).map((row) => {
      const transports = parseTransports(row.transports);
      return { id: row.id, type: "public-key", ...(transports.length ? { transports } : {}) };
    });
    const profile = await env.DB.prepare(`SELECT name, email FROM users WHERE id = ?`)
      .bind(auth.userId)
      .first<{ name: string | null; email: string | null }>();
    const userName = profile?.email || profile?.name || auth.userId;
    const displayName = profile?.name || profile?.email || "Second Brain";
    return json({
      ok: true,
      challenge,
      rp: { name: RP_NAME, id: rpId },
      user: {
        id: b64urlEncode(new TextEncoder().encode(auth.userId)),
        name: userName,
        displayName,
      },
      pubKeyCredParams: [
        { type: "public-key", alg: -7 },
        { type: "public-key", alg: -257 },
      ],
      timeout: 60000,
      attestation: "none",
      authenticatorSelection: { residentKey: "preferred", userVerification: "preferred" },
      excludeCredentials,
    });
  }

  // POST /auth/passkey/register/verify — finish adding a passkey.
  if (url.pathname === "/auth/passkey/register/verify" && request.method === "POST") {
    const auth = await requireIdentity(request, env);
    if (auth instanceof Response) return auth;
    const body = await readJson(request);
    if (!body) return json({ ok: false, error: "Invalid JSON" }, 400);
    if (!body.credential) return json({ ok: false, error: "credential is required" }, 400);
    const stored = await readStoredChallenge(env, registrationChallengeKey(auth.userId));
    if (!stored) return json({ ok: false, error: "Registration challenge expired" }, 400);
    let verified;
    try {
      verified = await verifyRegistrationResponse({
        credential: body.credential,
        expectedChallenge: stored.challenge,
        expectedOrigin: stored.origin,
        expectedRpId: stored.rpId,
      });
    } catch (e) {
      return json({ ok: false, error: e instanceof Error ? e.message : "Passkey verification failed" }, 400);
    }
    const existing = await env.DB.prepare(`SELECT user_id FROM passkeys WHERE id = ?`)
      .bind(verified.credentialId)
      .first<{ user_id: string }>();
    if (existing) {
      return json(
        { ok: false, error: existing.user_id === auth.userId ? "Passkey already registered" : "Passkey belongs to another user" },
        409,
      );
    }
    const name = typeof body.name === "string" && body.name.trim() ? body.name.trim().slice(0, 80) : "Passkey";
    const transports = parseTransports(body.transports ?? body.credential?.response?.transports).slice(0, 8);
    const now = Date.now();
    await env.DB.prepare(
      `INSERT INTO passkeys (id, user_id, public_key, alg, counter, transports, name, rp_id, created_at, last_used_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
    )
      .bind(
        verified.credentialId,
        auth.userId,
        verified.publicKey,
        verified.alg,
        verified.counter,
        JSON.stringify(transports),
        name,
        stored.rpId,
        now,
      )
      .run();
    return json(
      { ok: true, passkey: { id: verified.credentialId, name, transports, created_at: now, last_used_at: null } },
      201,
    );
  }

  // POST /auth/passkey/login/options — start a discoverable-credential sign-in.
  //
  // Stateless: this route serves anyone, so it writes nothing at all. The
  // challenge is self-verifying (src/lib/passkey-challenge.ts) and checked on
  // /login/verify, which is what removes the need for any ceiling here: there is
  // no shared allowance a caller could spend to deny another user sign-in.
  if (url.pathname === "/auth/passkey/login/options" && request.method === "POST") {
    const { origin, rpId } = requestOriginAndRpId(request);
    let challenge: string;
    try {
      challenge = await mintLoginChallenge(env.AUTH_TOKEN, { origin, rpId });
    } catch {
      // Fails closed: without the signing secret no challenge can be trusted.
      return json({ ok: false, error: "Passkey sign-in is unavailable" }, 503);
    }
    return json({
      ok: true,
      challenge,
      rpId,
      timeout: 60000,
      userVerification: "preferred",
      allowCredentials: [],
    });
  }

  // POST /auth/passkey/login/verify — verify the assertion and issue a session token.
  if (url.pathname === "/auth/passkey/login/verify" && request.method === "POST") {
    const body = await readJson(request);
    if (!body) return json({ ok: false, error: "Invalid JSON" }, 400);
    const credential = body.credential;
    if (!credential || typeof credential.id !== "string" || !credential.response) {
      return json({ ok: false, error: "credential is required" }, 400);
    }
    let challenge: string;
    try {
      if (typeof credential.response.clientDataJSON !== "string") throw new Error("Missing clientDataJSON");
      const clientData = JSON.parse(new TextDecoder().decode(b64urlDecode(credential.response.clientDataJSON)));
      if (typeof clientData.challenge !== "string" || !clientData.challenge) throw new Error("Missing challenge");
      challenge = clientData.challenge;
    } catch {
      return json({ ok: false, error: "Invalid credential" }, 400);
    }
    // Recompute the challenge's tag and check its expiry before any D1 or KV
    // access. A challenge is accepted only if this server minted it for this
    // origin and rpId, so nothing needed to be stored to issue one.
    const { origin, rpId } = requestOriginAndRpId(request);
    const checked = await verifyLoginChallenge(env.AUTH_TOKEN, challenge, { origin, rpId });
    if (!checked.ok) return json({ ok: false, error: "Sign-in challenge expired" }, 400);
    const passkey = await env.DB.prepare(
      `SELECT id, user_id, public_key, alg, counter, rp_id FROM passkeys WHERE id = ?`,
    )
      .bind(credential.id)
      .first<{ id: string; user_id: string; public_key: string; alg: number; counter: number; rp_id: string }>();
    if (!passkey) return json({ ok: false, error: "Passkey not found" }, 401);
    if (passkey.rp_id && passkey.rp_id !== rpId) {
      return json({ ok: false, error: "Passkey was registered for a different address" }, 401);
    }
    let verified;
    try {
      verified = await verifyAuthenticationResponse({
        credential,
        expectedChallenge: challenge,
        expectedOrigin: origin,
        expectedRpId: passkey.rp_id || rpId,
        publicKey: passkey.public_key,
        alg: passkey.alg,
        storedCounter: Number(passkey.counter) || 0,
      });
    } catch (e) {
      return json({ ok: false, error: e instanceof Error ? e.message : "Passkey verification failed" }, 401);
    }
    const identity = await resolveIdentityByUserId(env, passkey.user_id);
    if (!identity) {
      const row = await env.DB.prepare(`SELECT suspended, removed_at FROM users WHERE id = ?`)
        .bind(passkey.user_id)
        .first<{ suspended: number | null; removed_at: number | null }>();
      const code = row && Number(row.removed_at) > 0 ? "removed" : row?.suspended ? "suspended" : "invalid_token";
      const error =
        code === "removed"
          ? "Your account has been removed from this team."
          : code === "suspended"
            ? "Your account is suspended. Ask a team admin to restore it."
            : "Unauthorized";
      return json({ ok: false, error, code }, 401);
    }
    // Single use, and only reachable from a verified assertion, so an
    // unauthenticated caller can never cause this write. Refuse a challenge that
    // was already spent before issuing a session.
    if (!(await consumeLoginNonce(env, checked.nonce, checked.expiresAt))) {
      return json({ ok: false, error: "This sign-in challenge was already used" }, 401);
    }
    const now = Date.now();
    const token = randomToken();
    const tokenHash = await hashToken(token);
    const expiresAt = now + SESSION_TTL_MS;
    await env.DB.batch([
      env.DB.prepare(`UPDATE passkeys SET counter = ?, last_used_at = ? WHERE id = ?`).bind(
        verified.counter,
        now,
        passkey.id,
      ),
      env.DB.prepare(
        `INSERT INTO passkey_sessions (token_hash, user_id, expires_at, created_at, last_used_at) VALUES (?, ?, ?, ?, NULL)`,
      ).bind(tokenHash, identity.userId, expiresAt, now),
      env.DB.prepare(`DELETE FROM passkey_sessions WHERE expires_at < ?`).bind(now),
    ]);
    return json({
      ok: true,
      token,
      expires_at: expiresAt,
      user: { id: identity.userId, role: identity.role },
    });
  }

  // GET /auth/passkeys — list the signed-in user's passkeys.
  if (url.pathname === "/auth/passkeys" && request.method === "GET") {
    const auth = await requireIdentity(request, env);
    if (auth instanceof Response) return auth;
    const rows = await env.DB.prepare(
      `SELECT id, name, transports, created_at, last_used_at FROM passkeys WHERE user_id = ? ORDER BY created_at DESC`,
    )
      .bind(auth.userId)
      .all<{ id: string; name: string; transports: string; created_at: number; last_used_at: number | null }>();
    return json({
      ok: true,
      passkeys: (rows.results ?? []).map((row) => ({
        id: row.id,
        name: row.name,
        transports: parseTransports(row.transports),
        created_at: row.created_at,
        last_used_at: row.last_used_at,
      })),
    });
  }

  // POST /auth/passkeys/delete or DELETE /auth/passkeys/:id — remove a passkey.
  if (
    (url.pathname === "/auth/passkeys/delete" && request.method === "POST") ||
    (url.pathname.startsWith("/auth/passkeys/") && request.method === "DELETE")
  ) {
    const auth = await requireIdentity(request, env);
    if (auth instanceof Response) return auth;
    let id = "";
    if (request.method === "DELETE") {
      id = decodeURIComponent(url.pathname.slice("/auth/passkeys/".length));
    } else {
      const body = await readJson(request);
      if (!body) return json({ ok: false, error: "Invalid JSON" }, 400);
      id = typeof body.id === "string" ? body.id : "";
    }
    if (!id) return json({ ok: false, error: "id is required" }, 400);
    const result = await env.DB.prepare(`DELETE FROM passkeys WHERE id = ? AND user_id = ?`)
      .bind(id, auth.userId)
      .run();
    const changed = result.meta?.changes ?? (result.meta as { rows_written?: number } | undefined)?.rows_written ?? 0;
    if (!changed) return json({ ok: false, error: "Passkey not found" }, 404);
    return json({ ok: true });
  }

  // POST /auth/passkey/logout — revoke the current passkey session token, if any.
  if (url.pathname === "/auth/passkey/logout" && request.method === "POST") {
    const token = extractToken(request);
    if (token) {
      await env.DB.prepare(`DELETE FROM passkey_sessions WHERE token_hash = ?`).bind(await hashToken(token)).run();
    }
    return json({ ok: true });
  }

  return null;
}
