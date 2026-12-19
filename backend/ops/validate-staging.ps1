[CmdletBinding()]
param([Parameter(Mandatory=$true)][string]$ConfigPath)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
# Validation stays local. The compiled validator never initializes credentials or networking.
$validator = Join-Path $PSScriptRoot '../tools/staging_acceptance.mjs'
& node $validator validate --config $ConfigPath
if ($LASTEXITCODE -ne 0) { throw 'Staging configuration validation failed.' }
