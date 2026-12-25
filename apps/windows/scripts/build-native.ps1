#requires -Version 7.0
param(
    [ValidateSet('Debug', 'Release')]
    [string] $Configuration = 'Release',

    [ValidateSet('x64', 'arm64')]
    [string] $Arch = 'x64',

    [switch] $SkipKotlin,
    [switch] $SkipProse
)

$ErrorActionPreference = 'Stop'
$repo = (Resolve-Path (Join-Path $PSScriptRoot '../../..')).Path
$destination = Join-Path $PSScriptRoot "../Riffet/NativeBins/$($Arch.ToLowerInvariant())"
$sources = @()

if ($Arch -eq 'arm64' -and -not $SkipKotlin) {
    throw 'Kotlin/Native provides mingwX64. Use -Arch x64 for both DLLs, or -Arch arm64 -SkipKotlin for the Rust DLL.'
}

# On x64, the skip switches reuse artifacts that have already been built.
if ($Arch -eq 'x64') {
    $mobile = Join-Path $repo 'apps/mobile'
    $configurationName = (Get-Culture).TextInfo.ToTitleCase($Configuration.ToLowerInvariant())
    if (-not $SkipKotlin) {
        Push-Location $mobile
        try {
            & .\gradlew.bat ":client:link${configurationName}SharedMingwX64" --console=plain
            if ($LASTEXITCODE -ne 0) { throw "Gradle failed with exit code $LASTEXITCODE." }
        } finally {
            Pop-Location
        }
    }
    $kotlinBin = Join-Path $mobile "client/build/bin/mingwX64/$($Configuration.ToLowerInvariant())Shared"
    $sources += Join-Path $kotlinBin 'RiffetKit.dll'
    $sources += Join-Path $kotlinBin 'RiffetKit_api.h'
}

# The Windows debug app also uses the Rust release build.
$previousArch = $env:RIFFET_PROSE_ARCH
Push-Location $repo
try {
    $env:RIFFET_PROSE_ARCH = $Arch.ToLowerInvariant()
    if (-not $SkipProse) {
        & node scripts/build-prose.mjs --windows
        if ($LASTEXITCODE -ne 0) { throw "riffet-prose build failed with exit code $LASTEXITCODE." }
    }
    & node scripts/build-prose.mjs --windows --check | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "Build riffet_prose.dll for $Arch before staging it." }
    $proseDist = if ($env:RIFFET_PROSE_DIST) { $env:RIFFET_PROSE_DIST } else { 'bin/prose' }
    $sources += Join-Path (Resolve-Path -LiteralPath $proseDist).Path 'riffet_prose.dll'
} finally {
    $env:RIFFET_PROSE_ARCH = $previousArch
    Pop-Location
}

foreach ($source in $sources) {
    if (-not (Test-Path -LiteralPath $source -PathType Leaf)) { throw "Missing native build output: $source" }
}
New-Item -ItemType Directory -Path $destination -Force | Out-Null
foreach ($source in $sources) {
    Copy-Item -LiteralPath $source -Destination $destination -Force
}
Write-Host "Staged native files in $destination"
