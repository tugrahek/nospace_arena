import { readFileSync } from "node:fs";
import { parseQualificationConfig } from "../src/qualification/config.js";
import { crc32c } from "../src/staging/kms.js";

/** Synthetic configuration only; endpoint examples are never resolved by offline tests. */
export function rawQualificationConfig() {
  const raw = JSON.parse(readFileSync("ops/qualification-config.example.json", "utf8"));
  raw.image = raw.image.replace("REPLACE_WITH_REVIEWED_IMAGE_DIGEST", "b".repeat(64));
  raw.passwordVersion = raw.passwordVersion.replace("REPLACE_WITH_PINNED_NUMBER", "7");
  raw.neon.deploymentIdentity = "a".repeat(64);
  raw.neon.sessionExpiresAt = new Date(Date.now() + 3600000).toISOString();
  return raw;
}
export function qualificationFixture() { return parseQualificationConfig(rawQualificationConfig()); }

/** Secret-manager-shaped synthetic response with a real integrity checksum, never a provider credential. */
export function secretResult(version: string, text = "SYNTHETIC_QUALIFICATION_PASSWORD") {
  const bytes = Buffer.from(text);
  return { name: version, payload: { data: bytes.toString("base64"), dataCrc32c: crc32c(bytes) } };
}
