import { Compute } from "google-auth-library";
import { assertQualificationConfig, assertQualificationEnvironment, QUALIFICATION_LIMITS } from "./config.js";
import type { QualificationConfig } from "./config.js";
import type { NeonPassword } from "../neon/connection.js";
import { crc32c } from "../staging/kms.js";
import { assertQualificationJobEnvironment } from "./job_config.js";

export type SecretTransport = (version: string) => Promise<unknown>;

/** Metadata-backed attached account only; no key file, local ADC discovery, project discovery or fallback. */
export function attachedSecretTransport(c: QualificationConfig, env: NodeJS.ProcessEnv = process.env): SecretTransport {
  return metadataTransport(c, () => assertQualificationEnvironment(c, env));
}

/** Same attached-account transport, with native Job validation instead of a fabricated service environment. */
export function attachedJobSecretTransport(c: QualificationConfig, env: NodeJS.ProcessEnv = process.env): SecretTransport {
  return metadataTransport(c, () => assertQualificationJobEnvironment(c, env));
}

function metadataTransport(c: QualificationConfig, check: () => void): SecretTransport {
  check();
  const auth = new Compute({ serviceAccountEmail: c.runtimeServiceAccount,
    scopes: ["https://www.googleapis.com/auth/cloud-platform"] });
  return async version => {
    try {
      check();
      if (version !== c.passwordVersion) throw new Error();
      const result = await auth.request({ url: `https://secretmanager.googleapis.com/v1/${version}:access`,
        method: "GET", timeout: QUALIFICATION_LIMITS.dependencyMs, retry: false,
        maxContentLength: QUALIFICATION_LIMITS.secretBytes * 2 });
      check(); return result.data;
    } catch { throw new Error("qualification-secret-unavailable"); }
  };
}

/** Fetch each new authentication without caching plaintext; validate exact version and expiry after every await. */
export function qualificationPassword(c: QualificationConfig, send: SecretTransport): NeonPassword {
  assertQualificationConfig(c);
  return async () => {
    let timer: NodeJS.Timeout | undefined; let bytes: Buffer | undefined;
    try {
      assertQualificationConfig(c);
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error()), QUALIFICATION_LIMITS.dependencyMs);
      });
      const result = await Promise.race([send(c.passwordVersion), deadline]);
      assertQualificationConfig(c);
      if (!result || typeof result !== "object") throw new Error();
      const r = result as { name?: unknown; payload?: { data?: unknown; dataCrc32c?: unknown } };
      const data = r.payload?.data;
      if (r.name !== c.passwordVersion || typeof data !== "string" || !data || data.length > QUALIFICATION_LIMITS.secretBytes * 2) throw new Error();
      bytes = Buffer.from(data, "base64");
      const text = bytes.toString("utf8");
      if (!bytes.length || bytes.length > QUALIFICATION_LIMITS.secretBytes || bytes.toString("base64") !== data ||
        String(r.payload?.dataCrc32c) !== crc32c(bytes) ||
        !Buffer.from(text, "utf8").equals(bytes) || !text.trim() || /[\u0000-\u001f\u007f]/u.test(text)) throw new Error();
      return text;
    } catch { throw new Error("qualification-secret-unavailable"); }
    finally { if (timer) clearTimeout(timer); bytes?.fill(0); }
  };
}
