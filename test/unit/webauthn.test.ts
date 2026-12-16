import { describe, it, expect } from "vitest";
import {
  b64urlDecode,
  b64urlEncode,
  decodeCbor,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from "../../src/lib/webauthn";
import { cborEncode, makePasskeyFixture } from "../helpers/webauthn-fixture";

describe("WebAuthn verification", () => {
  it("round-trips base64url and CBOR", () => {
    const bytes = new Uint8Array([0, 1, 2, 250, 251, 252, 253, 254, 255]);
    expect(b64urlDecode(b64urlEncode(bytes))).toEqual(bytes);
    const value = new Map<unknown, unknown>([
      ["fmt", "none"],
      [1, 2],
      [-1, -7],
      ["data", bytes],
      ["list", [1, "two", true, null]],
    ]);
    const decoded = decodeCbor(cborEncode(value)) as Map<unknown, unknown>;
    expect(decoded.get("fmt")).toBe("none");
    expect(decoded.get(1)).toBe(2);
    expect(decoded.get(-1)).toBe(-7);
    expect(decoded.get("data")).toEqual(bytes);
    expect(decoded.get("list")).toEqual([1, "two", true, null]);
  });

  it("verifies a registration response", async () => {
    const fixture = await makePasskeyFixture({ rpId: "brain.example", origin: "https://brain.example" });
    const credential = await fixture.makeRegistration("challenge-1");
    const verified = await verifyRegistrationResponse({
      credential,
      expectedChallenge: "challenge-1",
      expectedOrigin: "https://brain.example",
      expectedRpId: "brain.example",
    });
    expect(verified.credentialId).toBe(fixture.credentialId);
    expect(verified.alg).toBe(-7);
    expect(verified.counter).toBe(0);
    expect(b64urlDecode(verified.publicKey)).toEqual(fixture.coseKey);
  });

  it("rejects a registration with the wrong challenge, origin, or RP ID", async () => {
    const fixture = await makePasskeyFixture({ rpId: "brain.example", origin: "https://brain.example" });
    const credential = await fixture.makeRegistration("challenge-1");
    await expect(
      verifyRegistrationResponse({
        credential,
        expectedChallenge: "other",
        expectedOrigin: "https://brain.example",
        expectedRpId: "brain.example",
      }),
    ).rejects.toThrow(/Challenge mismatch/);
    await expect(
      verifyRegistrationResponse({
        credential,
        expectedChallenge: "challenge-1",
        expectedOrigin: "https://evil.example",
        expectedRpId: "brain.example",
      }),
    ).rejects.toThrow(/Origin mismatch/);
    await expect(
      verifyRegistrationResponse({
        credential,
        expectedChallenge: "challenge-1",
        expectedOrigin: "https://brain.example",
        expectedRpId: "other.example",
      }),
    ).rejects.toThrow(/RP ID mismatch/);
  });

  it("verifies an assertion and enforces the signature counter", async () => {
    const fixture = await makePasskeyFixture({ rpId: "brain.example", origin: "https://brain.example" });
    const registration = await fixture.makeRegistration("reg");
    const verified = await verifyRegistrationResponse({
      credential: registration,
      expectedChallenge: "reg",
      expectedOrigin: "https://brain.example",
      expectedRpId: "brain.example",
    });
    const assertion = await fixture.makeAssertion("login-1", 1);
    const result = await verifyAuthenticationResponse({
      credential: assertion,
      expectedChallenge: "login-1",
      expectedOrigin: "https://brain.example",
      expectedRpId: "brain.example",
      publicKey: verified.publicKey,
      alg: verified.alg,
      storedCounter: 0,
    });
    expect(result.counter).toBe(1);

    await expect(
      verifyAuthenticationResponse({
        credential: await fixture.makeAssertion("login-2", 1),
        expectedChallenge: "login-2",
        expectedOrigin: "https://brain.example",
        expectedRpId: "brain.example",
        publicKey: verified.publicKey,
        alg: verified.alg,
        storedCounter: 1,
      }),
    ).rejects.toThrow(/counter/i);
  });

  it("rejects a tampered assertion signature", async () => {
    const fixture = await makePasskeyFixture({ rpId: "brain.example", origin: "https://brain.example" });
    const verified = await verifyRegistrationResponse({
      credential: await fixture.makeRegistration("reg"),
      expectedChallenge: "reg",
      expectedOrigin: "https://brain.example",
      expectedRpId: "brain.example",
    });
    const assertion = await fixture.makeAssertion("login", 1);
    const sig = b64urlDecode(assertion.response.signature);
    sig[sig.length - 1] ^= 0xff;
    assertion.response.signature = b64urlEncode(sig);
    await expect(
      verifyAuthenticationResponse({
        credential: assertion,
        expectedChallenge: "login",
        expectedOrigin: "https://brain.example",
        expectedRpId: "brain.example",
        publicKey: verified.publicKey,
        alg: verified.alg,
        storedCounter: 0,
      }),
    ).rejects.toThrow(/Invalid signature/);
  });
});
