#requires -Version 5.1
[CmdletBinding()]
param(
  [Parameter(Mandatory=$true)][ValidatePattern('^\d+\.\d+\.\d+$')][string]$Version,
  [string]$KeyStorePath = $env:NIVRA_ANDROID_KEYSTORE,
  [string]$KeyAlias = $env:NIVRA_ANDROID_KEY_ALIAS,
  [string]$SigningLineage = $env:NIVRA_ANDROID_LINEAGE,
  [string]$PreviousKeyStore = $env:NIVRA_ANDROID_PREVIOUS_KEYSTORE,
  [string]$PreviousAlias = $env:NIVRA_ANDROID_PREVIOUS_ALIAS,
  [string]$OutputDirectory
)
$ErrorActionPreference = 'Stop'
$workspace = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
if ([string]::IsNullOrWhiteSpace($KeyStorePath) -or [string]::IsNullOrWhiteSpace($KeyAlias)) { throw 'Configure NIVRA_ANDROID_KEYSTORE and NIVRA_ANDROID_KEY_ALIAS for release signing.' }
if (-not (Test-Path -LiteralPath $KeyStorePath -PathType Leaf)) { throw 'Existing signing keystore is required. Never generate a replacement for installed apps.' }
if (-not $env:NIVRA_ANDROID_STORE_PASSWORD -or -not $env:NIVRA_ANDROID_KEY_PASSWORD) { throw 'Set NIVRA_ANDROID_STORE_PASSWORD and NIVRA_ANDROID_KEY_PASSWORD for the existing signing key.' }
$source = Get-Content -LiteralPath (Join-Path $workspace 'android\app\build.gradle') -Raw
if ($source -notmatch ('versionName\s+"' + [regex]::Escape($Version) + '"')) { throw 'Android version differs from requested release.' }
$sdk = if ($env:ANDROID_HOME) { $env:ANDROID_HOME } elseif ($env:ANDROID_SDK_ROOT) { $env:ANDROID_SDK_ROOT } else { Join-Path $env:LOCALAPPDATA 'Android\Sdk' }
$buildTools = Get-ChildItem -LiteralPath (Join-Path $sdk 'build-tools') -Directory | Where-Object { Test-Path -LiteralPath (Join-Path $_.FullName 'lib\apksigner.jar') } | Sort-Object { [version]$_.Name } -Descending | Select-Object -First 1
if (-not $buildTools) { throw 'Android build-tools with apksigner are required.' }
$java = Join-Path $env:JAVA_HOME 'bin\java.exe'
if (-not (Test-Path -LiteralPath $java)) { throw 'Set JAVA_HOME to the build JDK (21 or newer).' }
Push-Location -LiteralPath (Join-Path $workspace 'android')
try { & .\gradlew.bat assembleRelease; if ($LASTEXITCODE -ne 0) { throw 'Android release build failed.' } }
finally { Pop-Location }
$unsigned = Join-Path $workspace 'android\app\build\outputs\apk\release\app-release-unsigned.apk'
if (-not (Test-Path -LiteralPath $unsigned)) { throw 'Unsigned release APK is missing.' }
if ([string]::IsNullOrWhiteSpace($OutputDirectory)) { $OutputDirectory = Join-Path $workspace 'artifacts' }
New-Item -ItemType Directory -Path $OutputDirectory -Force | Out-Null
$output = Join-Path (Resolve-Path -LiteralPath $OutputDirectory).Path "Nivra-$Version-release.apk"
# verify-release checks debuggability and signing before creating the legacy download alias.
$signerJar = Join-Path $buildTools.FullName 'lib\apksigner.jar'
$signing = @('sign')
if ($SigningLineage) {
  if (!$PreviousAlias -or !$PreviousKeyStore -or !$env:NIVRA_ANDROID_PREVIOUS_STORE_PASSWORD -or !$env:NIVRA_ANDROID_PREVIOUS_KEY_PASSWORD) { throw 'Signing rotation needs both signing identities.' }
  $signing += @('--lineage', $SigningLineage, '--rotation-min-sdk-version', '33',
    '--ks', $PreviousKeyStore, '--ks-key-alias', $PreviousAlias, '--ks-pass', 'env:NIVRA_ANDROID_PREVIOUS_STORE_PASSWORD',
    '--key-pass', 'env:NIVRA_ANDROID_PREVIOUS_KEY_PASSWORD', '--next-signer')
}
$signing += @('--ks', $KeyStorePath, '--ks-key-alias', $KeyAlias, '--ks-pass', 'env:NIVRA_ANDROID_STORE_PASSWORD',
  '--key-pass', 'env:NIVRA_ANDROID_KEY_PASSWORD', '--out', $output, $unsigned)
& $java -jar $signerJar @signing
if ($LASTEXITCODE -ne 0) { throw 'APK signing failed.' }
$signer = @(& $java -jar (Join-Path $buildTools.FullName 'lib\apksigner.jar') verify --verbose --print-certs $output 2>&1)
if ($LASTEXITCODE -ne 0) { throw 'Signed APK verification failed.' }
$links = Get-Content -LiteralPath (Join-Path $workspace 'nivra-app\src\.well-known\assetlinks.json') -Raw | ConvertFrom-Json
$pins = @($links | Where-Object { $_.target.package_name -eq 'com.nivra.app' } | ForEach-Object { $_.target.sha256_cert_fingerprints } | ForEach-Object { $_.Replace(':','').ToLowerInvariant() })
$match = [regex]::Match(($signer -join "`n"), '(?im)^Signer (?:#1|\(minSdkVersion=\d+, maxSdkVersion=\d+\)) certificate SHA-256 digest:\s*([a-f0-9]{64})\s*$')
if (-not $match.Success -or $pins -notcontains $match.Groups[1].Value.ToLowerInvariant()) { throw 'APK signer differs from the pinned update certificate. Do not publish this APK.' }
if ($SigningLineage) {
  # Pin the exact pre-rotation and post-rotation certificates, not just membership of the set.
  $expected = @($links | Where-Object { $_.target.package_name -eq 'com.nivra.app' } | ForEach-Object { $_.target.sha256_cert_fingerprints } | ForEach-Object { $_.Replace(':','').ToLowerInvariant() })
  if ($expected.Count -ne 2) { throw 'Expected original and rotated certificates.' }
  foreach ($sdkLevel in 32,33) {
    $report = & $java -jar $signerJar verify --min-sdk-version $sdkLevel --max-sdk-version $sdkLevel --print-certs $output
    $signerLabel = if ($sdkLevel -eq 32) { '(?:#1|\(minSdkVersion=24, maxSdkVersion=32\))' } else { '(?:#1|\(minSdkVersion=33, maxSdkVersion=2147483647\))' }
    if ($LASTEXITCODE -or !(($report -join "`n") -match ('(?im)^Signer ' + $signerLabel + ' certificate SHA-256 digest:\s*' + $expected[$sdkLevel - 32] + '\s*$'))) {
      throw "Unexpected APK signing identity for API $sdkLevel."
    }
    Write-Output "Verified rotation on Android API $sdkLevel."
  }
}
$badging = @(& (Join-Path $buildTools.FullName 'aapt.exe') dump badging $output 2>&1)
if ($LASTEXITCODE -ne 0 -or ($badging -join "`n") -match '(?m)^application-debuggable\s*$') { throw 'The production APK must not be debuggable.' }
Write-Output "Verified signed, non-debuggable Android release: $output"
