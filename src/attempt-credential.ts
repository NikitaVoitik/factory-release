import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

const ATTEMPT_CREDENTIAL_BYTES = 32;

export function createAttemptCredential(): string {
  return randomBytes(ATTEMPT_CREDENTIAL_BYTES).toString("base64url");
}

export function digestAttemptCredential(credential: string): string {
  return createHash("sha256").update(credential, "utf8").digest("hex");
}

export function verifyAttemptCredential(credential: string, expectedDigest: string): boolean {
  const actual = Buffer.from(digestAttemptCredential(credential), "hex");
  const expected = Buffer.from(expectedDigest, "hex");

  return actual.length === expected.length && timingSafeEqual(actual, expected);
}
