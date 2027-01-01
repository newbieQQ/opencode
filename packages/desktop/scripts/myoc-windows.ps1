# Run from packages/desktop on Windows x64. The signing key belongs only in the publish job.
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string] $Version,
    [Parameter(Mandatory)][string] $Cli,
    [Parameter(Mandatory)][string] $Out,
    [switch] $DownloadBases
)
$ErrorActionPreference = 'Stop'
if ($Version -cnotmatch '^(?:0|[1-9][0-9]{0,5})(?:\.(?:0|[1-9][0-9]{0,5})){2}\z') { throw 'Expected a stable MYOC version' }
if ($env:MYOC_UPDATE_PUBLIC_KEY -cnotmatch '^[0-9a-f]{64}\z') { throw 'Missing MYOC update public key' }
if ($env:MYOC_UPDATE_PRIVATE_KEY) { throw 'Remove the signing key before building' }
if (!((& rustc -vV) -cmatch '^host: x86_64-pc-windows-(msvc|gnu)$') -or $env:CARGO_BUILD_TARGET) {
    throw 'Build MYOC Windows x64 on an x64 Windows host'
}
if (Test-Path -LiteralPath $Out) { throw "Use a new release directory for each build ($Out)" }
$cliPath = (Resolve-Path -LiteralPath $Cli).Path
$Out = (New-Item -ItemType Directory -Path $Out).FullName
$stage = (New-Item -ItemType Directory -Path (Join-Path $Out 'MYOC')).FullName
$stem = "MYOC-V$Version-Windows-x64"
$target = if ($env:CARGO_TARGET_DIR) { $env:CARGO_TARGET_DIR } else { 'target' }
$bin = Join-Path $target 'release-quick'
$env:OPENCODE_RUNE_BUILD_CHANNEL = 'stable'
$env:OPENCODE_RUNE_WINDOW_TITLE = 'MYOC'
$env:OPENCODE_RUNE_VERSION = $Version
$env:OPENCODE_RUNE_BUNDLE_ID = 'ai.opencode.desktop'
$env:OPENCODE_RUNE_URL_SCHEME = 'opencode'
$env:OPENCODE_RUNE_BUNDLE_ASSETS = '1'
$env:OPENCODE_RUNE_EMBED_PLUGINS = '1'

& cargo build --locked --profile release-quick -p opencode-desktop-thin -p opencode-desktop-library
if ($LASTEXITCODE -ne 0) { throw 'MYOC desktop build failed' }
Copy-Item -LiteralPath "$bin/opencode-desktop-thin.exe" -Destination "$stage/opencode-desktop.exe"
Copy-Item -LiteralPath "$bin/opencode_desktop_app.dll" -Destination "$stage/opencode-desktop.dll"
Copy-Item -LiteralPath $cliPath -Destination "$stage/opencode-cli.exe"
Set-Content -LiteralPath "$stage/opencode-cli.version" -Value $Version -Encoding ascii -NoNewline
Copy-Item -LiteralPath 'apps/desktop/assets/icon-prod/art-512.png' -Destination "$stage/notification-icon.png"
Copy-Item -LiteralPath 'LICENSE','THIRD_PARTY_NOTICES.md' -Destination $stage
Copy-Item -LiteralPath 'plugins/myoc-remote-manager/LICENSE' -Destination "$stage/LICENSE-DSH-Remote"
$locales = (Get-Content -LiteralPath 'crates/opencode-i18n/locales/locales.json' -Encoding UTF8 -Raw | ConvertFrom-Json).locales
# The i18n build script writes three levels up from OUT_DIR. Cargo's split layout adds a level.
$languages = if (Test-Path -LiteralPath "$bin/i18n") { "$bin/i18n" } else { "$bin/build/i18n" }
New-Item -ItemType Directory -Path "$stage/i18n" | Out-Null
foreach ($locale in $locales) {
    if ($locale.id -ceq 'en') { continue }
    foreach ($extension in 'txt','spans') {
        $file = Get-Item -LiteralPath "$languages/$($locale.id).$extension"
        if (!$file.Length) { throw "Empty locale file $file" }
        Copy-Item -LiteralPath $file.FullName -Destination "$stage/i18n"
    }
}
$desktop = (& "$stage/opencode-desktop.exe" --version | Out-String).Trim()
if ($LASTEXITCODE -ne 0 -or $desktop -cne "opencode-rune $Version (stable)") { throw "Unexpected desktop version $desktop" }
$service = (& "$stage/opencode-cli.exe" --version | Out-String).Trim()
if ($LASTEXITCODE -ne 0 -or $service -cne "opencode v$Version") { throw "Unexpected CLI version $service" }
$relay = & "$stage/opencode-cli.exe" service get relay | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or !$relay.api) { throw 'The bundled CLI lacks remote connections' }

& bun scripts/myoc-release.mjs package $Out $Version
if ($LASTEXITCODE -ne 0) { throw 'Could not archive MYOC' }
$env:OPENCODE_RUNE_SETUP_PAYLOAD = Join-Path $Out "$stem.tar.zst"
try {
    & cargo build --locked --profile release-quick -p opencode-rune-setup
    if ($LASTEXITCODE -ne 0) { throw 'MYOC Setup build failed' }
} finally {
    Remove-Item Env:OPENCODE_RUNE_SETUP_PAYLOAD
}
Copy-Item -LiteralPath "$bin/opencode-rune-setup.exe" -Destination "$Out/$stem-Setup.exe"
foreach ($name in "$stem-Setup.exe", "$stem.zip") {
    $hash = (Get-FileHash -Algorithm SHA256 -LiteralPath "$Out/$name").Hash.ToLowerInvariant()
    Set-Content -LiteralPath "$Out/$name.sha256" -Value "$hash  $name" -Encoding ascii -NoNewline
}

if ($DownloadBases) {
    # Use only public, stable releases from this repository. A missing base costs bandwidth only.
    $manifest = 'MYOC-Windows-x64.json'
    $repo = 'newbieQQ/opencode'
    $candidates = @()
    try {
        $rows = & gh api --paginate "repos/$repo/releases?per_page=100" --jq '.[] | select(.draft == false and .prerelease == false) | {tag: .tag_name, names: [.assets[].name]} | @json'
        if ($LASTEXITCODE -ne 0) { throw 'Could not list releases' }
        $candidates = @($rows | ForEach-Object {
            $release = $_ | ConvertFrom-Json
            if ($release.tag -cmatch '^[vV]([0-9]{1,6}\.[0-9]{1,6}\.[0-9]{1,6})\z') {
                $base = $Matches[1]
                $archive = "MYOC-V$base-Windows-x64.tar.zst"
                if ([version]$base -lt [version]$Version -and $manifest -cin $release.names -and $archive -cin $release.names) {
                    [pscustomobject]@{ Tag = $release.tag; Version = [version]$base; Archive = $archive }
                }
            }
        } | Sort-Object Version -Descending | Select-Object -First 3)
    } catch {
        Write-Warning "No incremental bases available. $($_.Exception.Message)"
    }
    if ($candidates.Count) {
        & cargo build --locked --profile release-quick -p update-delta --features cli
        if ($LASTEXITCODE -ne 0) { throw 'Could not build update-delta' }
        $env:MYOC_UPDATE_DELTA = Join-Path $Out 'myoc-delta.exe'
        Copy-Item -LiteralPath "$bin/update-delta.exe" -Destination $env:MYOC_UPDATE_DELTA
        $bases = @()
        foreach ($candidate in $candidates) {
            $dir = Join-Path $Out "bases/$($candidate.Version)"
            & gh release download $candidate.Tag --repo $repo --dir $dir --pattern $manifest --pattern $candidate.Archive
            if ($LASTEXITCODE -ne 0) { Write-Warning "Skipped unavailable base $($candidate.Tag)"; continue }
            $bases += $dir
        }
        & bun scripts/myoc-release.mjs delta $Out $Version @bases
        if ($LASTEXITCODE -ne 0) { throw 'Could not prepare incremental updates' }
    }
}
