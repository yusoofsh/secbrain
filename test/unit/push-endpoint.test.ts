/**
 * validatePushEndpoint (src/routes/push.ts) is the SSRF boundary for the Web
 * Push endpoint: src/push/send.ts fetches the stored endpoint verbatim, so a
 * subscription pointing at localhost, a private name or cloud metadata must be
 * refused before it is ever stored.
 */
import { describe, it, expect } from "vitest";
import { validatePushEndpoint } from "../../src/routes/push";

const REJECTED = [
  "http://example.com/x",
  "https://127.0.0.1/x",
  "https://169.254.169.254/latest/meta-data/",
  "https://localhost/x",
  "https://a.internal/x",
  "https://user:pw@example.com/x",
  "https://example.com:8443/x",
];

const ACCEPTED = [
  "https://fcm.googleapis.com/fcm/send/abc",
  "https://updates.push.services.mozilla.com/wpush/v2/xyz",
  "https://push.example.com/1",
];

describe("validatePushEndpoint", () => {
  for (const endpoint of REJECTED)
    it(`rejects ${endpoint}`, () => {
      const result = validatePushEndpoint(endpoint);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.length).toBeGreaterThan(0);
    });

  for (const endpoint of ACCEPTED)
    it(`accepts ${endpoint}`, () => {
      expect(validatePushEndpoint(endpoint)).toEqual({ ok: true });
    });
});
