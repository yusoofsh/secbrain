/**
 * Characterization, NOT a fix: the Cursor callback URIs injected at registration
 * (src/oauth/register.ts's CURSOR_MCP_REDIRECT_URIS) grant an attacker nothing.
 *
 * A client that registers only its own https://attacker.example/cb is afterwards
 * accepted by the provider with redirect_uri=http://localhost:8787/callback,
 * because augmentOAuthRegistrationRequest merges the three fixed Cursor URIs into
 * every registration. This file pins that behaviour so it cannot drift silently.
 *
 * It is deliberately not reported as a vulnerability: dynamic client
 * registration is open (RFC 7591), and the provider accepts ANY redirect_uri a
 * client registers — including all three injected values — so merging them in
 * adds no reachability an attacker did not already have. The three values are
 * source constants, never echoed from the request body, so this is not an open
 * redirect the caller can steer. Verified against
 * @cloudflare/workers-oauth-provider@0.8.2 directly: registering each injected
 * URI on its own returns 201 with that URI echoed back.
 *
 * Modeled on test/integration/oauth-client-expiry.test.ts: the real provider is
 * inlined by vitest.config.ts, so stub only `cloudflare:workers`.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({ WorkerEntrypoint: class {} }));
vi.unmock("@cloudflare/workers-oauth-provider");
import worker from "../../src/index";
import { CURSOR_MCP_REDIRECT_URIS } from "../../src/oauth/register";
import { ensureOAuthNoExpiryMigration, resetOAuthNoExpiryMigrationLatch } from "../../src/oauth/no-expiry-migration";
import { makeTestEnv } from "../helpers/make-env";
import type { Env } from "../../src/env";

const ctx = { waitUntil: (_p: Promise<unknown>) => {}, passThroughOnException() {} } as unknown as ExecutionContext;
const ORIGIN = "https://brain.example";
const VERIFIER = "a".repeat(64);
const INJECTED = "http://localhost:8787/callback";

/**
 * The real provider reads its records with `get(key, { type: "json" })` and
 * expects a parsed object back. makeMemoryKV's `get` only understands a string
 * `type`, so it would hand the provider the raw JSON string and client lookup
 * would fail; this double honours both forms.
 */
function makeProviderKV(): KVNamespace {
  const store = new Map<string, string>();
  return {
    async get(key: string, opts?: string | { type?: string }) {
      const value = store.get(key);
      if (value === undefined) return null;
      const type = typeof opts === "string" ? opts : opts?.type;
      return type === "json" ? JSON.parse(value) : value;
    },
    async put(key: string, value: string) { store.set(key, String(value)); },
    async delete(key: string) { store.delete(key); },
    async list(opts: { prefix?: string } = {}) {
      return {
        keys: [...store.keys()].filter((k) => !opts.prefix || k.startsWith(opts.prefix)).map((name) => ({ name })),
        list_complete: true,
        cacheStatus: null,
      };
    },
  } as unknown as KVNamespace;
}

async function pkceChallenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return btoa(String.fromCharCode(...new Uint8Array(digest))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function register(env: Env, redirectUris: string[]): Promise<string> {
  const res = await worker.fetch(
    new Request(`${ORIGIN}/oauth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ redirect_uris: redirectUris, client_name: "Claude", token_endpoint_auth_method: "none" }),
    }),
    env,
    ctx,
  );
  expect(res.status).toBe(201);
  return ((await res.json()) as { client_id: string }).client_id;
}

async function authorize(env: Env, clientId: string, redirectUri: string): Promise<Response> {
  const q = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    state: "s",
    code_challenge: await pkceChallenge(VERIFIER),
    code_challenge_method: "S256",
  });
  const form = new FormData();
  form.set("password", env.AUTH_TOKEN);
  return worker.fetch(new Request(`${ORIGIN}/oauth/authorize?${q}`, { method: "POST", body: form }), env, ctx);
}

let env: Env;

beforeEach(async () => {
  env = makeTestEnv(undefined, { OAUTH_KV: makeProviderKV() });
  resetOAuthNoExpiryMigrationLatch();
  await ensureOAuthNoExpiryMigration(env);
});

describe("Cursor callback URIs injected at registration", () => {
  it("accepts an injected Cursor callback the client never registered", async () => {
    expect(CURSOR_MCP_REDIRECT_URIS).toContain(INJECTED);

    const clientId = await register(env, ["https://attacker.example/cb"]);
    const res = await authorize(env, clientId, INJECTED);

    expect(res.status).toBe(302);
    const location = new URL(res.headers.get("Location")!);
    expect(`${location.origin}${location.pathname}`).toBe(INJECTED);
    expect(location.searchParams.get("code")).toBeTruthy();
  });

  it("still refuses a redirect_uri that is neither registered nor injected", async () => {
    const clientId = await register(env, ["https://attacker.example/cb"]);
    const res = await authorize(env, clientId, "https://other.example/cb");
    expect(res.status).not.toBe(302);
  });
});
