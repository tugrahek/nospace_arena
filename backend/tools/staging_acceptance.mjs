import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseStagingConfig, parseStagingRecoveryConfig, stagingConfigDigest } from '../dist/src/staging/config.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const RUN_LIMITS = Object.freeze({ app: { cpu: '1', memory: '1Gi' }, 'sql-proxy': { cpu: '1', memory: '256Mi' } });

/** Bind the Gen2 resource and request-billing policy to the reviewed two-container cost model. */
function validateRunResources(service) {
  assert.equal(service.template.executionEnvironment, 'EXECUTION_ENVIRONMENT_GEN2');
  assert.deepEqual(service.template.containers.map(c => c.name), Object.keys(RUN_LIMITS));
  for (const container of service.template.containers) {
    assert.deepEqual(container.resources.limits, RUN_LIMITS[container.name]);
    assert.equal(container.resources.cpuIdle, true);
  }
}

/** Fingerprint immutable financial schema files without opening any database or credentials. */
export function schemaDigest() {
  const names = ['001_financial_core.sql', '002_financial_guards.sql', '003_financial_lifecycle.sql',
    '004_lifecycle_audit.sql', '005_lifecycle_mutations.sql', '006_consumption_guards.sql', '007_migration_rehearsal.sql',
    '008_staging_bootstrap.sql', '009_staging_publication.sql'];
  const manifest = names.map(name => ({ name, sha256: createHash('sha256').update(readFileSync(resolve(root, 'sql', name))).digest('hex') }));
  return createHash('sha256').update(JSON.stringify(manifest)).digest('hex');
}
/** Configuration validation has no network calls or SDK initialization. */
export function loadConfig(path, purpose = 'active') {
  assert.ok(['active', 'recovery'].includes(purpose));
  const parse = purpose === 'recovery' ? parseStagingRecoveryConfig : parseStagingConfig;
  const c = parse(JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/u, '')));
  assert.equal(c.schemaDigest, schemaDigest(), 'schema-fingerprint-mismatch'); return c;
}
/** Validate generated security and on-demand controls; this is never deployed acceptance. */
export function validateBundle(path) {
  const get = name => JSON.parse(readFileSync(resolve(path, name), 'utf8'));
  const service = get('run-service.json'), sql = get('sql-instance.json'), edge = get('armor-policy.json');
  validateRunResources(service);
  assert.equal(service.ingress, 'INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER');
  assert.equal(service.defaultUriDisabled, true); assert.equal(service.invokerIamDisabled, true);
  assert.equal(service.scaling.minInstanceCount, 0); assert.equal(service.scaling.maxInstanceCount, 1);
  assert.equal(service.template.scaling.minInstanceCount, 0); assert.equal(service.template.scaling.maxInstanceCount, 1);
  assert.equal(service.template.vpcAccess.egress, 'PRIVATE_RANGES_ONLY');
  assert.deepEqual(service.template.containers[0].dependsOn, ['sql-proxy']);
  assert.ok(service.template.containers[1].args.includes('--address=127.0.0.1'));
  assert.ok(service.template.containers[1].args.includes('--auto-iam-authn'));
  assert.ok(service.template.containers[1].args.includes('--private-ip'));
  assert.equal(sql.settings.ipConfiguration.ipv4Enabled, false);
  assert.equal(sql.settings.activationPolicy, 'NEVER'); assert.equal(sql.settings.deletionProtectionEnabled, true);
  assert.equal(sql.settings.backupConfiguration.pointInTimeRecoveryEnabled, true);
  assert.equal(sql.settings.backupConfiguration.transactionLogRetentionDays, 7);
  assert.equal(sql.settings.backupConfiguration.backupRetentionSettings.retainedBackups, 14);
  assert.equal(edge.rules.at(-1).action, 'deny(403)');
  assert.ok(edge.rules.filter(r => r.action === 'allow').every(r => !r.match.config.srcIpRanges.includes('*')));
  const backend = get('backend-service.json'); assert.equal(backend.enableCDN, false);
  assert.equal(backend.logConfig.enable, false); assert.ok(backend.securityPolicy.endsWith('/nospace-stg-edge'));
  assert.equal(get('ssl-policy.json').minTlsVersion, 'TLS_1_2');
  const policy = get('runtime-iam-bindings.json');
  assert.ok(policy.bindings.every(b => b.members.every(m => m.startsWith('serviceAccount:nospace-stg-runtime@'))));
  assert.ok(!JSON.stringify(policy).includes('allUsers')); assert.ok(!JSON.stringify(policy).includes('roles/owner'));
  const operations = get('operations.json'); assert.equal(operations.mode, 'LOCAL_DEFINITIONS_ONLY');
  assert.equal(operations.financialActivation, false); assert.equal(operations.fencedReservations, 97);
  return { localDefinitions: 'PASS', cloudAcceptance: 'OPEN', denseAcceptance: 'OPEN', p1: 'OPEN' };
}
function main(args) {
  const [mode, flag, path] = args;
  if (mode === 'schema-digest' && args.length === 1) { console.log(schemaDigest()); return; }
  if (mode === 'validate' && flag === '--config' && args.length === 3) {
    const c = loadConfig(path); console.log(JSON.stringify({ configuration: 'PASS', configDigest: stagingConfigDigest(c), cloudCalls: 0 })); return;
  }
  if (mode === 'bundle' && flag === '--directory' && args.length === 3) { console.log(JSON.stringify(validateBundle(path))); return; }
  throw new Error('invalid-offline-validation-command');
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { main(process.argv.slice(2)); } catch { console.error('staging-offline-validation-failed'); process.exitCode = 1; }
}
