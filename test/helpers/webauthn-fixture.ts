import { b64urlDecode, b64urlEncode } from "../../src/lib/webauthn";

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function uint32BE(value: number): Uint8Array {
  return new Uint8Array([(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff]);
}

export function cborEncode(value: unknown): Uint8Array {
  const chunks: number[] = [];
  const head = (major: number, n: number) => {
    if (n < 24) chunks.push((major << 5) | n);
    else if (n < 0x100) chunks.push((major << 5) | 24, n);
    else if (n < 0x10000) chunks.push((major << 5) | 25, (n >>> 8) & 0xff, n & 0xff);
    else if (n < 0x100000000) chunks.push((major << 5) | 26, (n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff);
    else {
      const hi = Math.floor(n / 0x100000000);
      const lo = n >>> 0;
      chunks.push((major << 5) | 27, (hi >>> 24) & 0xff, (hi >>> 16) & 0xff, (hi >>> 8) & 0xff, hi & 0xff);
      chunks.push((lo >>> 24) & 0xff, (lo >>> 16) & 0xff, (lo >>> 8) & 0xff, lo & 0xff);
    }
  };
  const write = (v: unknown) => {
    if (typeof v === "number") {
      if (Number.isInteger(v)) {
        if (v >= 0) head(0, v);
        else head(1, -1 - v);
      } else {
        chunks.push(0xfb);
        const buf = new ArrayBuffer(8);
        new DataView(buf).setFloat64(0, v);
        chunks.push(...new Uint8Array(buf));
      }
    } else if (typeof v === "string") {
      const bytes = new TextEncoder().encode(v);
      head(3, bytes.length);
      chunks.push(...bytes);
    } else if (v instanceof Uint8Array) {
      head(2, v.length);
      chunks.push(...v);
    } else if (Array.isArray(v)) {
      head(4, v.length);
      for (const item of v) write(item);
    } else if (v instanceof Map) {
      head(5, v.size);
      for (const [k, val] of v) {
        write(k);
        write(val);
      }
    } else if (v === false) chunks.push(0xf4);
    else if (v === true) chunks.push(0xf5);
    else if (v === null) chunks.push(0xf6);
    else throw new Error("Unsupported CBOR fixture value");
  };
  write(value);
  return new Uint8Array(chunks);
}

function rawEcdsaToDer(raw: Uint8Array): Uint8Array {
  const encodeInt = (bytes: Uint8Array): Uint8Array => {
    let i = 0;
    while (i < bytes.length - 1 && bytes[i] === 0) i++;
    let value: Uint8Array = bytes.slice(i);
    if (value[0] & 0x80) value = concat([new Uint8Array([0]), value]);
    return concat([new Uint8Array([0x02, value.length]), value]);
  };
  const body = concat([encodeInt(raw.slice(0, 32)), encodeInt(raw.slice(32))]);
  return concat([new Uint8Array([0x30, body.length]), body]);
}

export interface PasskeyFixture {
  keyPair: CryptoKeyPair;
  credentialId: string;
  coseKey: Uint8Array;
  makeRegistration: (challenge: string) => Promise<any>;
  makeAssertion: (challenge: string, signCount?: number) => Promise<any>;
}

export async function makePasskeyFixture(opts: { rpId: string; origin: string }): Promise<PasskeyFixture> {
  const keyPair = (await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const jwk = (await crypto.subtle.exportKey("jwk", keyPair.publicKey)) as JsonWebKey;
  const x = b64urlDecode(jwk.x!);
  const y = b64urlDecode(jwk.y!);
  const coseKey = cborEncode(
    new Map<unknown, unknown>([
      [1, 2],
      [3, -7],
      [-1, 1],
      [-2, x],
      [-3, y],
    ]),
  );
  const credId = crypto.getRandomValues(new Uint8Array(16));
  const credentialId = b64urlEncode(credId);
  const rpIdHash = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(opts.rpId)),
  );

  const buildAuthData = (flags: number, signCount: number, includeCredential: boolean): Uint8Array => {
    const parts: Uint8Array[] = [rpIdHash, new Uint8Array([flags]), uint32BE(signCount)];
    if (includeCredential) {
      parts.push(new Uint8Array(16));
      parts.push(new Uint8Array([(credId.length >>> 8) & 0xff, credId.length & 0xff]));
      parts.push(credId);
      parts.push(coseKey);
    }
    return concat(parts);
  };

  const makeRegistration = async (challenge: string) => {
    const clientData = new TextEncoder().encode(
      JSON.stringify({ type: "webauthn.create", challenge, origin: opts.origin, crossOrigin: false }),
    );
    const authData = buildAuthData(0x41, 0, true);
    const attestationObject = cborEncode(
      new Map<unknown, unknown>([
        ["fmt", "none"],
        ["attStmt", new Map()],
        ["authData", authData],
      ]),
    );
    return {
      id: credentialId,
      rawId: credentialId,
      type: "public-key",
      response: {
        clientDataJSON: b64urlEncode(clientData),
        attestationObject: b64urlEncode(attestationObject),
        transports: ["internal"],
      },
    };
  };

  const makeAssertion = async (challenge: string, signCount = 1) => {
    const clientData = new TextEncoder().encode(
      JSON.stringify({ type: "webauthn.get", challenge, origin: opts.origin, crossOrigin: false }),
    );
    const authData = buildAuthData(0x01, signCount, false);
    const clientDataHash = new Uint8Array(await crypto.subtle.digest("SHA-256", clientData));
    const signedData = concat([authData, clientDataHash]);
    const rawSignature = new Uint8Array(
      await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, keyPair.privateKey, signedData),
    );
    return {
      id: credentialId,
      rawId: credentialId,
      type: "public-key",
      response: {
        clientDataJSON: b64urlEncode(clientData),
        authenticatorData: b64urlEncode(authData),
        signature: b64urlEncode(rawEcdsaToDer(rawSignature)),
        userHandle: null,
      },
    };
  };

  return { keyPair, credentialId, coseKey, makeRegistration, makeAssertion };
}
