/**
 * Dashboard passkey sign-in and management.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { describe, it, expect } from "vitest";

const ROOT = resolve(import.meta.dirname, "../..");
const SRC = ["public/utils.js", "public/js/i18n.js", "public/js/state.js", "public/js/passkey.js", "public/js/auth.js"]
  .map((rel) => readFileSync(resolve(ROOT, rel), "utf8"))
  .join("\n");

const IDS = [
  "auth-url",
  "auth-token",
  "auth-error",
  "auth-connect",
  "auth-passkey",
  "auth-overlay",
  "app",
  "menu-sheet",
  "passkeys-sheet",
  "passkeys-list",
  "passkey-status",
  "passkey-add-btn",
  "passkey-name",
];

function makeEl(id: string) {
  const classes = new Set<string>();
  return {
    id,
    style: {} as Record<string, string>,
    classList: {
      add: (c: string) => classes.add(c),
      remove: (c: string) => classes.delete(c),
      contains: (c: string) => classes.has(c),
    },
    value: "",
    textContent: "",
    innerHTML: "",
    disabled: false,
    setAttribute() {},
    getAttribute: () => null,
    hasAttribute: () => false,
    focus() {},
    addEventListener() {},
  };
}

function setup(opts: {
  supported?: boolean;
  fetchImpl?: (url: string, init?: any) => Promise<any>;
  credentialGet?: (opts: any) => Promise<any>;
} = {}) {
  const elements = new Map<string, any>();
  for (const id of IDS) elements.set(id, makeEl(id));
  elements.get("auth-url").value = "https://brain.example";
  const stored = new Map<string, string>();
  const navigator: any = { language: "en-US" };
  if (opts.supported !== false) {
    navigator.credentials = {
      get: opts.credentialGet || (async () => {
        throw new Error("not configured");
      }),
      create: async () => {
        throw new Error("not configured");
      },
    };
  }
  const ctx: any = {
    console,
    document: {
      documentElement: { lang: "en" },
      querySelector: () => makeEl(""),
      querySelectorAll: () => [],
      getElementById: (id?: string) => elements.get(id ?? "") ?? makeEl(id ?? ""),
      createElement: () => makeEl(""),
      addEventListener() {},
      removeEventListener() {},
      body: { style: {}, appendChild() {} },
    },
    localStorage: {
      getItem: (k: string) => stored.get(k) ?? null,
      setItem: (k: string, v: string) => stored.set(k, v),
      removeItem: (k: string) => stored.delete(k),
    },
    navigator,
    fetch: opts.fetchImpl || (async () => ({ ok: true, status: 200, json: async () => ({}) })),
    btoa: (s: string) => Buffer.from(s, "binary").toString("base64"),
    atob: (s: string) => Buffer.from(s, "base64").toString("binary"),
    setTimeout,
    clearTimeout,
  };
  ctx.window = {
    location: { origin: "https://brain.example" },
    PublicKeyCredential: opts.supported === false ? undefined : function PublicKeyCredential() {},
  };
  vm.createContext(ctx);
  vm.runInContext(SRC, ctx);
  ctx.initI18n("en");
  vm.runInContext(`showApp = function () { shown = true }; var shown = false`, ctx);
  return { ctx, els: elements, stored };
}

const bytes = (text: string) => new TextEncoder().encode(text).buffer;

describe("dashboard passkey sign-in", () => {
  it("signs in with a passkey and stores the session token", async () => {
    const calls: string[] = [];
    const { ctx, stored } = setup({
      fetchImpl: async (url: string) => {
        calls.push(url);
        if (url.endsWith("/auth/passkey/login/options")) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ ok: true, challenge: "Y2hhbGxlbmdl", rpId: "brain.example", allowCredentials: [] }),
          };
        }
        if (url.endsWith("/auth/passkey/login/verify")) {
          return { ok: true, status: 200, json: async () => ({ ok: true, token: "session-token" }) };
        }
        return { ok: true, status: 200, json: async () => ({}) };
      },
      credentialGet: async (options: any) => {
        expect(options.publicKey.rpId).toBe("brain.example");
        return {
          id: "cred-1",
          rawId: bytes("cred-1"),
          type: "public-key",
          response: {
            clientDataJSON: bytes("{}"),
            authenticatorData: bytes("auth"),
            signature: bytes("sig"),
            userHandle: null,
          },
        };
      },
    });
    await ctx.passkeySignIn();
    expect(calls).toEqual([
      "https://brain.example/auth/passkey/login/options",
      "https://brain.example/auth/passkey/login/verify",
    ]);
    expect(stored.get("sb_token")).toBe("session-token");
    expect(stored.get("sb_url")).toBe("https://brain.example");
    expect(ctx.shown).toBe(true);
  });

  it("shows a localised error when the passkey prompt is cancelled", async () => {
    const { ctx, els } = setup({
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({ ok: true, challenge: "Y2hhbGxlbmdl", rpId: "brain.example", allowCredentials: [] }),
      }),
      credentialGet: async () => {
        const err: any = new Error("cancelled");
        err.name = "NotAllowedError";
        throw err;
      },
    });
    await ctx.passkeySignIn();
    expect(els.get("auth-error").textContent).toBe("Passkey prompt was cancelled.");
    expect(els.get("auth-passkey").disabled).toBe(false);
  });

  it("hides the passkey button when the browser has no WebAuthn support", () => {
    const { ctx, els } = setup({ supported: false });
    ctx.initPasskeyUi();
    expect(els.get("auth-passkey").style.display).toBe("none");
  });
});
