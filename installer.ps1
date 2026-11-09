# lsps installer for Windows PowerShell 5.1 and PowerShell 7.
# This file is intentionally ASCII-only: Windows PowerShell 5.1 and
# "irm ... | iex" mishandle non-ASCII source and byte-order marks.
#
# Positional command line (no param() block, so it works from a file and from
# & ([scriptblock]::Create((irm <url>))) ARGS):
#   .\installer.ps1 [install [claude|codex|other <SKILLS_DIR>]]
#   .\installer.ps1 uninstall [claude|codex|other <SKILLS_DIR>]
#   .\installer.ps1 -h | --help
#
# Piped:
#   irm https://github.com/XiaoNetwork-Astral/lsps/releases/latest/download/installer.ps1 | iex
#
# The Node core in scripts/installer-core.mjs performs the actual installation.

# Windows PowerShell 5.1 consoles default to the OEM code page, which turns
# the step markers into '?'. UTF-8 output also matches what the Node core writes.
try { [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false) } catch {}

$RepoUrl = 'https://github.com/XiaoNetwork-Astral/lsps.git'
$OfficialSlug = 'XiaoNetwork-Astral/lsps'
$CleanupUrl = "https://github.com/$OfficialSlug/releases/latest/download/cleanup.ps1"
$UsageHint = 'Usage: installer [install [claude|codex|other <SKILLS_DIR>]] | installer uninstall [claude|codex|other <SKILLS_DIR>] | installer -h | --help'

function Write-Step {
    param([string]$Kind, [string]$Message, [string]$Detail)
    $symbol = switch ($Kind) {
        'ok' { [char]0x2713 }
        'warn' { '!' }
        default { [char]0x2717 }
    }
    $line = "  $symbol $Message"
    if (-not [string]::IsNullOrWhiteSpace($Detail)) { $line = "$line $Detail" }
    Write-Output $line
}

function Fail {
    param([string]$Message, [string]$Hint)
    [Console]::Error.WriteLine("  $([char]0x2717) $Message")
    if (-not [string]::IsNullOrWhiteSpace($Hint)) {
        [Console]::Error.WriteLine("    -> $Hint")
    }
    exit 1
}

function Show-Help {
    Write-Output @'
lsps installer (Windows)

Install, upgrade or uninstall lsps for the harnesses on this machine.

Usage:
  installer [install [claude|codex|other <SKILLS_DIR>]]
  installer uninstall [claude|codex|other <SKILLS_DIR>]
  installer -h | --help

  No argument, or "install": install or upgrade every detected harness.
  With a target, only that harness. "other" needs an absolute SKILLS_DIR.

Harnesses:
  claude   ~/.claude/skills (detected when ~/.claude exists)
  codex    ~/.agents/skills (detected when ~/.agents exists)
  other    any absolute skills directory (recorded in ~/.lsps)

Install and upgrade:
  A found Git install is upgraded to the latest release, then the chosen
  harnesses are installed or resynced. Without one, the latest release is
  cloned into ~/.lsps/app. A non-Git or non-official install is refused: run
  the cleanup script first, then this installer again.

Uninstall:
  Without a target, every recorded harness is removed, then the global lsps
  command and the install record. With a target, only that harness.

Get the latest release:
  Windows:
    irm https://github.com/XiaoNetwork-Astral/lsps/releases/latest/download/installer.ps1 | iex
    & ([scriptblock]::Create((irm .../installer.ps1))) uninstall
  Linux and macOS:
    curl -fsSL .../installer.sh | bash

Cleanup (leftovers from a broken or non-Git install):
  irm https://github.com/XiaoNetwork-Astral/lsps/releases/latest/download/cleanup.ps1 | iex

The checkout is located from this script's directory, ~/.lsps/install.json
or the global npm lsps link.
'@
}

# ---------------------------------------------------------------------------
# Positional command line
# ---------------------------------------------------------------------------

$actionValue = 'install'
$targetValue = $null
$skillsValue = $null
$showHelp = $false

$remaining = @($args)
if ($remaining.Count -gt 0) {
    $firstArgument = ([string]$remaining[0]).ToLowerInvariant()
    if ($firstArgument -eq 'install' -or $firstArgument -eq 'uninstall') {
        $actionValue = $firstArgument
        if ($remaining.Count -gt 1) { $remaining = @($remaining[1..($remaining.Count - 1)]) } else { $remaining = @() }
    } elseif ($firstArgument -eq '-h' -or $firstArgument -eq '--help') {
        $showHelp = $true
        if ($remaining.Count -gt 1) { $remaining = @($remaining[1..($remaining.Count - 1)]) } else { $remaining = @() }
    } else {
        Fail "Unknown command: $($remaining[0])" $UsageHint
    }
}

if ($showHelp) {
    if ($remaining.Count -gt 0) { Fail 'Help takes no arguments' $UsageHint }
    Show-Help
    exit 0
}

if ($remaining.Count -eq 1) {
    $targetName = ([string]$remaining[0]).ToLowerInvariant()
    switch ($targetName) {
        'claude' { $targetValue = 'claude' }
        'codex' { $targetValue = 'codex' }
        'other' { Fail 'other requires an absolute skills directory' $UsageHint }
        default { Fail "Unknown target: $($remaining[0])" $UsageHint }
    }
} elseif ($remaining.Count -eq 2) {
    $targetName = ([string]$remaining[0]).ToLowerInvariant()
    if ($targetName -ne 'other') { Fail "Unexpected argument: $($remaining[1])" $UsageHint }
    $skillsValue = [string]$remaining[1]
    if ([string]::IsNullOrWhiteSpace($skillsValue)) { Fail 'other requires an absolute skills directory' $UsageHint }
    if (-not [System.IO.Path]::IsPathRooted($skillsValue)) { Fail "Skills directory must be absolute: $skillsValue" $UsageHint }
    $targetValue = 'other'
} elseif ($remaining.Count -gt 2) {
    Fail "Unexpected argument: $($remaining[2])" $UsageHint
}

Write-Output 'lsps installer'

# ---------------------------------------------------------------------------
# Fatal prerequisites, checked before anything is downloaded or changed
# ---------------------------------------------------------------------------

$gitCommand = Get-Command git -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if ($null -eq $gitCommand) {
    Fail 'Git is required' 'Install Git from https://git-scm.com/downloads, then reopen the terminal'
}
$gitVersion = @(& $gitCommand.Source --version 2>$null)
if ($LASTEXITCODE -ne 0 -or $gitVersion.Count -eq 0 -or [string]::IsNullOrWhiteSpace([string]$gitVersion[0])) {
    Fail 'Git is required but did not run' 'Reinstall Git from https://git-scm.com/downloads, then reopen the terminal'
}
Write-Step 'ok' ([string]$gitVersion[0])

$nodeCommand = Get-Command node -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if ($null -eq $nodeCommand) {
    Fail 'Node.js 22 or newer is required' 'Install the current Node.js LTS from https://nodejs.org, then reopen the terminal'
}
$nodeVersion = @(& $nodeCommand.Source --version 2>$null)
$nodeText = ''
if ($nodeVersion.Count -gt 0) { $nodeText = ([string]$nodeVersion[0]).Trim() }
if ($LASTEXITCODE -ne 0 -or $nodeText -notmatch '^v?(\d+)\.(\d+)') {
    Fail "Cannot read the Node.js version (found: $nodeText)" 'Install the current Node.js LTS from https://nodejs.org, then reopen the terminal'
}
$nodeMajor = [int]$Matches[1]
$nodeMinor = [int]$Matches[2]
if ($nodeMajor -lt 22) {
    Fail "Node.js 22 or newer is required; found $nodeText" 'Install the current Node.js LTS from https://nodejs.org, then reopen the terminal'
}
Write-Step 'ok' "Node.js $nodeText"

$npmCommand = Get-Command npm.cmd -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if ($null -eq $npmCommand) { $npmCommand = Get-Command npm -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1 }
if ($null -eq $npmCommand) {
    Fail 'npm is required' 'Reinstall Node.js with npm from https://nodejs.org, then reopen the terminal'
}
$npmVersion = @(& $npmCommand.Source --version 2>$null)
$npmText = ''
if ($npmVersion.Count -gt 0) { $npmText = ([string]$npmVersion[$npmVersion.Count - 1]).Trim() }
if ($LASTEXITCODE -ne 0 -or [string]::IsNullOrWhiteSpace($npmText)) {
    Fail 'npm is required but did not run' 'Reinstall Node.js with npm from https://nodejs.org, then reopen the terminal'
}
Write-Step 'ok' "npm $npmText"

# ---------------------------------------------------------------------------
# Checkout discovery helpers
# ---------------------------------------------------------------------------

# Windows PowerShell 5.1 derives $HOME from HOMEDRIVE+HOMEPATH, not USERPROFILE.
$HomeDir = if ($env:USERPROFILE) { $env:USERPROFILE } else { $HOME }
if ([string]::IsNullOrWhiteSpace($HomeDir)) { Fail 'Cannot determine the user home directory' 'Set the USERPROFILE environment variable and retry' }

function Get-FullPath {
    param([string]$Path)
    if ([string]::IsNullOrWhiteSpace($Path)) { return $Path }
    if ($Path -eq '~') { return $HomeDir }
    if ($Path.StartsWith('~/') -or $Path.StartsWith('~\')) {
        return [System.IO.Path]::GetFullPath((Join-Path $HomeDir $Path.Substring(2)))
    }
    return [System.IO.Path]::GetFullPath($Path)
}

function Get-LspsPackage {
    param([string]$Dir)
    if ([string]::IsNullOrWhiteSpace($Dir)) { return $null }
    $file = Join-Path $Dir 'package.json'
    if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { return $null }
    try { $package = Get-Content -LiteralPath $file -Raw | ConvertFrom-Json }
    catch { return $null }
    if ($null -ne $package -and $package.name -eq 'lsps') { return $package }
    return $null
}

function Test-UsableCheckout {
    param([string]$Dir)
    if ($null -eq (Get-LspsPackage $Dir)) { return $false }
    return (Test-Path -LiteralPath (Join-Path (Join-Path $Dir 'scripts') 'installer-core.mjs') -PathType Leaf)
}

function Resolve-RealPath {
    param([string]$Path)
    # Use single quotes only: Windows PowerShell 5.1 mangles embedded double
    # quotes when it passes -e scripts to a native command.
    $script = 'import fs from ''node:fs''; try { process.stdout.write(fs.realpathSync.native(process.argv[1])) } catch { process.exit(1) }'
    $output = @(& $nodeCommand.Source --input-type=module -e $script $Path 2>$null)
    if ($LASTEXITCODE -ne 0 -or $output.Count -eq 0) { return $null }
    return ($output -join '')
}

function Test-OfficialOrigin {
    param([string]$Origin)
    $value = $Origin.Trim()
    if ($value -eq "https://github.com/$OfficialSlug.git" -or $value -eq "https://github.com/$OfficialSlug") { return $true }
    if ($value -eq "git@github.com:$OfficialSlug.git" -or $value -eq "git@github.com:$OfficialSlug") { return $true }
    if ($value -eq "ssh://git@github.com/$OfficialSlug.git" -or $value -eq "ssh://git@github.com/$OfficialSlug") { return $true }
    return $false
}

# A found install must be a Git checkout at its own root and must track the
# official repository. Anything else cannot be upgraded safely.
function Assert-GitCheckout {
    param([string]$Dir)
    $top = @(& $gitCommand.Source -C $Dir rev-parse --show-toplevel 2>$null)
    if ($LASTEXITCODE -ne 0 -or $top.Count -eq 0) {
        Fail "Found an install that is not a Git checkout: $Dir" "Run the cleanup script first ($CleanupUrl), then run this installer again"
    }
    $topPath = Resolve-RealPath ([string]$top[0])
    $dirPath = Resolve-RealPath (Get-FullPath $Dir)
    if ([string]::IsNullOrWhiteSpace($topPath) -or [string]::IsNullOrWhiteSpace($dirPath) -or $topPath -ne $dirPath) {
        Fail "Found an install that is not a Git checkout at its root: $Dir" "Run the cleanup script first ($CleanupUrl), then run this installer again"
    }
}

function Assert-OfficialOrigin {
    param([string]$Dir)
    $origins = @(& $gitCommand.Source -C $Dir config --get-all remote.origin.url 2>$null)
    if ($LASTEXITCODE -ne 0 -or $origins.Count -ne 1 -or -not (Test-OfficialOrigin ([string]$origins[0]))) {
        Fail "origin must point to the official $OfficialSlug repository" "git -C `"$Dir`" remote set-url origin $RepoUrl"
    }
}

# Latest published release tag; the test seam wins, the GitHub API is primary
# and the remote tag list is the offline fallback.
function Get-LatestTag {
    if (-not [string]::IsNullOrWhiteSpace($env:LSPS_INSTALLER_TAG)) {
        return $env:LSPS_INSTALLER_TAG.Trim()
    }
    try {
        [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
    } catch { }
    try {
        $headers = @{ 'User-Agent' = 'lsps-installer'; 'Accept' = 'application/vnd.github+json' }
        $release = Invoke-RestMethod -Uri "https://api.github.com/repos/$OfficialSlug/releases/latest" -Headers $headers -TimeoutSec 10 -ErrorAction Stop
        if ($release.tag_name -match '^v?\d+\.\d+\.\d+$') { return [string]$release.tag_name }
    } catch { }
    try {
        $listing = @(& $gitCommand.Source ls-remote --tags --refs --sort=-version:refname $RepoUrl 2>$null)
        foreach ($line in $listing) {
            if ($line -match 'refs/tags/(v?\d+\.\d+\.\d+)$') { return $Matches[1] }
        }
    } catch { }
    return $null
}

# ---------------------------------------------------------------------------
# Locate the checkout
# ---------------------------------------------------------------------------

$stateFile = Join-Path (Join-Path $HomeDir '.lsps') 'install.json'
$recordRoot = $null
if (Test-Path -LiteralPath $stateFile -PathType Leaf) {
    try {
        $record = Get-Content -LiteralPath $stateFile -Raw | ConvertFrom-Json
        if ($record -and $record.root -is [string]) { $recordRoot = $record.root }
    } catch { }
}

$npmPrefix = $env:npm_config_prefix
if ([string]::IsNullOrWhiteSpace($npmPrefix)) { $npmPrefix = $env:NPM_CONFIG_PREFIX }
if ([string]::IsNullOrWhiteSpace($npmPrefix)) {
    try {
        $prefixOutput = @(& $npmCommand.Source prefix -g 2>$null)
        if ($LASTEXITCODE -eq 0 -and $prefixOutput.Count -gt 0) { $npmPrefix = [string]$prefixOutput[$prefixOutput.Count - 1] }
    } catch { $npmPrefix = $null }
}
$globalRoot = $null
if (-not [string]::IsNullOrWhiteSpace($npmPrefix)) {
    foreach ($relative in @('node_modules\lsps', 'lib\node_modules\lsps')) {
        $globalLink = Join-Path $npmPrefix $relative
        if (Test-Path -LiteralPath $globalLink) {
            $globalRoot = Resolve-RealPath $globalLink
            if (-not [string]::IsNullOrWhiteSpace($globalRoot)) { break }
        }
    }
}

$scriptDir = $null
if (-not [string]::IsNullOrWhiteSpace($PSScriptRoot)) { $scriptDir = $PSScriptRoot }
elseif (-not [string]::IsNullOrWhiteSpace($PSCommandPath)) { $scriptDir = Split-Path -Parent $PSCommandPath }

$candidates = @()
foreach ($candidate in @($scriptDir, $recordRoot, $globalRoot)) {
    if ([string]::IsNullOrWhiteSpace($candidate)) { continue }
    $candidates += (Get-FullPath $candidate)
}
$checkout = $null
foreach ($candidate in $candidates) {
    if (Test-UsableCheckout $candidate) { $checkout = $candidate; break }
}

function Install-FreshCheckout {
    param([string]$Dir)
    $tag = Get-LatestTag
    if ([string]::IsNullOrWhiteSpace($tag)) {
        Fail 'Cannot determine the latest lsps release' "Check network access, or clone manually: git clone $RepoUrl `"$Dir`""
    }
    if ($tag -notmatch '^v?\d+\.\d+\.\d+$') {
        Fail "Not a stable release tag: $tag" 'Only v<major>.<minor>.<patch> releases can be installed'
    }
    if (Test-Path -LiteralPath $Dir) {
        $entries = @(Get-ChildItem -LiteralPath $Dir -Force -ErrorAction SilentlyContinue)
        if ($entries.Count -gt 0) { Fail "Install directory is not empty: $Dir" 'Remove it, then run this installer again' }
    } else {
        $parent = Split-Path -Parent $Dir
        if (-not [string]::IsNullOrWhiteSpace($parent) -and -not (Test-Path -LiteralPath $parent)) {
            New-Item -ItemType Directory -Path $parent -Force | Out-Null
        }
    }
    Write-Step 'warn' "Cloning lsps $tag" $Dir
    & $gitCommand.Source -c advice.detachedHead=false clone --quiet --branch $tag $RepoUrl $Dir 2>$null
    if ($LASTEXITCODE -ne 0) { Fail "Cannot clone lsps into $Dir" "git clone --branch $tag $RepoUrl `"$Dir`"" }
    Write-Step 'ok' "Cloned lsps $tag" $Dir
}

$mode = 'fresh'
if ($null -ne $checkout) {
    $mode = 'found'
    Assert-GitCheckout $checkout
    Assert-OfficialOrigin $checkout
    Write-Step 'ok' 'Using lsps checkout' $checkout
    if ($actionValue -eq 'uninstall') {
        Write-Step 'ok' 'Found an existing install; uninstalling' $checkout
    } else {
        Write-Step 'ok' 'Found an existing install; upgrading or resyncing' $checkout
    }
} else {
    if ($actionValue -eq 'uninstall') {
        Fail 'No existing lsps install was found to uninstall' "Run the cleanup script to remove leftovers: $CleanupUrl"
    }
    Write-Step 'warn' 'No install found; cloning the latest release into ~/.lsps/app'
    $freshPath = Get-FullPath (Join-Path (Join-Path $HomeDir '.lsps') 'app')
    Install-FreshCheckout $freshPath
    $checkout = $freshPath
}

$corePath = Join-Path (Join-Path $checkout 'scripts') 'installer-core.mjs'
if (-not (Test-Path -LiteralPath $corePath -PathType Leaf)) {
    Fail "The installer core is missing: $corePath" 'Update the checkout to a published lsps release and retry'
}
Write-Step 'ok' 'Using installer core' $corePath

# ---------------------------------------------------------------------------
# Run the core and report its result
# ---------------------------------------------------------------------------

$coreCommand = $actionValue
if ($actionValue -eq 'install' -and $mode -eq 'found') { $coreCommand = 'upgrade' }

$coreArgs = @($coreCommand)
if ($actionValue -eq 'uninstall' -and [string]::IsNullOrWhiteSpace($targetValue)) { $coreArgs += '--all' }
if (-not [string]::IsNullOrWhiteSpace($targetValue)) { $coreArgs += @('--target', $targetValue) }
if (-not [string]::IsNullOrWhiteSpace($skillsValue)) { $coreArgs += @('--skills', $skillsValue) }

& $nodeCommand.Source $corePath @coreArgs
$coreStatus = $LASTEXITCODE
if ($coreStatus -ne 0) {
    [Console]::Error.WriteLine("  $([char]0x2717) lsps $actionValue failed (exit $coreStatus)")
    exit $coreStatus
}

Write-Output ''
Write-Step 'ok' "lsps $actionValue complete"
if ($actionValue -eq 'uninstall') {
    Write-Output "  Checkout kept at $checkout"
} else {
    Write-Output '  Next: lsps --help lists the commands; lsps update keeps the checkout current.'
}
