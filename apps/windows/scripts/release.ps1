#requires -Version 7.3
# Packages the x64 app with Velopack. Optional signing needs signtool.exe on PATH,
# the matching Azure.CodeSigning.Dlib.dll, and an authenticated Azure signing identity.
param(
    [string] $Version,
    [string] $TrustedSigningMetadataPath,
    [string] $TrustedSigningDlibPath = $env:RIFFET_TRUSTED_SIGNING_DLIB
)

$ErrorActionPreference = 'Stop'
$repo = (Resolve-Path (Join-Path $PSScriptRoot '../../..')).Path
$project = Join-Path $repo 'apps/windows/Riffet/Riffet.csproj'
$outputDir = Join-Path $repo 'build/windows/dist'
if (-not (Test-Path -LiteralPath $project -PathType Leaf)) { throw "Missing Windows app project: $project" }

if (-not $Version) {
    $Version = (Get-Content -LiteralPath (Join-Path $repo 'package.json') -Raw | ConvertFrom-Json).version
}
$vpk = (Get-Command vpk -CommandType Application).Source
$signArgs = @()
if ($TrustedSigningMetadataPath) {
    Get-Command signtool.exe -CommandType Application | Out-Null
    if (-not $TrustedSigningDlibPath) {
        throw 'Set -TrustedSigningDlibPath or RIFFET_TRUSTED_SIGNING_DLIB to Azure.CodeSigning.Dlib.dll.'
    }
    $metadata = (Resolve-Path -LiteralPath $TrustedSigningMetadataPath).Path
    $dlib = (Resolve-Path -LiteralPath $TrustedSigningDlibPath).Path
    $signTemplate = "signtool.exe sign /fd SHA256 /tr http://timestamp.acs.microsoft.com /td SHA256 /dlib `"$dlib`" /dmdf `"$metadata`" {{file}}"
    $signArgs = @('--signTemplate', $signTemplate)
}

& (Join-Path $PSScriptRoot 'build-native.ps1') -Configuration Release -Arch x64

$publishDir = [System.IO.Directory]::CreateTempSubdirectory('riffet-win-x64-').FullName
try {
    & dotnet publish $project -c Release -r win-x64 --self-contained true -o $publishDir `
        -p:Platform=x64 -p:WindowsPackageType=None -p:WindowsAppSDKSelfContained=true "-p:Version=$Version"
    if ($LASTEXITCODE -ne 0) { throw "dotnet publish failed with exit code $LASTEXITCODE." }

    foreach ($file in 'Riffet.exe', 'RiffetKit.dll', 'riffet_prose.dll') {
        if (-not (Test-Path -LiteralPath (Join-Path $publishDir $file) -PathType Leaf)) {
            throw "Missing publish output: $file"
        }
    }

    # Velopack signs the app and its generated updater and installer while it packs them.
    & $vpk pack --packId Riffet --packVersion $Version --mainExe Riffet.exe --packDir $publishDir `
        --runtime win-x64 --channel win --outputDir $outputDir @signArgs
    if ($LASTEXITCODE -ne 0) { throw "vpk pack failed with exit code $LASTEXITCODE." }
} finally {
    Remove-Item -LiteralPath $publishDir -Recurse -Force
}

$installer = Join-Path $outputDir 'Riffet-win-Setup.exe'
$sha256 = (Get-FileHash -LiteralPath $installer -Algorithm SHA256).Hash
Write-Host "Installer: $installer"
Write-Host "Winget @VERSION@: $Version"
Write-Host "Winget @SHA256@: $sha256"
