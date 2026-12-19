[CmdletBinding()]
param([Parameter(Mandatory=$true)][string]$ConfigPath,
      [Parameter(Mandatory=$true)][string]$OutputDirectory)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
# Renderer only: no Apply switch, cloud CLI, HTTP invocation, credential discovery or cleanup.
& (Join-Path $PSScriptRoot 'validate-staging.ps1') -ConfigPath $ConfigPath
$c = Get-Content -LiteralPath $ConfigPath -Raw | ConvertFrom-Json
$out = [IO.Path]::GetFullPath($OutputDirectory)
$privateRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../../.godot')) + [IO.Path]::DirectorySeparatorChar
if (-not $out.StartsWith($privateRoot,[StringComparison]::OrdinalIgnoreCase) -or (Test-Path -LiteralPath $out)) {
  throw 'Use a new directory under the ignored workspace cache.'
}
[void][IO.Directory]::CreateDirectory($out)
$utf8 = New-Object Text.UTF8Encoding($false)
function Write-Definition([string]$Name,$Value) {
  [IO.File]::WriteAllText((Join-Path $out $Name),($Value | ConvertTo-Json -Depth 70),$utf8)
}
$p=$c.projectId; $region=$c.region; $instance=($c.sqlInstance -split ':')[2]
$network="projects/$p/global/networks/nospace-stg"; $runtime="serviceAccount:$($c.runtimeServiceAccount)"
$compute="https://compute.googleapis.com/compute/v1/projects/$p"
$sql="https://sqladmin.googleapis.com/sql/v1beta4/projects/$p"
$operations = New-Object 'System.Collections.Generic.List[object]'
function Add-Operation([string]$Id,[string]$Url,[string]$File,[string]$Method='POST') {
  $operations.Add(@{id=$Id; method=$Method; url=$Url; bodyFile=$File; requiresSeparateCloudAuthority=$true; waitForCompletion=$true})
}
Write-Definition 'network.json' @{name='nospace-stg'; autoCreateSubnetworks=$false; routingConfig=@{routingMode='REGIONAL'}}
Add-Operation 'network' "$compute/global/networks" 'network.json'
Write-Definition 'subnet.json' @{name='nospace-stg-run'; network=$network; ipCidrRange='10.42.0.0/26'; privateIpGoogleAccess=$true}
Add-Operation 'subnet' "$compute/regions/$region/subnetworks" 'subnet.json'
Write-Definition 'peering-range.json' @{name='nospace-stg-sql-range'; purpose='VPC_PEERING'; addressType='INTERNAL'; prefixLength=16; network=$network}
Add-Operation 'private-services-range' "$compute/global/addresses" 'peering-range.json'
Write-Definition 'private-services.json' @{network=$network; reservedPeeringRanges=@('nospace-stg-sql-range')}
Add-Operation 'private-services-connection' 'https://servicenetworking.googleapis.com/v1/services/servicenetworking.googleapis.com/connections' 'private-services.json'
Write-Definition 'sql-instance.json' @{name=$instance; region=$region; databaseVersion='POSTGRES_18'; settings=@{
  edition='ENTERPRISE'; tier='db-custom-2-8192'; availabilityType='ZONAL'; activationPolicy='NEVER'; dataDiskType='PD_SSD'; dataDiskSizeGb='100'
  storageAutoResize=$false; deletionProtectionEnabled=$true; retainBackupsOnDelete=$true
  ipConfiguration=@{ipv4Enabled=$false; privateNetwork=$network; sslMode='ENCRYPTED_ONLY'}
  maintenanceWindow=@{day=7; hour=3; updateTrack='stable'}
  backupConfiguration=@{enabled=$true; startTime='02:00'; pointInTimeRecoveryEnabled=$true; transactionLogRetentionDays=7
    backupRetentionSettings=@{retentionUnit='COUNT'; retainedBackups=14}}
  databaseFlags=@(@{name='cloudsql.iam_authentication';value='on'},@{name='log_statement';value='none'},
    @{name='log_min_error_statement';value='panic'},@{name='log_parameter_max_length_on_error';value='0'})
}}
Add-Operation 'sql' "$sql/instances" 'sql-instance.json'
Write-Definition 'sql-database.json' @{name=$c.database; charset='UTF8'; collation='C'}
Add-Operation 'database-after-authorized-wake' "$sql/instances/$instance/databases" 'sql-database.json'
Write-Definition 'runtime-identity.json' @{accountId='nospace-stg-runtime'; serviceAccount=@{displayName='Isolated staging runtime'}}
Add-Operation 'runtime-identity' "https://iam.googleapis.com/v1/projects/$p/serviceAccounts" 'runtime-identity.json'
Write-Definition 'sql-iam-user.json' @{name=($c.runtimeServiceAccount -replace '\.gserviceaccount\.com$',''); type='CLOUD_IAM_SERVICE_ACCOUNT'}
Add-Operation 'iam-db-user' "$sql/instances/$instance/users" 'sql-iam-user.json'
Write-Definition 'runtime-auth-role.json' @{roleId='nospaceStagingAuth'; role=@{title='Staging revoked-token lookup'; stage='GA'; includedPermissions=@('firebaseauth.users.get')}}
Add-Operation 'auth-role' "https://iam.googleapis.com/v1/projects/$p/roles" 'runtime-auth-role.json'
$bindings=@(@{role='roles/cloudsql.client';members=@($runtime)},@{role='roles/cloudsql.instanceUser';members=@($runtime)},
 @{role="projects/$p/roles/nospaceStagingAuth";members=@($runtime)},@{role='roles/datastore.user';members=@($runtime)})
Write-Definition 'runtime-iam-bindings.json' @{version=3; bindings=$bindings; mergeOnly=$true; requireFreshEtag=$true}
# Never issue setIamPolicy from this proposal: owner must merge against effective/inherited policy.
Write-Definition 'keyring.json' @{}
Add-Operation 'keyring' "https://cloudkms.googleapis.com/v1/projects/$p/locations/$region/keyRings?keyRingId=nospace-stg" 'keyring.json'
Write-Definition 'key.json' @{purpose='ENCRYPT_DECRYPT'; versionTemplate=@{algorithm='GOOGLE_SYMMETRIC_ENCRYPTION'; protectionLevel='SOFTWARE'};
  rotationPeriod='7776000s'; nextRotationTime=([DateTimeOffset]::UtcNow.AddDays(90).ToString('o'))}
$key="projects/$p/locations/$region/keyRings/nospace-stg/cryptoKeys/envelopes"
Add-Operation 'key' "https://cloudkms.googleapis.com/v1/projects/$p/locations/$region/keyRings/nospace-stg/cryptoKeys?cryptoKeyId=envelopes" 'key.json'
Write-Definition 'key-iam-bindings.json' @{bindings=@(@{role='roles/cloudkms.cryptoKeyEncrypterDecrypter';members=@($runtime)});mergeOnly=$true;requireFreshEtag=$true}
Write-Definition 'artifact-registry.json' @{format='DOCKER'; description='Private staging artifacts'}
Add-Operation 'artifact-registry' "https://artifactregistry.googleapis.com/v1/projects/$p/locations/$region/repositories?repositoryId=staging" 'artifact-registry.json'
Write-Definition 'evidence-bucket.json' @{name="$p-evidence";location=$region;versioning=@{enabled=$true};
  iamConfiguration=@{uniformBucketLevelAccess=@{enabled=$true};publicAccessPrevention='enforced'}}
Add-Operation 'evidence-bucket' "https://storage.googleapis.com/storage/v1/b?project=$p" 'evidence-bucket.json'
$rules=@(); $priority=100
foreach($range in $c.testerCidrs) {
  $rules+=@{priority=$priority;action='allow';match=@{versionedExpr='SRC_IPS_V1';config=@{srcIpRanges=@($range)}}};$priority++
}
$rules+=@{priority=2147483647;action='deny(403)';match=@{versionedExpr='SRC_IPS_V1';config=@{srcIpRanges=@('*')}}}
Write-Definition 'armor-policy.json' @{name='nospace-stg-edge';type='CLOUD_ARMOR';rules=$rules}
Add-Operation 'edge-allowlist' "$compute/global/securityPolicies" 'armor-policy.json'
Write-Definition 'neg.json' @{name='nospace-stg-api';networkEndpointType='SERVERLESS';cloudRun=@{service=$c.service}}
Add-Operation 'serverless-neg' "$compute/regions/$region/networkEndpointGroups" 'neg.json'
Write-Definition 'backend-service.json' @{name='nospace-stg-api';protocol='HTTP';loadBalancingScheme='EXTERNAL_MANAGED';timeoutSec=30;enableCDN=$false;
  securityPolicy="projects/$p/global/securityPolicies/nospace-stg-edge"; logConfig=@{enable=$false};
  backends=@(@{group="projects/$p/regions/$region/networkEndpointGroups/nospace-stg-api"})}
Add-Operation 'backend' "$compute/global/backendServices" 'backend-service.json'
Write-Definition 'url-map.json' @{name='nospace-stg-edge';defaultService="projects/$p/global/backendServices/nospace-stg-api"}
Add-Operation 'url-map' "$compute/global/urlMaps" 'url-map.json'
Write-Definition 'ssl-policy.json' @{name='nospace-stg-tls';profile='MODERN';minTlsVersion='TLS_1_2'}
Add-Operation 'tls-policy' "$compute/global/sslPolicies" 'ssl-policy.json'
Write-Definition 'certificate.json' @{name='nospace-stg-cert';type='MANAGED';managed=@{domains=@($c.hostname)}}
Add-Operation 'certificate' "$compute/global/sslCertificates" 'certificate.json'
Write-Definition 'https-proxy.json' @{name='nospace-stg-https';urlMap="projects/$p/global/urlMaps/nospace-stg-edge";
  sslPolicy="projects/$p/global/sslPolicies/nospace-stg-tls";sslCertificates=@("projects/$p/global/sslCertificates/nospace-stg-cert")}
Add-Operation 'https-proxy' "$compute/global/targetHttpsProxies" 'https-proxy.json'
Write-Definition 'edge-address.json' @{name='nospace-stg-edge';addressType='EXTERNAL';ipVersion='IPV4';networkTier='PREMIUM'}
Add-Operation 'edge-address' "$compute/global/addresses" 'edge-address.json'
Write-Definition 'https-forwarding.json' @{name='nospace-stg-https';IPAddress="projects/$p/global/addresses/nospace-stg-edge";
  IPProtocol='TCP';portRange='443';target="projects/$p/global/targetHttpsProxies/nospace-stg-https";loadBalancingScheme='EXTERNAL_MANAGED';networkTier='PREMIUM'}
Add-Operation 'forwarding-rule' "$compute/global/forwardingRules" 'https-forwarding.json'
$service = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'staging-service.yaml') -Raw | ConvertFrom-Json
$service.name="projects/$p/locations/$region/services/$($c.service)"; $service.template.serviceAccount=$c.runtimeServiceAccount
$service.template.containers[0].image=$c.image; $service.template.containers[1].image=$c.proxyImage
$service.template.containers[0].env[0].value=($c | ConvertTo-Json -Depth 20 -Compress)
$service.template.containers[1].args[-1]=$c.sqlInstance
Write-Definition 'run-service.json' $service
Add-Operation 'controlled-api-after-preflight' "https://run.googleapis.com/v2/projects/$p/locations/$region/services?serviceId=$($c.service)" 'run-service.json'
$monitor=Get-Content -LiteralPath (Join-Path $PSScriptRoot 'monitoring-policy.json') -Raw | ConvertFrom-Json
for($i=0;$i -lt $monitor.alerts.Count;$i++) {
  $file="alert-$i.json";Write-Definition $file $monitor.alerts[$i]
  Add-Operation "monitor-$i-owner-channel-required" "https://monitoring.googleapis.com/v3/projects/$p/alertPolicies" $file
}
Write-Definition 'platform-request-exclusion.json' @{name='nospace-stg-no-user-url';description='No raw user URL/query in retained request logs';
  filter="resource.type=`"cloud_run_revision`" AND resource.labels.service_name=`"$($c.service)`" AND logName=`"projects/$p/logs/run.googleapis.com%2Frequests`""}
Add-Operation 'request-log-policy-owner-review' "https://logging.googleapis.com/v2/projects/$p/exclusions" 'platform-request-exclusion.json'
$digestOutput = & node (Join-Path $PSScriptRoot '../tools/staging_acceptance.mjs') validate --config $ConfigPath
if($LASTEXITCODE -ne 0){throw 'Configuration changed during render.'}
$digest=($digestOutput | ConvertFrom-Json).configDigest
$login=$c.runtimeServiceAccount -replace '\.gserviceaccount\.com$',''
$marker=@"
-- Operator-only NEW staging DB; apply SQL001-009 first. Never run on retained evidence DBs.
BEGIN;
DO `$`$BEGIN IF current_database() <> '$($c.database)' THEN RAISE EXCEPTION 'staging-target-mismatch'; END IF; END`$`$;
ALTER ROLE "$login" NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
REVOKE cloudsqlsuperuser, p1_owner, p1_enroller, p1_runtime, p2_staging_publisher FROM "$login";
GRANT p2_staging_reader TO "$login";
GRANT CONNECT ON DATABASE "$($c.database)" TO "$login";
SET LOCAL ROLE p1_owner;
INSERT INTO ops.staging_deployment(singleton,project_id,firebase_project_id,sql_instance,database_name,runtime_identity,deployment_identity,image,schema_digest,config_digest,synthetic_only)
VALUES(true,'$p','$p','$($c.sqlInstance)','$($c.database)','$($c.runtimeServiceAccount)','$($c.deploymentIdentity)','$($c.image)','$($c.schemaDigest)','$digest',true);
COMMIT;
"@
[IO.File]::WriteAllText((Join-Path $out 'operator-marker.sql'),$marker,$utf8)
Write-Definition 'publisher-identity.json' @{accountId='nospace-stg-publisher';serviceAccount=@{displayName='Separately authorized staging publisher'}}
Write-Definition 'publisher-iam-bindings.json' @{bindings=@(
  @{role='roles/cloudsql.client';members=@("serviceAccount:nospace-stg-publisher@$p.iam.gserviceaccount.com")},
  @{role='roles/cloudsql.instanceUser';members=@("serviceAccount:nospace-stg-publisher@$p.iam.gserviceaccount.com")});mergeOnly=$true;requireFreshEtag=$true}
Write-Definition 'publication-review.json' @{mode='OWNER_APPROVAL_REQUIRED';initializer='ops.initialize_empty';readerRole='p2_staging_reader';publisherRole='p2_staging_publisher';
  approvalInput='Verified source/creation/IAM/SQL inventory and exact catalog/UID set; schema operator only';
  writerExclusion='Inspect all active sessions and effective writers; no auto-kill/revoke';
  noPublishedMarkerInsert=$true;noAutomaticFallback=$true;noAutomaticRenewal=$true;existingGuardUnchanged=$true}
Write-Definition 'wake-sql.json' @{settings=@{activationPolicy='ALWAYS'}}
Write-Definition 'sleep-sql.json' @{settings=@{activationPolicy='NEVER'}}
Write-Definition 'closed-edge.json' @{name='nospace-stg-edge';type='CLOUD_ARMOR';rules=@($rules[-1])}
Write-Definition 'operations.json' @{mode='LOCAL_DEFINITIONS_ONLY';financialActivation=$false;fencedReservations=97;operations=$operations;
  requiredApis=@('run.googleapis.com','compute.googleapis.com','sqladmin.googleapis.com','servicenetworking.googleapis.com','iam.googleapis.com',
    'cloudkms.googleapis.com','artifactregistry.googleapis.com','firestore.googleapis.com','identitytoolkit.googleapis.com','logging.googleapis.com','monitoring.googleapis.com');
  mandatoryOwnerGates=@('Existing isolated project, billing and approved region; no billing changes here','API activation and org-policy review under separate authority',
    'Merge IAM deltas with fresh etag; no replacement policies','Firebase Google provider/test users and default-deny Firestore client rules',
    'Review digests; operator bootstrap/roles/schema/lineage marker before service readiness','DNS A record to edge-address and managed certificate ACTIVE',
    'Approve sensitive platform-log exclusions and completed-log evidence limits','Check backups and external outcome inventory before every session');
  session=@{expiresAt=$c.sessionExpiresAt;minInstances=0;maxInstances=1;sqlInitiallyStopped=$true;
    closeOrder=@('Default-deny edge','Drain app and retain outcomes','Verify backup/key recovery','Set SQL activationPolicy NEVER');
    noAutoDeletion=$true;residualCharges=@('SQL disk/backups','Evidence storage','Reserved edge IP/LB/Armor','Registry/DNS')};
  cloudCalls=0;automaticFinancialRetry=$false}
& node (Join-Path $PSScriptRoot '../tools/staging_acceptance.mjs') bundle --directory $out
if($LASTEXITCODE -ne 0){throw 'Rendered security validation failed.'}
Write-Output 'Local definitions rendered; no cloud resources created or modified.'
