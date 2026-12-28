/** Reject ambient credential, database, emulator, proxy and metadata overrides in every qualification entry. */
export function assertQualificationAmbientEnvironment(env: NodeJS.ProcessEnv): void {
  const forbidden = ["GOOGLE_APPLICATION_CREDENTIALS", "FIREBASE_CONFIG", "FIREBASE_AUTH_EMULATOR_HOST", "FIRESTORE_EMULATOR_HOST",
    "DATABASE_URL", "NOSPACE_STAGING_CONFIG", "GCE_METADATA_HOST", "GCE_METADATA_IP", "GCE_METADATA_ROOT", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"];
  if (Object.keys(env).some(k => forbidden.includes(k.toUpperCase()) || k.toUpperCase().startsWith("PG"))) {
    throw new Error("qualification-environment-rejected");
  }
}
