/**
 * A self-imposed ceiling on the KV writes POST /oauth/register can let an
 * unauthenticated caller trigger, so those writes cannot exhaust the
 * account-wide daily KV write quota that OAuth grants, config, the stats cache
 * and integrations also need. Push carries its own slice the same way
 * (MAX_PUSH_KV_WRITES_PER_DAY, src/push/send.ts). Passkey sign-in is not
 * budgeted: its challenge is stateless and self-verifying
 * (src/lib/passkey-challenge.ts).
 *
 * One shared key holds {date, count} for the current UTC day, reset at UTC
 * midnight. A KV read or write failure FAILS OPEN.
 */
import type { Env } from "../env";

export const MAX_UNAUTH_KV_WRITES_PER_DAY = 200;
export const UNAUTH_KV_WRITE_COUNT_KEY = "unauth:kv-writes";

/** The UTC day an instant falls in, as YYYY-MM-DD. */
export function utcDate(now = Date.now()): string {
  return new Date(now).toISOString().slice(0, 10);
}

export type UnauthKvReservation = { ok: true } | { ok: false; retryAfterSeconds: number };

/** Whole seconds until the next UTC midnight, so a 429's Retry-After is never 0 or negative. */
function secondsUntilUtcMidnight(now: number): number {
  const at = new Date(now);
  const nextMidnight = Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate() + 1);
  return Math.max(1, Math.ceil((nextMidnight - now) / 1000));
}

/**
 * Claims n writes against today's cap. Reserves nothing and returns ok:false with
 * the seconds to the next UTC midnight when the claim would exceed the cap. A
 * stored record from an earlier day reads as count 0.
 */
export async function reserveUnauthKvWrites(env: Env, n = 1): Promise<UnauthKvReservation> {
  const now = Date.now();
  try {
    const raw = await env.OAUTH_KV.get(UNAUTH_KV_WRITE_COUNT_KEY);
    let count = 0;
    if (raw) {
      const parsed = JSON.parse(raw) as { date?: unknown; count?: unknown };
      if (parsed.date === utcDate(now) && typeof parsed.count === "number") count = parsed.count;
    }
    if (count + n > MAX_UNAUTH_KV_WRITES_PER_DAY) {
      return { ok: false, retryAfterSeconds: secondsUntilUtcMidnight(now) };
    }
    await env.OAUTH_KV.put(UNAUTH_KV_WRITE_COUNT_KEY, JSON.stringify({ date: utcDate(now), count: count + n }));
    return { ok: true };
  } catch (e) {
    // Fail open: losing the count's accuracy is the whole cost.
    console.error("unauth-kv-budget: KV read/write failed; allowing the write (failing open):", e);
    return { ok: true };
  }
}
