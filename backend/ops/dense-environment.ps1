[CmdletBinding()]
param([Parameter(Mandatory=$true)][string]$ConfigPath,
      [Parameter(Mandatory=$true)][string]$OutputDirectory)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
& (Join-Path $PSScriptRoot 'validate-staging.ps1') -ConfigPath $ConfigPath
$out = [IO.Path]::GetFullPath($OutputDirectory)
if (Test-Path -LiteralPath $out) { throw 'Output must be a new local directory.' }
[void][IO.Directory]::CreateDirectory($out)
$policy = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'monitoring-policy.json') -Raw | ConvertFrom-Json
$plan = [ordered]@{mode='PREPARATION_ONLY_NO_RUN_OR_PROVISION'; onDemand=$true; os='Windows x64'
  candidate=@{vCPU=4; ramGiB=16; dataDiskGiB=300; publicSql=$false; spot=$false}
  runtime=@{node='24.15.0'; postgres='18.1'}; acceptance=$policy.financialAcceptance
  provenance=@{accounts=809; tables=10532; indexes=19439; equality='UNPROVEN until qualified'}
  reservesGiB=@{startup=80; working=62; system=3; additionalEstimateRequired=$true}
  gates=@('Explicit separate environment and transfer authority','Same compatible PG build/OS/locale and start-state proof',
    'No Windows datadir in Linux or Cloud SQL','Preserve original artifacts and all 97 holds',
    'Parent+child retained kernel lifetime capture and orderly drain','No local heavy benchmark',
    'Separate bounded execution authority; no run-until-PASS or fixture rebuild','P1 and dense acceptance remain OPEN')
}
[IO.File]::WriteAllText((Join-Path $out 'dense-preparation.json'),($plan | ConvertTo-Json -Depth 20),(New-Object Text.UTF8Encoding($false)))
Write-Output 'Dense preparation written locally; no benchmark or cloud action performed.'
