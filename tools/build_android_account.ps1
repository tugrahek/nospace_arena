# Builds the first-party account AARs without changing the installed Godot toolchain.
[CmdletBinding()]
param([string]$AndroidSdk = "$env:LOCALAPPDATA/Android/Sdk")
$ErrorActionPreference = 'Stop'
$repoPath = Split-Path $PSScriptRoot -Parent
$wrapper = Join-Path $repoPath 'android/build/gradlew.bat'
if (!(Test-Path -LiteralPath $wrapper)) { throw 'Install the matching Godot 4.6.3 Android build template first.' }
$wrapperConfig = Get-Content -LiteralPath (Join-Path $repoPath 'android/build/gradle/wrapper/gradle-wrapper.properties') -Raw
if ($wrapperConfig -notmatch 'gradle-8\.11\.1-bin\.zip') { throw 'Expected Gradle 8.11.1; do not silently upgrade.' }
if (!(Test-Path -LiteralPath (Join-Path $AndroidSdk 'platforms/android-36/android.jar'))) { throw 'Android SDK platform 36 is required.' }
$previousSdk = $env:ANDROID_HOME
try {
    $env:ANDROID_HOME = $AndroidSdk
    & $wrapper -p (Join-Path $repoPath 'native/account') :plugin:testDebugUnitTest :plugin:stageAars --console=plain
    if ($LASTEXITCODE -ne 0) { throw 'Account plugin build/tests failed.' }
} finally { $env:ANDROID_HOME = $previousSdk }
Write-Output 'Built ignored debug/release AARs in addons/NoSpaceAccount/bin. This does not enable sign-in or purchases.'
