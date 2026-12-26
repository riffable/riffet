#requires -Version 7.3
# Packages the self-contained Windows x64 app. -ZipOnly skips Velopack and signing.
param(
    [string] $Version,
    [switch] $ZipOnly,
    [switch] $SkipKotlin,
    [switch] $SkipProse,
    [string] $MSBuildPath,
    [string] $DirectoryBuildTargetsPath,
    [string] $WebView2RuntimePath,
    [string] $TrustedSigningMetadataPath,
    [string] $TrustedSigningDlibPath = $env:RIFFET_TRUSTED_SIGNING_DLIB
)

$ErrorActionPreference = 'Stop'
$repo = (Resolve-Path (Join-Path $PSScriptRoot '../../..')).Path
$project = Join-Path $repo 'apps/windows/Riffet/Riffet.csproj'
$outputDir = Join-Path $repo 'build/windows/dist'
$channel = 'win'
$runtime = 'win-x64'

if (-not $Version) {
    $Version = (Get-Content -LiteralPath (Join-Path $repo 'package.json') -Raw | ConvertFrom-Json).version
}
if ($Version -notmatch '^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$') {
    throw "Invalid release version: $Version"
}
if ($ZipOnly -and $TrustedSigningMetadataPath) { throw '-ZipOnly does not sign files.' }
if ($WebView2RuntimePath -and -not $ZipOnly) { throw 'Use -ZipOnly to include an extracted WebView2 Fixed Version Runtime.' }

function Test-X64File([string] $Path) {
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return $false }
    $reader = [System.IO.BinaryReader]::new([System.IO.File]::OpenRead($Path))
    try {
        if ($reader.BaseStream.Length -lt 64 -or $reader.ReadUInt16() -ne 0x5A4D) { return $false }
        $reader.BaseStream.Position = 0x3C
        $offset = $reader.ReadUInt32()
        if ($offset -gt $reader.BaseStream.Length - 6) { return $false }
        $reader.BaseStream.Position = $offset
        return $reader.ReadUInt32() -eq 0x4550 -and $reader.ReadUInt16() -eq 0x8664
    } finally {
        $reader.Dispose()
    }
}

if ($WebView2RuntimePath) {
    $WebView2RuntimePath = (Resolve-Path -LiteralPath $WebView2RuntimePath).Path
    if (-not (Test-X64File (Join-Path $WebView2RuntimePath 'msedgewebview2.exe'))) {
        throw 'Specify the extracted x64 WebView2 Fixed Version directory that contains msedgewebview2.exe.'
    }
}

if (-not $ZipOnly) {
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
}

& (Join-Path $PSScriptRoot 'build-native.ps1') -Configuration Release -Arch x64 -SkipKotlin:$SkipKotlin -SkipProse:$SkipProse

$publishDir = [System.IO.Directory]::CreateTempSubdirectory('riffet-win-x64-').FullName
Push-Location $repo
try {
    $properties = @(
        '-p:Configuration=Release', '-p:Platform=x64', "-p:RuntimeIdentifier=$runtime",
        '-p:SelfContained=true', '-p:WindowsPackageType=None', '-p:WindowsAppSDKSelfContained=true',
        "-p:Version=$Version", "-p:PublishDir=$publishDir"
    )
    if ($DirectoryBuildTargetsPath) {
        $properties += '-p:DirectoryBuildTargetsPath=' + (Resolve-Path -LiteralPath $DirectoryBuildTargetsPath).Path
    }
    if ($MSBuildPath) {
        & $MSBuildPath $project /restore /t:Publish /m @properties
    } else {
        & dotnet publish $project @properties
    }
    if ($LASTEXITCODE -ne 0) { throw "Windows publish failed with exit code $LASTEXITCODE." }

    foreach ($file in 'Riffet.exe', 'RiffetKit.dll', 'riffet_prose.dll', 'Microsoft.UI.Xaml.dll', 'hostfxr.dll', 'coreclr.dll') {
        if (-not (Test-X64File (Join-Path $publishDir $file))) { throw "Missing or non-x64 publish output: $file" }
    }
    foreach ($file in 'Riffet.dll', 'Riffet.deps.json', 'Riffet.runtimeconfig.json', 'Riffet.pri', 'App/App.xbf', 'App/MainWindow.xbf') {
        if (-not (Test-Path -LiteralPath (Join-Path $publishDir $file) -PathType Leaf)) {
            throw "Missing publish output: $file"
        }
    }
    $webViewLoader = Get-ChildItem -LiteralPath $publishDir -Filter WebView2Loader.dll -File -Recurse |
        Where-Object { Test-X64File $_.FullName } | Select-Object -First 1
    if (-not $webViewLoader) { throw 'Missing x64 WebView2Loader.dll.' }

    foreach ($notice in 'LICENSE', 'NOTICE') {
        Copy-Item -LiteralPath (Join-Path $repo $notice) -Destination $publishDir
    }
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot '../packaging/licenses') -Destination $publishDir -Recurse

    New-Item -ItemType Directory -Path $outputDir -Force | Out-Null
    if ($ZipOnly) {
        if ($WebView2RuntimePath) {
            $fixed = Join-Path $publishDir 'WebView2Fixed'
            Copy-Item -LiteralPath $WebView2RuntimePath -Destination $fixed -Recurse
            Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'start-fixed-webview2.cmd') -Destination (Join-Path $publishDir 'Start Riffet.cmd')
        }
        $archive = Join-Path $outputDir "Riffet-$Version-$runtime.zip"
        $tempArchive = Join-Path $outputDir ([System.IO.Path]::GetRandomFileName())
        try {
            [System.IO.Compression.ZipFile]::CreateFromDirectory($publishDir, $tempArchive)
            Move-Item -LiteralPath $tempArchive -Destination $archive -Force
        } finally {
            if (Test-Path -LiteralPath $tempArchive) { Remove-Item -LiteralPath $tempArchive -Force }
        }
        Write-Host "ZIP: $archive"
        Write-Host "SHA256: $((Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash)"
        if ($WebView2RuntimePath) {
            Write-Host 'Extract locally and open Start Riffet.cmd for the bundled WebView2 Runtime.'
        } else {
            Write-Host 'Extract locally and open Riffet.exe. The terminal and HTML preview use the installed WebView2 Runtime.'
        }
    } else {
        # The GitHub updater consumes releases.win.json. Keep this channel x64 only.
        & $vpk pack --packId Riffet --packVersion $Version --mainExe Riffet.exe --packDir $publishDir `
            --icon (Join-Path $repo 'apps/windows/Riffet/Riffet.ico') --runtime win10.0.19041-x64 --channel $channel --outputDir $outputDir @signArgs
        if ($LASTEXITCODE -ne 0) { throw "vpk pack failed with exit code $LASTEXITCODE." }

        $installer = Join-Path $outputDir "Riffet-$channel-Setup.exe"
        $feed = Join-Path $outputDir "releases.$channel.json"
        if (-not (Test-Path -LiteralPath $feed -PathType Leaf)) { throw "Missing Velopack update feed: $feed" }
        $sha256 = (Get-FileHash -LiteralPath $installer -Algorithm SHA256).Hash
        Write-Host "Installer: $installer"
        Write-Host "Update feed: $feed"
        Write-Host "Winget @VERSION@: $Version"
        Write-Host "Winget @SHA256@: $sha256"
    }
} finally {
    Pop-Location
    Remove-Item -LiteralPath $publishDir -Recurse -Force
}
