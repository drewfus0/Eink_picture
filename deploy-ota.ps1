param(
    [Parameter(Mandatory = $true)]
    [string]$Version
)

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$VersionHeader = Join-Path $RepoRoot "firmware\include\version.h"
$FirmwareDir = Join-Path $RepoRoot "firmware"
$BuiltBin = Join-Path $FirmwareDir ".pio\build\ee02_13_3\firmware.bin"
$OtaDir = Join-Path $RepoRoot "web\ota"

# Locate PlatformIO CLI
$PioCmd = Get-Command pio -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source
if (-not $PioCmd) {
    $PioCmd = Join-Path $env:USERPROFILE ".platformio\penv\Scripts\pio.exe"
}
if (-not (Test-Path $PioCmd)) {
    throw "PlatformIO CLI (pio.exe) not found."
}

Write-Host "==> 1. Setting FIRMWARE_VERSION to '$Version' in firmware/include/version.h..." -ForegroundColor Cyan
@"
#pragma once

// Automatically updated by .\deploy-ota.ps1 -Version "x.y.z"
#ifndef FIRMWARE_VERSION
#define FIRMWARE_VERSION "$Version"
#endif
"@ | Set-Content -Path $VersionHeader -Encoding UTF8

Write-Host "==> 2. Compiling ESP32-S3 firmware with PlatformIO..." -ForegroundColor Cyan
& $PioCmd run -d $FirmwareDir
if ($LASTEXITCODE -ne 0) {
    throw "PlatformIO build failed with exit code $LASTEXITCODE"
}

if (-not (Test-Path $BuiltBin)) {
    throw "Expected binary not found at $BuiltBin"
}

New-Item -ItemType Directory -Force -Path $OtaDir | Out-Null
$DestBin = Join-Path $OtaDir "firmware.bin"
Copy-Item -Path $BuiltBin -Destination $DestBin -Force

$FileInfo = Get-Item $DestBin
$Md5Hash = (Get-FileHash -Path $DestBin -Algorithm MD5).Hash.ToLowerInvariant()
$BuiltAt = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()

$Manifest = [ordered]@{
    version = $Version
    md5     = $Md5Hash
    size    = $FileInfo.Length
    url     = "/ota/firmware.bin"
    builtAt = $BuiltAt
}
$ManifestPath = Join-Path $OtaDir "manifest.json"
$Manifest | ConvertTo-Json | Set-Content -Path $ManifestPath -Encoding UTF8

Write-Host "==> 3. Staged OTA Package: v$Version ($($FileInfo.Length) bytes, md5=$Md5Hash)" -ForegroundColor Green
Write-Host "==> 4. Deploying web/ (including /ota/firmware.bin & /ota/manifest.json) to Firebase Hosting..." -ForegroundColor Cyan

Push-Location $RepoRoot
try {
    firebase deploy --only hosting
    if ($LASTEXITCODE -ne 0) {
        throw "Firebase Hosting deploy failed."
    }
} finally {
    Pop-Location
}

Write-Host "`nSUCCESS! OTA v$Version is live on Firebase Hosting." -ForegroundColor Green
Write-Host "Open your Web Studio (4. EE02 Device Settings -> OTA Firmware) and click 'Update Device to v$Version'!" -ForegroundColor Yellow
