[CmdletBinding()]
param([Parameter(Mandatory=$true)][string]$ConfigPath,
      [Parameter(Mandatory=$true)][string]$OutputDirectory,
      [Parameter(Mandatory=$true)][string]$RestoreInstance,
      [Parameter(Mandatory=$true)][string]$RestoreTimeUtc)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
& (Join-Path $PSScriptRoot 'validate-staging.ps1') -ConfigPath $ConfigPath
$c = Get-Content -LiteralPath $ConfigPath -Raw | ConvertFrom-Json
$source = ($c.sqlInstance -split ':')[2]
if ($RestoreInstance -notmatch '^nospace-stg-restore-[a-z0-9-]+$' -or $RestoreInstance -eq $source) { throw 'New isolated restore target required.' }
$when = [DateTimeOffset]::Parse($RestoreTimeUtc)
if ($when.Offset -ne [TimeSpan]::Zero -or $when -gt [DateTimeOffset]::UtcNow) { throw 'Explicit past UTC restore point required.' }
$out = [IO.Path]::GetFullPath($OutputDirectory)
if (Test-Path -LiteralPath $out) { throw 'Output must be a new local directory.' }
[void][IO.Directory]::CreateDirectory($out)
$plan = [ordered]@{
  mode='PREPARATION_ONLY_NO_CLOUD_CALLS'; financialServing='DISABLED'; overwrite=$false
  sourceInstance=$source; targetInstance=$RestoreInstance; project=$c.projectId
  request=[ordered]@{method='POST'; url="https://sqladmin.googleapis.com/sql/v1beta4/projects/$($c.projectId)/instances/$source/clone";
    body=@{cloneContext=@{destinationInstanceName=$RestoreInstance; pointInTime=$when.ToString('o')}}}
  prerequisites=@('Separate restore/provision authority','Verified private networking and IAM on restored target','Quarantined serving and no provider/worker credentials')
  acceptance=@('Measure actual RPO/RTO against 15min/4h targets','Recheck all roles/schema/functions/key versions',
    'Preserve all 97 fences and external outcomes newer than restore point','Frozen full auditor on qualified test wallets',
    'SQL absence is never permission to replay a purchase','Owner acceptance before any serving resume')
  cleanup='No automatic instance/disk/key/backup deletion'
}
$json = $plan | ConvertTo-Json -Depth 20
[IO.File]::WriteAllText((Join-Path $out 'restore-plan.json'),$json,(New-Object Text.UTF8Encoding($false)))
Write-Output 'Restore preparation written locally; no cloud action performed.'
