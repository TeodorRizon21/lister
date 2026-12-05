import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Autentificare server-to-server pentru integrarea cu pay.platinumsocial.ro.
 * Semnătura: hex(HMAC-SHA256(PLATINUM_INTEGRATION_SECRET, `${timestamp}.${body}`)),
 * trimisă în `x-platinum-signature`, cu `x-platinum-timestamp` (secunde Unix).
 */
const MAX_SKEW_SECONDS = 300;

export function integrationSecret() {
  const secret = process.env.PLATINUM_INTEGRATION_SECRET?.trim();
  return secret && secret.length >= 32 ? secret : null;
}

export function signIntegrationBody(secret: string, timestamp: string, body: string) {
  return createHmac("sha256", secret).update(`${timestamp}.${body}`, "utf8").digest("hex");
}

export type VerifyResult = { ok: true } | { ok: false; status: number; error: string };

export function verifyIntegrationRequest(headers: Headers, body: string): VerifyResult {
  const secret = integrationSecret();
  if (!secret) return { ok: false, status: 503, error: "integration-disabled" };

  const timestamp = headers.get("x-platinum-timestamp") ?? "";
  const signature = (headers.get("x-platinum-signature") ?? "").toLowerCase();
  const ts = Number(timestamp);
  if (!/^\d+$/.test(timestamp) || Math.abs(Date.now() / 1000 - ts) > MAX_SKEW_SECONDS) {
    return { ok: false, status: 401, error: "stale-timestamp" };
  }

  const expected = signIntegrationBody(secret, timestamp, body);
  if (
    signature.length !== expected.length ||
    !timingSafeEqual(Buffer.from(signature), Buffer.from(expected))
  ) {
    return { ok: false, status: 401, error: "invalid-signature" };
  }
  return { ok: true };
}
