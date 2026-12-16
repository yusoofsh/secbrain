/**
 * Minimal WebAuthn (passkey) verification for the Worker.
 *
 * Only the parts a server actually needs are implemented: CBOR decoding of the
 * attestation object and COSE key, authenticator-data parsing, and signature
 * verification with Web Crypto. Attestation statements are not evaluated — the
 * server trusts the credential public key once the authenticator proves
 * possession of it, which is all passkey sign-in needs.
 */

export type CborValue =
  | number
  | string
  | Uint8Array
  | boolean
  | null
  | undefined
  | CborValue[]
  | Map<CborValue, CborValue>;

export function b64urlEncode(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function b64urlDecode(value: string): Uint8Array {
  const pad = value.length % 4 === 0 ? "" : "=".repeat(4 - (value.length % 4));
  const b64 = value.replace(/-/g, "+").replace(/_/g, "/") + pad;
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function generateChallenge(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return b64urlEncode(bytes);
}

export function randomToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return b64urlEncode(bytes);
}

async function sha256(bytes: Uint8Array): Promise<Uint8Array> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return new Uint8Array(digest);
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

class CborDecoder {
  private pos = 0;
  private readonly view: DataView;

  constructor(private readonly data: Uint8Array) {
    this.view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  }

  decode(): CborValue {
    const value = this.read();
    if (this.pos !== this.data.length) throw new Error("Trailing bytes after CBOR value");
    return value;
  }

  private read(): CborValue {
    if (this.pos >= this.data.length) throw new Error("Unexpected end of CBOR");
    const initial = this.data[this.pos++];
    const major = initial >> 5;
    const ai = initial & 0x1f;
    if (major === 0) return this.readLength(ai);
    if (major === 1) return -1 - this.readLength(ai);
    if (major === 2) {
      const len = this.readLength(ai);
      const bytes = this.data.slice(this.pos, this.pos + len);
      if (bytes.length !== len) throw new Error("Truncated CBOR byte string");
      this.pos += len;
      return bytes;
    }
    if (major === 3) {
      const len = this.readLength(ai);
      const bytes = this.data.slice(this.pos, this.pos + len);
      if (bytes.length !== len) throw new Error("Truncated CBOR text string");
      this.pos += len;
      return new TextDecoder().decode(bytes);
    }
    if (major === 4) {
      const len = this.readLength(ai);
      const out: CborValue[] = [];
      for (let i = 0; i < len; i++) out.push(this.read());
      return out;
    }
    if (major === 5) {
      const len = this.readLength(ai);
      const out = new Map<CborValue, CborValue>();
      for (let i = 0; i < len; i++) {
        const key = this.read();
        out.set(key, this.read());
      }
      return out;
    }
    if (major === 6) {
      this.readLength(ai);
      return this.read();
    }
    if (major === 7) {
      if (ai === 20) return false;
      if (ai === 21) return true;
      if (ai === 22) return null;
      if (ai === 23) return undefined;
      if (ai === 24) return this.readUint(1);
      if (ai === 25) return this.readFloat16();
      if (ai === 26) {
        const value = this.view.getFloat32(this.pos);
        this.pos += 4;
        return value;
      }
      if (ai === 27) {
        const value = this.view.getFloat64(this.pos);
        this.pos += 8;
        return value;
      }
      return ai;
    }
    throw new Error("Unsupported CBOR major type");
  }

  private readLength(ai: number): number {
    if (ai < 24) return ai;
    if (ai === 24) return this.readUint(1);
    if (ai === 25) return this.readUint(2);
    if (ai === 26) return this.readUint(4);
    if (ai === 27) return this.readUint(8);
    throw new Error("Indefinite-length CBOR is not supported");
  }

  private readUint(bytes: number): number {
    if (this.pos + bytes > this.data.length) throw new Error("Truncated CBOR length");
    let value = 0;
    for (let i = 0; i < bytes; i++) value = value * 256 + this.data[this.pos++];
    return value;
  }

  private readFloat16(): number {
    if (this.pos + 2 > this.data.length) throw new Error("Truncated CBOR float");
    const half = this.view.getUint16(this.pos);
    this.pos += 2;
    const sign = half & 0x8000 ? -1 : 1;
    const exp = (half >> 10) & 0x1f;
    const frac = half & 0x3ff;
    if (exp === 0) return sign * Math.pow(2, -14) * (frac / 1024);
    if (exp === 31) return frac ? NaN : sign * Infinity;
    return sign * Math.pow(2, exp - 15) * (1 + frac / 1024);
  }
}

export function decodeCbor(bytes: Uint8Array): CborValue {
  return new CborDecoder(bytes).decode();
}

export interface CoseKey {
  kty: number;
  alg: number;
  crv?: number;
  x?: Uint8Array;
  y?: Uint8Array;
  n?: Uint8Array;
  e?: Uint8Array;
}

export function parseCoseKey(bytes: Uint8Array): CoseKey {
  const decoded = decodeCbor(bytes);
  if (!(decoded instanceof Map)) throw new Error("Invalid COSE key");
  const kty = Number(decoded.get(1));
  const alg = Number(decoded.get(3));
  if (!Number.isFinite(kty) || !Number.isFinite(alg)) throw new Error("Invalid COSE key");
  const key: CoseKey = { kty, alg };
  const crv = decoded.get(-1);
  const x = decoded.get(-2);
  const y = decoded.get(-3);
  const n = decoded.get(-1);
  const e = decoded.get(-2);
  if (kty === 2) {
    if (typeof crv !== "number" || !(x instanceof Uint8Array) || !(y instanceof Uint8Array)) {
      throw new Error("Invalid EC2 COSE key");
    }
    key.crv = crv;
    key.x = x;
    key.y = y;
  } else if (kty === 3) {
    if (!(n instanceof Uint8Array) || !(e instanceof Uint8Array)) {
      throw new Error("Invalid RSA COSE key");
    }
    key.n = n;
    key.e = e;
  } else {
    throw new Error("Unsupported COSE key type");
  }
  return key;
}

async function importCoseKey(bytes: Uint8Array): Promise<{ key: CryptoKey; alg: number }> {
  const cose = parseCoseKey(bytes);
  if (cose.alg === -7) {
    if (cose.kty !== 2 || cose.crv !== 1 || !cose.x || !cose.y) throw new Error("Unsupported EC2 key");
    const jwk: JsonWebKey = {
      kty: "EC",
      crv: "P-256",
      x: b64urlEncode(cose.x),
      y: b64urlEncode(cose.y),
      ext: true,
    };
    const key = await crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    return { key, alg: cose.alg };
  }
  if (cose.alg === -257) {
    if (cose.kty !== 3 || !cose.n || !cose.e) throw new Error("Unsupported RSA key");
    const jwk: JsonWebKey = {
      kty: "RSA",
      n: b64urlEncode(cose.n),
      e: b64urlEncode(cose.e),
      alg: "RS256",
      ext: true,
    };
    const key = await crypto.subtle.importKey(
      "jwk",
      jwk,
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"],
    );
    return { key, alg: cose.alg };
  }
  throw new Error("Unsupported passkey algorithm");
}

/** WebAuthn ES256 signatures are ASN.1 DER; Web Crypto expects raw r||s. */
function derToRawEcdsaSignature(der: Uint8Array): Uint8Array {
  if (der.length < 8 || der[0] !== 0x30) throw new Error("Invalid ECDSA signature");
  let offset = 2;
  if (der[1] & 0x80) offset += der[1] & 0x7f;
  const readInt = (): Uint8Array => {
    if (der[offset++] !== 0x02) throw new Error("Invalid ECDSA signature");
    let len = der[offset++];
    if (len & 0x80) {
      const count = len & 0x7f;
      len = 0;
      for (let i = 0; i < count; i++) len = (len << 8) | der[offset++];
    }
    let bytes = der.slice(offset, offset + len);
    offset += len;
    while (bytes.length > 32 && bytes[0] === 0) bytes = bytes.slice(1);
    if (bytes.length > 32) throw new Error("Invalid ECDSA signature integer");
    const out = new Uint8Array(32);
    out.set(bytes, 32 - bytes.length);
    return out;
  };
  const r = readInt();
  const s = readInt();
  const out = new Uint8Array(64);
  out.set(r, 0);
  out.set(s, 32);
  return out;
}

async function verifySignature(
  alg: number,
  key: CryptoKey,
  signature: Uint8Array,
  data: Uint8Array,
): Promise<boolean> {
  if (alg === -7) {
    const raw = signature.length === 64 ? signature : derToRawEcdsaSignature(signature);
    return crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, raw, data);
  }
  if (alg === -257) {
    return crypto.subtle.verify({ name: "RSASSA-PKCS1-v1_5" }, key, signature, data);
  }
  return false;
}

export interface ParsedAuthData {
  rpIdHash: Uint8Array;
  flags: number;
  signCount: number;
  credentialId?: Uint8Array;
  credentialPublicKey?: Uint8Array;
}

export function parseAuthenticatorData(authData: Uint8Array): ParsedAuthData {
  if (authData.length < 37) throw new Error("Authenticator data too short");
  const rpIdHash = authData.slice(0, 32);
  const flags = authData[32];
  const signCount =
    ((authData[33] << 24) | (authData[34] << 16) | (authData[35] << 8) | authData[36]) >>> 0;
  const parsed: ParsedAuthData = { rpIdHash, flags, signCount };
  if (flags & 0x40) {
    if (authData.length < 55) throw new Error("Authenticator data missing credential data");
    const credIdLen = (authData[53] << 8) | authData[54];
    const credIdStart = 55;
    const credIdEnd = credIdStart + credIdLen;
    if (authData.length <= credIdEnd) throw new Error("Authenticator data missing public key");
    parsed.credentialId = authData.slice(credIdStart, credIdEnd);
    parsed.credentialPublicKey = authData.slice(credIdEnd);
  }
  return parsed;
}

export interface ClientData {
  type: string;
  challenge: string;
  origin: string;
  crossOrigin?: boolean;
}

export function parseClientDataJSON(value: string): { data: ClientData; raw: Uint8Array } {
  const raw = b64urlDecode(value);
  let data: ClientData;
  try {
    data = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    throw new Error("Invalid client data JSON");
  }
  if (!data || typeof data !== "object" || typeof data.type !== "string" || typeof data.challenge !== "string" || typeof data.origin !== "string") {
    throw new Error("Invalid client data");
  }
  return { data, raw };
}

export interface RegistrationVerification {
  credentialId: string;
  publicKey: string;
  alg: number;
  counter: number;
}

export async function verifyRegistrationResponse(input: {
  credential: any;
  expectedChallenge: string;
  expectedOrigin: string;
  expectedRpId: string;
}): Promise<RegistrationVerification> {
  const credential = input.credential;
  if (!credential || credential.type !== "public-key") throw new Error("Invalid credential");
  const response = credential.response;
  if (
    !response ||
    typeof response.clientDataJSON !== "string" ||
    typeof response.attestationObject !== "string"
  ) {
    throw new Error("Invalid registration response");
  }
  const { data: clientData } = parseClientDataJSON(response.clientDataJSON);
  if (clientData.type !== "webauthn.create") throw new Error("Unexpected client data type");
  if (clientData.challenge !== input.expectedChallenge) throw new Error("Challenge mismatch");
  if (clientData.origin !== input.expectedOrigin) throw new Error("Origin mismatch");

  const attestation = decodeCbor(b64urlDecode(response.attestationObject));
  if (!(attestation instanceof Map)) throw new Error("Invalid attestation object");
  const authDataBytes = attestation.get("authData");
  if (!(authDataBytes instanceof Uint8Array)) throw new Error("Invalid attestation authData");

  const authData = parseAuthenticatorData(authDataBytes);
  if (!(authData.flags & 0x01)) throw new Error("User presence not verified");
  if (!authData.credentialId || !authData.credentialPublicKey) throw new Error("Missing credential data");

  const expectedRpIdHash = await sha256(new TextEncoder().encode(input.expectedRpId));
  if (!bytesEqual(authData.rpIdHash, expectedRpIdHash)) throw new Error("RP ID mismatch");

  const cose = parseCoseKey(authData.credentialPublicKey);
  await importCoseKey(authData.credentialPublicKey);
  const credentialId = b64urlEncode(authData.credentialId);
  if (credential.id && credential.id !== credentialId) throw new Error("Credential ID mismatch");
  return {
    credentialId,
    publicKey: b64urlEncode(authData.credentialPublicKey),
    alg: cose.alg,
    counter: authData.signCount,
  };
}

export async function verifyAuthenticationResponse(input: {
  credential: any;
  expectedChallenge: string;
  expectedOrigin: string;
  expectedRpId: string;
  publicKey: string;
  alg: number;
  storedCounter: number;
}): Promise<{ counter: number }> {
  const credential = input.credential;
  if (!credential || credential.type !== "public-key") throw new Error("Invalid credential");
  const response = credential.response;
  if (
    !response ||
    typeof response.clientDataJSON !== "string" ||
    typeof response.authenticatorData !== "string" ||
    typeof response.signature !== "string"
  ) {
    throw new Error("Invalid authentication response");
  }
  const { data: clientData, raw: clientDataRaw } = parseClientDataJSON(response.clientDataJSON);
  if (clientData.type !== "webauthn.get") throw new Error("Unexpected client data type");
  if (clientData.challenge !== input.expectedChallenge) throw new Error("Challenge mismatch");
  if (clientData.origin !== input.expectedOrigin) throw new Error("Origin mismatch");

  const authDataBytes = b64urlDecode(response.authenticatorData);
  const authData = parseAuthenticatorData(authDataBytes);
  if (!(authData.flags & 0x01)) throw new Error("User presence not verified");
  const expectedRpIdHash = await sha256(new TextEncoder().encode(input.expectedRpId));
  if (!bytesEqual(authData.rpIdHash, expectedRpIdHash)) throw new Error("RP ID mismatch");

  const clientDataHash = await sha256(clientDataRaw);
  const signedData = new Uint8Array(authDataBytes.length + clientDataHash.length);
  signedData.set(authDataBytes, 0);
  signedData.set(clientDataHash, authDataBytes.length);

  const { key, alg } = await importCoseKey(b64urlDecode(input.publicKey));
  const signature = b64urlDecode(response.signature);
  const ok = await verifySignature(input.alg || alg, key, signature, signedData);
  if (!ok) throw new Error("Invalid signature");
  if (input.storedCounter > 0 && authData.signCount <= input.storedCounter) {
    throw new Error("Authenticator counter did not increase");
  }
  return { counter: authData.signCount };
}
