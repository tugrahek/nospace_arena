import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { GoogleAuth } from 'google-auth-library';
import { Client } from 'pg';
import { loadConfig } from './staging_acceptance.mjs';
import { publishEmptyStaging, lookupStagingPublication, renewStagingSession } from '../dist/src/staging/publication.js';
import { stagingPublicationBinding } from '../dist/src/staging/config.js';

/** Default is local preparation only; it cannot manufacture upstream approval or publish a JSON image. */
async function main(args) {
  const [mode, configPath, requestPath, gate] = args;
  const c = loadConfig(configPath, mode === 'lookup' ? 'recovery' : 'active');
  if (mode === 'prepare' && args.length === 3) {
    writeFileSync(requestPath, JSON.stringify({ mode: 'OWNER_REVIEW_REQUIRED_NO_EXECUTION', binding: stagingPublicationBinding(c),
      sourceEvidence: 'REQUIRED: actual creation, upstream empty inventory, IAM/private target and writer exclusion evidence',
      sqlApproval: 'Schema operator only; no automatic approval INSERT or published marker',
      operatorIdentity: `nospace-stg-publisher@${c.projectId}.iam.gserviceaccount.com`,
      requiredOperation: 'Choose retained request ID/token; use only after separate owned execution authority',
      preservedFences: 97, productionAuthority: false }, null, 2), { flag: 'wx' });
    console.log('staging-publication-preparation-only'); return;
  }
  if (!['publish-empty', 'lookup', 'renew'].includes(mode) || args.length !== 4 || gate !== '--execute-owned-staging') throw new Error('execution-not-authorized');
  for (const key of ['GOOGLE_APPLICATION_CREDENTIALS', 'FIRESTORE_EMULATOR_HOST', 'FIREBASE_AUTH_EMULATOR_HOST']) {
    if (process.env[key] !== undefined) throw new Error('attached-staging-identity-required');
  }
  const expected = `nospace-stg-publisher@${c.projectId}.iam.gserviceaccount.com`;
  const auth = new GoogleAuth(); if ((await auth.getCredentials()).client_email !== expected) throw new Error('publisher-identity-mismatch');
  const request = JSON.parse(readFileSync(requestPath, 'utf8'));
  const client = new Client({ host: '127.0.0.1', port: 5432, database: c.database, user: expected.replace(/\.gserviceaccount\.com$/u, ''),
    connectionTimeoutMillis: 1000, query_timeout: 30000, application_name: 'nospace-owned-staging-publication' });
  await client.connect();
  try {
    if (mode === 'publish-empty') await publishEmptyStaging(client, c, request);
    if (mode === 'lookup') { console.log(await lookupStagingPublication(client, c, request)); return; }
    if (mode === 'renew') await renewStagingSession(client, c, c, request);
    console.log('staging-publication-committed');
  } finally { await client.end(); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch(error => { console.error(error?.outcome === 'unknown' ? 'staging-publication-unknown-preserve-request' : 'staging-publication-rejected'); process.exitCode = 1; });
}
