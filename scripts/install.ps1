<#
.SYNOPSIS
Install or update the agent-snap (Blink) binary and host integrations on Windows.

.DESCRIPTION
Installs or idempotently updates the agent-snap Go binary and native integrations for
Antigravity (agy CLI, IDE, and App), Claude Code, OpenCode, and Pi.
#>
[CmdletBinding()]
param(
    [string]$Version,
    [string]$BinDir,
    [string]$Harness,
    [string]$Scope = 'global',
    [string]$ProjectDir,
    [string]$FromDir,
    [string]$Repo = 'deneuv34/agent-snap',
    [switch]$DryRun,
    [Alias('h')]
    [switch]$Help
)

$ErrorActionPreference = 'Stop'

function Show-Usage {
    @'
Install or update the agent-snap (Blink) binary and host integrations.

Usage:
  install.ps1 [options]

Options:
  -Version <x.y.z|latest>         Release version to install (env: AGENT_SNAP_VERSION, default: latest)
  -BinDir <path>                  Binary install directory (env: AGENT_SNAP_INSTALL_DIR, default: %LOCALAPPDATA%\agent-snap\bin)
  -Harness <spec>                 auto | all | none | comma-list of antigravity (agy), claude-code (claude), opencode, pi
                                  (env: AGENT_SNAP_HARNESSES, default: auto)
  -Scope <global|project>         Installation scope for harnesses (default: global)
  -ProjectDir <path>              Project directory for -Scope project (default: current directory)
  -FromDir <path>                 Install from a local release directory containing SHA256SUMS and assets
                                  (env: AGENT_SNAP_RELEASE_DIR)
  -Repo <owner/repo>              GitHub repository (default: deneuv34/agent-snap)
  -DryRun                         Print planned actions without modifying files or calling mutating host commands
  -Help, -h                       Show this help message
'@ | Write-Output
}

if ($Help) {
    Show-Usage
    exit 0
}

function Test-IsWindowsPlatform {
    return ([System.Environment]::OSVersion.Platform -eq [System.PlatformID]::Win32NT)
}

function Test-ValidSemver {
    param([string]$Value)
    if ([string]::IsNullOrWhiteSpace($Value)) { return $false }
    if ($Value.Contains('..')) { return $false }
    return ($Value -match '^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?(\+[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$')
}

function Test-ValidRepo {
    param([string]$Value)
    if ([string]::IsNullOrWhiteSpace($Value)) { return $false }
    if ($Value.Contains('..')) { return $false }
    return ($Value -match '^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$')
}

function Compare-Semver {
    param(
        [string]$Left,
        [string]$Right
    )
    $lBase = ($Left -split '\+', 2)[0]
    $rBase = ($Right -split '\+', 2)[0]
    $lParts = $lBase -split '-', 2
    $rParts = $rBase -split '-', 2
    $lNums = $lParts[0] -split '\.'
    $rNums = $rParts[0] -split '\.'
    for ($i = 0; $i -lt 3; $i++) {
        $ln = [int]$lNums[$i]
        $rn = [int]$rNums[$i]
        if ($ln -ne $rn) {
            if ($ln -gt $rn) { return 1 } else { return -1 }
        }
    }
    $lPre = if ($lParts.Length -gt 1) { $lParts[1] } else { '' }
    $rPre = if ($rParts.Length -gt 1) { $rParts[1] } else { '' }
    if ($lPre -eq '' -and $rPre -eq '') { return 0 }
    if ($lPre -eq '') { return 1 }
    if ($rPre -eq '') { return -1 }
    $lIds = $lPre -split '\.'
    $rIds = $rPre -split '\.'
    $minLen = [Math]::Min($lIds.Length, $rIds.Length)
    for ($i = 0; $i -lt $minLen; $i++) {
        $li = $lIds[$i]
        $ri = $rIds[$i]
        $lIsNum = $li -match '^[0-9]+$'
        $rIsNum = $ri -match '^[0-9]+$'
        if ($lIsNum -and $rIsNum) {
            $ln = [int]$li
            $rn = [int]$ri
            if ($ln -ne $rn) {
                if ($ln -gt $rn) { return 1 } else { return -1 }
            }
        } elseif ($lIsNum -ne $rIsNum) {
            if ($lIsNum) { return -1 } else { return 1 }
        } else {
            $cmp = [string]::CompareOrdinal($li, $ri)
            if ($cmp -ne 0) {
                if ($cmp -gt 0) { return 1 } else { return -1 }
            }
        }
    }
    if ($lIds.Length -ne $rIds.Length) {
        if ($lIds.Length -gt $rIds.Length) { return 1 } else { return -1 }
    }
    return 0
}

function Select-HighestSemver {
    param([string[]]$Candidates)
    $best = $null
    foreach ($c in $Candidates) {
        if (-not (Test-ValidSemver $c)) { continue }
        if ($null -eq $best -or (Compare-Semver -Left $c -Right $best) -gt 0) {
            $best = $c
        }
    }
    return $best
}

function Parse-HarnessSpec {
    param([string]$Spec)
    if ([string]::IsNullOrWhiteSpace($Spec)) {
        throw 'Invalid -Harness value: cannot be empty.'
    }
    if ($Spec.StartsWith(',') -or $Spec.EndsWith(',') -or $Spec.Contains(',,')) {
        throw "Invalid -Harness value: $Spec"
    }

    $result = @{
        Mode        = ''
        Antigravity = $false
        ClaudeCode  = $false
        OpenCode    = $false
        Pi          = $false
    }

    $tokens = $Spec -split ','
    $special = $null
    foreach ($raw in $tokens) {
        $token = $raw.Trim()
        if ([string]::IsNullOrWhiteSpace($token)) {
            throw "Invalid empty entry in -Harness: $Spec"
        }
        switch ($token) {
            'auto' { $special = 'auto'; $result.Mode = 'auto' }
            'all'  { $special = 'all';  $result.Mode = 'all' }
            'none' { $special = 'none'; $result.Mode = 'none' }
            { $_ -eq 'antigravity' -or $_ -eq 'agy' } {
                $result.Antigravity = $true
                if (-not $result.Mode) { $result.Mode = 'list' }
            }
            { $_ -eq 'claude-code' -or $_ -eq 'claude' } {
                $result.ClaudeCode = $true
                if (-not $result.Mode) { $result.Mode = 'list' }
            }
            'opencode' {
                $result.OpenCode = $true
                if (-not $result.Mode) { $result.Mode = 'list' }
            }
            'pi' {
                $result.Pi = $true
                if (-not $result.Mode) { $result.Mode = 'list' }
            }
            default {
                throw "Unknown harness '$token' (expected auto, all, none, antigravity/agy, claude-code/claude, opencode, pi)."
            }
        }
    }

    if ($null -ne $special -and $tokens.Length -gt 1) {
        throw "Cannot combine '$special' with other harness entries: $Spec"
    }

    return $result
}

function Get-TargetArch {
    try {
        $arch = [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString().ToUpperInvariant()
        if ($arch -eq 'X64') { return 'amd64' }
        if ($arch -eq 'ARM64') { return 'arm64' }
    } catch {
    }
    $envArch = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
    switch ($envArch.ToUpperInvariant()) {
        'AMD64' { return 'amd64' }
        'ARM64' { return 'arm64' }
        default { throw "Unsupported Windows architecture: $envArch" }
    }
}

function Find-AgyCommand {
    $cmd = Get-Command agy -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }
    if ($env:USERPROFILE) {
        foreach ($candidate in @(
            (Join-Path $env:USERPROFILE '.gemini\bin\agy.exe'),
            (Join-Path $env:USERPROFILE '.gemini\bin\agy.cmd'),
            (Join-Path $env:USERPROFILE '.local\bin\agy.exe'),
            (Join-Path $env:USERPROFILE '.local\bin\agy.cmd')
        )) {
            if (Test-Path -LiteralPath $candidate -PathType Leaf) { return $candidate }
        }
    }
    if ($env:LOCALAPPDATA) {
        foreach ($candidate in @(
            (Join-Path $env:LOCALAPPDATA 'Programs\Antigravity\agy.exe'),
            (Join-Path $env:LOCALAPPDATA 'Programs\Antigravity\bin\agy.cmd')
        )) {
            if (Test-Path -LiteralPath $candidate -PathType Leaf) { return $candidate }
        }
    }
    return $null
}

function Find-ClaudeCommand {
    $cmd = Get-Command claude -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }
    if ($env:USERPROFILE) {
        foreach ($candidate in @(
            (Join-Path $env:USERPROFILE '.local\bin\claude.exe'),
            (Join-Path $env:USERPROFILE '.local\bin\claude.cmd')
        )) {
            if (Test-Path -LiteralPath $candidate -PathType Leaf) { return $candidate }
        }
    }
    return $null
}

function Detect-Harnesses {
    param(
        [string]$CurrentScope,
        [string]$CurrentProjectDir
    )
    $detected = @{
        Antigravity = $false
        ClaudeCode  = $false
        OpenCode    = $false
        Pi          = $false
    }

    if ((Find-AgyCommand) -or
        ($env:USERPROFILE -and (Test-Path -LiteralPath (Join-Path $env:USERPROFILE '.gemini\config'))) -or
        ($env:LOCALAPPDATA -and (Test-Path -LiteralPath (Join-Path $env:LOCALAPPDATA 'Programs\Antigravity'))) -or
        ($env:LOCALAPPDATA -and (Test-Path -LiteralPath (Join-Path $env:LOCALAPPDATA 'Programs\Antigravity IDE'))) -or
        ($CurrentScope -eq 'project' -and (Test-Path -LiteralPath (Join-Path $CurrentProjectDir '.agents')))) {
        $detected.Antigravity = $true
    }

    if (Find-ClaudeCommand) {
        $detected.ClaudeCode = $true
    }

    if ((Get-Command opencode -ErrorAction SilentlyContinue) -or
        ($env:USERPROFILE -and (Test-Path -LiteralPath (Join-Path $env:USERPROFILE '.config\opencode'))) -or
        ($CurrentScope -eq 'project' -and (
            (Test-Path -LiteralPath (Join-Path $CurrentProjectDir 'opencode.json') -PathType Leaf) -or
            (Test-Path -LiteralPath (Join-Path $CurrentProjectDir 'opencode.jsonc') -PathType Leaf) -or
            (Test-Path -LiteralPath (Join-Path $CurrentProjectDir '.opencode'))
        ))) {
        $detected.OpenCode = $true
    }

    if (Get-Command pi -ErrorAction SilentlyContinue) {
        $detected.Pi = $true
    }

    return $detected
}

function Resolve-VersionFromDir {
    param(
        [string]$ReleaseDir,
        [string]$TargetArch
    )
    $candidates = New-Object System.Collections.Generic.List[string]
    $suffix = "_windows_${TargetArch}.exe"
    foreach ($file in (Get-ChildItem -LiteralPath $ReleaseDir -File -ErrorAction SilentlyContinue)) {
        if ($file.Name.StartsWith('agent-snap_') -and $file.Name.EndsWith($suffix)) {
            $ver = $file.Name.Substring('agent-snap_'.Length, $file.Name.Length - 'agent-snap_'.Length - $suffix.Length)
            if (Test-ValidSemver $ver) {
                $candidates.Add($ver)
            }
        }
    }
    if ($candidates.Count -eq 0) {
        foreach ($file in (Get-ChildItem -LiteralPath $ReleaseDir -Filter 'agent-snap-agy_*.zip' -File -ErrorAction SilentlyContinue)) {
            $ver = $file.Name.Substring('agent-snap-agy_'.Length, $file.Name.Length - 'agent-snap-agy_'.Length - '.zip'.Length)
            if (Test-ValidSemver $ver) {
                $candidates.Add($ver)
            }
        }
    }
    if ($candidates.Count -eq 0) {
        $sumsPath = Join-Path $ReleaseDir 'SHA256SUMS'
        if (Test-Path -LiteralPath $sumsPath -PathType Leaf) {
            $sumPattern = '^[0-9A-Fa-f]{64}\s+\*?(\./)?agent-snap_([^\s]+)_windows_' + [regex]::Escape($TargetArch) + '\.exe$'
            foreach ($line in (Get-Content -LiteralPath $sumsPath)) {
                $trimmed = $line.Trim()
                if ($trimmed -match $sumPattern) {
                    if (Test-ValidSemver $Matches[2]) {
                        $candidates.Add($Matches[2])
                    }
                }
            }
        }
    }
    if ($candidates.Count -eq 0) {
        throw "Could not determine release version from $ReleaseDir"
    }
    $best = Select-HighestSemver -Candidates $candidates.ToArray()
    if (-not $best) {
        throw "Could not determine release version from $ReleaseDir"
    }
    return $best
}

function Resolve-LatestVersionRemote {
    param([string]$Repository)
    try {
        [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
    } catch {}
    $latestUrl = "https://github.com/$Repository/releases/latest"
    $req = [System.Net.HttpWebRequest]::Create($latestUrl)
    $req.Method = 'HEAD'
    $req.AllowAutoRedirect = $true
    $req.UserAgent = 'agent-snap-installer'
    $resp = $req.GetResponse()
    try {
        $finalUrl = $resp.ResponseUri.AbsoluteUri
    } finally {
        $resp.Close()
    }
    $marker = '/releases/tag/'
    $idx = $finalUrl.IndexOf($marker)
    if ($idx -lt 0) {
        throw "No published GitHub release found at $latestUrl (resolved to $finalUrl)"
    }
    $tag = $finalUrl.Substring($idx + $marker.Length).Split('?')[0].Split('#')[0]
    if ($tag.StartsWith('v')) { $tag = $tag.Substring(1) }
    if (-not (Test-ValidSemver $tag)) {
        throw "Unexpected release tag resolved from GitHub: $finalUrl"
    }
    return $tag
}

function Fetch-ReleaseAsset {
    param(
        [string]$AssetName,
        [string]$DestPath,
        [string]$ReleaseDir,
        [string]$Repository,
        [string]$ResolvedVersion
    )
    if ($ReleaseDir) {
        $src = Join-Path $ReleaseDir $AssetName
        if (-not (Test-Path -LiteralPath $src -PathType Leaf)) {
            throw "Missing local release asset: $src"
        }
        Copy-Item -LiteralPath $src -Destination $DestPath -Force
    } else {
        try {
            [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
        } catch {}
        $url = "https://github.com/$Repository/releases/download/v$ResolvedVersion/$AssetName"
        Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $DestPath
    }
}

function Assert-Sha256Match {
    param(
        [string]$AssetName,
        [string]$FilePath,
        [string]$SumsPath
    )
    if (-not (Test-Path -LiteralPath $SumsPath -PathType Leaf)) {
        throw 'SHA256SUMS file is missing.'
    }
    $matchesList = New-Object System.Collections.Generic.List[string]
    foreach ($line in (Get-Content -LiteralPath $SumsPath)) {
        $trimmed = $line.TrimEnd("`r", "`n")
        if ($trimmed -match '^([0-9A-Fa-f]{64})\s+\*?(\./)?(.+)$') {
            $hash = $Matches[1].ToLowerInvariant()
            $file = $Matches[3].Trim()
            if ($file -eq $AssetName) {
                $matchesList.Add($hash)
            }
        }
    }
    if ($matchesList.Count -eq 0) {
        throw "No SHA256SUMS entry found for $AssetName"
    }
    if ($matchesList.Count -ne 1) {
        throw "Multiple SHA256SUMS entries found for $AssetName"
    }
    $expected = $matchesList[0]
    $actual = (Get-FileHash -LiteralPath $FilePath -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($expected -ne $actual) {
        throw "SHA-256 checksum mismatch for $AssetName (expected $expected, got $actual)"
    }
}

function Normalize-WinPathEntry {
    param([string]$Entry)
    $trimmed = $Entry.Trim().Trim('"')
    if ([string]::IsNullOrWhiteSpace($trimmed)) { return '' }
    try {
        return [System.IO.Path]::GetFullPath($trimmed).TrimEnd('\', '/')
    } catch {
        return $trimmed.TrimEnd('\', '/')
    }
}

function Ensure-UserPathContains {
    param(
        [string]$DirPath,
        [bool]$IsDryRun
    )
    $normTarget = Normalize-WinPathEntry $DirPath
    $currentUserPath = [Environment]::GetEnvironmentVariable('Path', 'User')
    $entries = @()
    if ($currentUserPath) {
        $entries = $currentUserPath -split ';' | Where-Object { -not [string]::IsNullOrWhiteSpace($_) }
    }
    foreach ($entry in $entries) {
        if ((Normalize-WinPathEntry $entry) -ieq $normTarget) {
            return
        }
    }
    if ($IsDryRun) {
        Write-Output "[dry-run] Would add $normTarget to User PATH"
        return
    }
    $updated = ($entries + @($normTarget)) -join ';'
    [Environment]::SetEnvironmentVariable('Path', $updated, 'User')
    if ($env:Path) {
        $sessionEntries = $env:Path -split ';' | Where-Object { -not [string]::IsNullOrWhiteSpace($_) }
        $inSession = $false
        foreach ($entry in $sessionEntries) {
            if ((Normalize-WinPathEntry $entry) -ieq $normTarget) {
                $inSession = $true
                break
            }
        }
        if (-not $inSession) {
            $env:Path = ($sessionEntries + @($normTarget)) -join ';'
        }
    } else {
        $env:Path = $normTarget
    }
    Write-Output "Added $normTarget to User PATH. Open a new terminal for existing shells to pick it up."
}

function Install-DirectoryAtomic {
    param(
        [string]$SourceDir,
        [string]$DestDir
    )
    $parent = Split-Path -Path $DestDir -Parent
    $name = Split-Path -Path $DestDir -Leaf
    New-Item -ItemType Directory -Force -Path $parent | Out-Null

    $stage = Join-Path $parent (".$name.stage." + [Guid]::NewGuid().ToString('N'))
    $backup = Join-Path $parent (".$name.old." + [Guid]::NewGuid().ToString('N'))
    try {
        New-Item -ItemType Directory -Force -Path $stage | Out-Null
        Get-ChildItem -LiteralPath $SourceDir -Force | ForEach-Object {
            Copy-Item -LiteralPath $_.FullName -Destination $stage -Recurse -Force
        }
        if (Test-Path -LiteralPath $DestDir) {
            Move-Item -LiteralPath $DestDir -Destination $backup -Force
        }
        Move-Item -LiteralPath $stage -Destination $DestDir -Force
    } catch {
        if ((Test-Path -LiteralPath $backup) -and -not (Test-Path -LiteralPath $DestDir)) {
            try { Move-Item -LiteralPath $backup -Destination $DestDir -Force } catch {}
        }
        throw
    } finally {
        if (Test-Path -LiteralPath $stage) {
            Remove-Item -LiteralPath $stage -Recurse -Force -ErrorAction SilentlyContinue
        }
        if (Test-Path -LiteralPath $backup) {
            Remove-Item -LiteralPath $backup -Recurse -Force -ErrorAction SilentlyContinue
        }
    }
}

function Check-NodeForAntigravity {
    $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
    if (-not $nodeCmd) {
        Write-Output 'Note: Antigravity plugin hooks and MCP require Node.js >= 22.19 on PATH (node was not found).'
        return
    }
    $nodeVer = (& $nodeCmd.Source -v 2>$null)
    if ($nodeVer -match '^v?([0-9]+)\.([0-9]+)') {
        $major = [int]$Matches[1]
        $minor = [int]$Matches[2]
        if ($major -lt 22 -or ($major -eq 22 -and $minor -lt 19)) {
            Write-Output "Note: Antigravity plugin requires Node.js >= 22.19 (found $nodeVer at $($nodeCmd.Source))."
        }
    } else {
        Write-Output "Note: could not parse Node.js version ('$nodeVer'); Antigravity plugin requires Node.js >= 22.19."
    }
    $inUserPath = $false
    foreach ($scopeName in @('Machine', 'User')) {
        $scopePath = [Environment]::GetEnvironmentVariable('Path', $scopeName)
        if (-not $scopePath) { continue }
        $nodeDir = Normalize-WinPathEntry (Split-Path -Path $nodeCmd.Source -Parent)
        foreach ($entry in ($scopePath -split ';')) {
            if ($entry -and (Normalize-WinPathEntry $entry) -ieq $nodeDir) {
                $inUserPath = $true
                break
            }
        }
    }
    if (-not $inUserPath) {
        Write-Output "Note: node ($($nodeCmd.Source)) is not in persistent Machine/User PATH. Antigravity IDE / App may require Node.js >= 22.19 in default Windows PATH."
    }
}

function Invoke-ClaudeJson {
    param(
        [string]$ClaudeExe,
        [string[]]$ClaudeArgs,
        [string]$WorkCwd
    )
    $pushed = $false
    if ($WorkCwd) {
        Push-Location -LiteralPath $WorkCwd
        $pushed = $true
    }
    try {
        $out = & $ClaudeExe @ClaudeArgs
        if ($LASTEXITCODE -ne 0) {
            throw "claude $($ClaudeArgs -join ' ') failed with exit code $LASTEXITCODE"
        }
        return ($out -join "`n")
    } finally {
        if ($pushed) { Pop-Location }
    }
}

function Test-ClaudeHasMarketplace {
    param([string]$JsonText)
    if ([string]::IsNullOrWhiteSpace($JsonText)) { return $false }
    $parsed = $JsonText | ConvertFrom-Json
    $items = if ($null -eq $parsed) { @() }
        elseif ($parsed.PSObject.Properties['marketplaces']) { @($parsed.marketplaces) }
        elseif ($parsed.PSObject.Properties['items']) { @($parsed.items) }
        else { @($parsed) }
    foreach ($item in $items) {
        if ($item -eq 'agent-snap') { return $true }
        if ($null -ne $item -and (
            ($item.PSObject.Properties['name'] -and $item.name -eq 'agent-snap') -or
            ($item.PSObject.Properties['id'] -and $item.id -eq 'agent-snap')
        )) {
            return $true
        }
    }
    return $false
}

function Test-ClaudeHasPlugin {
    param(
        [string]$JsonText,
        [string]$ExpectedScope,
        [string]$ExpectedProjectDir
    )
    if ([string]::IsNullOrWhiteSpace($JsonText)) { return $false }
    $parsed = $JsonText | ConvertFrom-Json
    $items = if ($null -eq $parsed) { @() }
        elseif ($parsed.PSObject.Properties['installed']) { @($parsed.installed) }
        elseif ($parsed.PSObject.Properties['plugins']) { @($parsed.plugins) }
        elseif ($parsed.PSObject.Properties['items']) { @($parsed.items) }
        else { @($parsed) }
    $normProj = Normalize-WinPathEntry $ExpectedProjectDir
    foreach ($item in $items) {
        if ($item -eq 'agent-snap@agent-snap') { return $true }
        if ($null -eq $item -or ($item -is [string])) { continue }
        $idMatch = (
            ($item.PSObject.Properties['id'] -and $item.id -eq 'agent-snap@agent-snap') -or
            ($item.PSObject.Properties['name'] -and $item.name -eq 'agent-snap@agent-snap') -or
            ($item.PSObject.Properties['plugin'] -and $item.plugin -eq 'agent-snap@agent-snap') -or
            ($item.PSObject.Properties['name'] -and $item.name -eq 'agent-snap' -and $item.PSObject.Properties['marketplace'] -and $item.marketplace -eq 'agent-snap')
        )
        if (-not $idMatch) { continue }
        if ($item.PSObject.Properties['scope'] -and $item.scope -and $item.scope -ne $ExpectedScope) { continue }
        $pp = $null
        if ($item.PSObject.Properties['projectPath'] -and $item.projectPath) { $pp = $item.projectPath }
        elseif ($item.PSObject.Properties['path'] -and $item.path) { $pp = $item.path }
        if ($ExpectedScope -eq 'project' -and $pp) {
            if ((Normalize-WinPathEntry $pp) -ine $normProj) { continue }
        }
        return $true
    }
    return $false
}

if (-not (Test-IsWindowsPlatform)) {
    throw 'scripts/install.ps1 is for Windows. Use scripts/install.sh on Linux and macOS.'
}

if ($PSBoundParameters.ContainsKey('Version')) {
    if ([string]::IsNullOrWhiteSpace($Version)) { throw '-Version requires a non-empty value.' }
} else {
    $Version = if ($env:AGENT_SNAP_VERSION) { $env:AGENT_SNAP_VERSION } else { 'latest' }
}

if ($PSBoundParameters.ContainsKey('BinDir')) {
    if ([string]::IsNullOrWhiteSpace($BinDir)) { throw '-BinDir requires a non-empty value.' }
} else {
    if ($env:AGENT_SNAP_INSTALL_DIR) {
        $BinDir = $env:AGENT_SNAP_INSTALL_DIR
    } elseif ($env:LOCALAPPDATA) {
        $BinDir = Join-Path $env:LOCALAPPDATA 'agent-snap\bin'
    } else {
        throw 'LOCALAPPDATA is not set; pass -BinDir <path>.'
    }
}
$BinDir = $BinDir.TrimEnd('\', '/')

if ($PSBoundParameters.ContainsKey('Harness')) {
    if ([string]::IsNullOrWhiteSpace($Harness)) { throw '-Harness requires a non-empty value.' }
} else {
    $Harness = if ($env:AGENT_SNAP_HARNESSES) { $env:AGENT_SNAP_HARNESSES } else { 'auto' }
}

if ($Scope -ne 'global' -and $Scope -ne 'project') {
    throw "Invalid -Scope '$Scope' (expected global or project)."
}

$projectExplicit = $PSBoundParameters.ContainsKey('ProjectDir')
if ($projectExplicit) {
    if ([string]::IsNullOrWhiteSpace($ProjectDir)) { throw '-ProjectDir requires a non-empty value.' }
} else {
    $ProjectDir = (Get-Location).Path
}
if ($Scope -eq 'project' -or $projectExplicit) {
    if (-not (Test-Path -LiteralPath $ProjectDir -PathType Container)) {
        throw "Project directory not found: $ProjectDir"
    }
    $ProjectDir = (Resolve-Path -LiteralPath $ProjectDir).Path
}

if ($PSBoundParameters.ContainsKey('FromDir')) {
    if ([string]::IsNullOrWhiteSpace($FromDir)) { throw '-FromDir requires a non-empty value.' }
} else {
    $FromDir = $env:AGENT_SNAP_RELEASE_DIR
}
if ($FromDir) {
    if (-not (Test-Path -LiteralPath $FromDir -PathType Container)) {
        throw "Release directory not found: $FromDir"
    }
    $FromDir = (Resolve-Path -LiteralPath $FromDir).Path
}

if (-not (Test-ValidRepo $Repo)) {
    throw "Invalid -Repo '$Repo' (expected owner/repo)."
}

$versionPinned = $false
$targetVersion = $null
if ($Version -ne 'latest') {
    $stripped = if ($Version.StartsWith('v')) { $Version.Substring(1) } else { $Version }
    if (-not (Test-ValidSemver $stripped)) {
        throw "Invalid -Version '$Version' (expected X.Y.Z... or latest)."
    }
    $versionPinned = $true
    $targetVersion = $stripped
}

$parsedHarness = Parse-HarnessSpec -Spec $Harness
$arch = Get-TargetArch

if (-not $targetVersion) {
    if ($FromDir) {
        $targetVersion = Resolve-VersionFromDir -ReleaseDir $FromDir -TargetArch $arch
    } else {
        $targetVersion = Resolve-LatestVersionRemote -Repository $Repo
    }
}

$selected = switch ($parsedHarness.Mode) {
    'auto' { Detect-Harnesses -CurrentScope $Scope -CurrentProjectDir $ProjectDir }
    'all'  { @{ Antigravity = $true; ClaudeCode = $true; OpenCode = $true; Pi = $true } }
    'none' { @{ Antigravity = $false; ClaudeCode = $false; OpenCode = $false; Pi = $false } }
    'list' { $parsedHarness }
}

$workDir = $null
$sumsReady = $false

try {
    if (-not $DryRun) {
        $workDir = Join-Path ([System.IO.Path]::GetTempPath()) ("agent-snap-install-" + [Guid]::NewGuid().ToString('N'))
        New-Item -ItemType Directory -Force -Path $workDir | Out-Null
    }

    $binAsset = "agent-snap_${targetVersion}_windows_${arch}.exe"
    $targetExe = Join-Path $BinDir 'agent-snap.exe'
    if ($DryRun) {
        Write-Output "[dry-run] Would fetch and verify $binAsset against SHA256SUMS"
        Write-Output "[dry-run] Would atomically install agent-snap ($targetVersion) -> $targetExe"
    } else {
        $sumsPath = Join-Path $workDir 'SHA256SUMS'
        Fetch-ReleaseAsset -AssetName 'SHA256SUMS' -DestPath $sumsPath -ReleaseDir $FromDir -Repository $Repo -ResolvedVersion $targetVersion
        $sumsReady = $true
        $binTmp = Join-Path $workDir $binAsset
        Fetch-ReleaseAsset -AssetName $binAsset -DestPath $binTmp -ReleaseDir $FromDir -Repository $Repo -ResolvedVersion $targetVersion
        Assert-Sha256Match -AssetName $binAsset -FilePath $binTmp -SumsPath $sumsPath

        New-Item -ItemType Directory -Force -Path $BinDir | Out-Null
        $stageExe = Join-Path $BinDir (".agent-snap.tmp." + [Guid]::NewGuid().ToString('N') + ".exe")
        try {
            Copy-Item -LiteralPath $binTmp -Destination $stageExe -Force
            Move-Item -LiteralPath $stageExe -Destination $targetExe -Force
        } catch {
            throw "Failed to install binary at ${targetExe} (ensure no running agent-snap process holds the executable lock): $_"
        } finally {
            if (Test-Path -LiteralPath $stageExe) {
                Remove-Item -LiteralPath $stageExe -Force -ErrorAction SilentlyContinue
            }
        }
        Write-Output "Installed agent-snap $targetVersion -> $targetExe"
    }

    Ensure-UserPathContains -DirPath $BinDir -IsDryRun ([bool]$DryRun)

    $selectedAny = $false

    if ($selected.Antigravity) {
        $selectedAny = $true
        $agyZipAsset = "agent-snap-agy_${targetVersion}.zip"
        $agyExe = Find-AgyCommand
        if ($DryRun) {
            Write-Output "[dry-run] Would fetch, verify, and extract $agyZipAsset"
            if ($Scope -eq 'global') {
                if ($agyExe) {
                    Write-Output "[dry-run] Would run: $agyExe plugin install <extracted-agy-plugin>"
                } else {
                    $fallbackDest = Join-Path $env:USERPROFILE '.gemini\config\plugins\agent-snap'
                    Write-Output "[dry-run] Would atomically install Antigravity plugin -> $fallbackDest"
                }
            } else {
                $projDest = Join-Path $ProjectDir '.agents\plugins\agent-snap'
                Write-Output "[dry-run] Would atomically install Antigravity plugin -> $projDest"
            }
            Check-NodeForAntigravity
        } else {
            $sumsPath = Join-Path $workDir 'SHA256SUMS'
            if (-not $sumsReady) {
                Fetch-ReleaseAsset -AssetName 'SHA256SUMS' -DestPath $sumsPath -ReleaseDir $FromDir -Repository $Repo -ResolvedVersion $targetVersion
                $sumsReady = $true
            }
            $zipPath = Join-Path $workDir $agyZipAsset
            Fetch-ReleaseAsset -AssetName $agyZipAsset -DestPath $zipPath -ReleaseDir $FromDir -Repository $Repo -ResolvedVersion $targetVersion
            Assert-Sha256Match -AssetName $agyZipAsset -FilePath $zipPath -SumsPath $sumsPath

            $extractDir = Join-Path $workDir 'agy-extract'
            if (Test-Path -LiteralPath $extractDir) {
                Remove-Item -LiteralPath $extractDir -Recurse -Force
            }
            Add-Type -AssemblyName System.IO.Compression.FileSystem
            [System.IO.Compression.ZipFile]::ExtractToDirectory($zipPath, $extractDir)

            $agySrc = $null
            if (Test-Path -LiteralPath (Join-Path $extractDir 'plugin.json') -PathType Leaf) {
                $agySrc = $extractDir
            } else {
                $hits = @(Get-ChildItem -LiteralPath $extractDir -Directory | Where-Object { Test-Path -LiteralPath (Join-Path $_.FullName 'plugin.json') -PathType Leaf })
                if ($hits.Length -ne 1) {
                    throw "Extracted $agyZipAsset does not contain plugin.json"
                }
                $agySrc = $hits[0].FullName
            }

            if ($Scope -eq 'global') {
                if ($agyExe) {
                    & $agyExe plugin install $agySrc
                    if ($LASTEXITCODE -ne 0) {
                        throw "agy plugin install failed with exit code $LASTEXITCODE"
                    }
                    Write-Output "Installed/updated Antigravity plugin via $agyExe"
                } else {
                    if (-not $env:USERPROFILE) { throw 'USERPROFILE is not set; cannot resolve .gemini\config\plugins\agent-snap' }
                    $dest = Join-Path $env:USERPROFILE '.gemini\config\plugins\agent-snap'
                    Install-DirectoryAtomic -SourceDir $agySrc -DestDir $dest
                    Write-Output "Installed/updated Antigravity plugin -> $dest"
                }
            } else {
                $dest = Join-Path $ProjectDir '.agents\plugins\agent-snap'
                Install-DirectoryAtomic -SourceDir $agySrc -DestDir $dest
                Write-Output "Installed/updated Antigravity plugin -> $dest"
            }

            Check-NodeForAntigravity
        }
    }

    if ($selected.ClaudeCode) {
        $selectedAny = $true
        $claudeExe = Find-ClaudeCommand
        $claudeScope = if ($Scope -eq 'project') { 'project' } else { 'user' }
        if ($DryRun) {
            if (-not $claudeExe) {
                Write-Warning 'claude CLI not found on PATH or %USERPROFILE%\.local\bin (real run would fail)'
            }
            Write-Output "[dry-run] Would ensure Claude Code marketplace ($Repo) and install/update agent-snap@agent-snap (scope: $claudeScope)"
        } else {
            if (-not $claudeExe) {
                throw 'claude CLI not found on PATH or %USERPROFILE%\.local\bin'
            }
            $mktOut = Invoke-ClaudeJson -ClaudeExe $claudeExe -ClaudeArgs @('plugin', 'marketplace', 'list', '--json') -WorkCwd $null
            if (Test-ClaudeHasMarketplace -JsonText $mktOut) {
                & $claudeExe plugin marketplace update agent-snap
            } else {
                & $claudeExe plugin marketplace add $Repo
            }
            if ($LASTEXITCODE -ne 0) {
                throw "claude plugin marketplace command failed with exit code $LASTEXITCODE"
            }

            $listCwd = if ($Scope -eq 'project') { $ProjectDir } else { $null }
            $plgOut = Invoke-ClaudeJson -ClaudeExe $claudeExe -ClaudeArgs @('plugin', 'list', '--json') -WorkCwd $listCwd
            $action = if (Test-ClaudeHasPlugin -JsonText $plgOut -ExpectedScope $claudeScope -ExpectedProjectDir $ProjectDir) { 'update' } else { 'install' }
            $pushed = $false
            if ($Scope -eq 'project') {
                Push-Location -LiteralPath $ProjectDir
                $pushed = $true
            }
            try {
                & $claudeExe plugin $action agent-snap@agent-snap -s $claudeScope
                if ($LASTEXITCODE -ne 0) {
                    throw "claude plugin $action failed with exit code $LASTEXITCODE"
                }
            } finally {
                if ($pushed) { Pop-Location }
            }
            Write-Output "Installed/updated Claude Code plugin (scope: $claudeScope)"
        }
    }

    if ($selected.OpenCode) {
        $selectedAny = $true
        $ocDir = if ($Scope -eq 'global') {
            if (-not $env:USERPROFILE) { throw 'USERPROFILE is not set; cannot resolve .config\opencode' }
            Join-Path $env:USERPROFILE '.config\opencode'
        } else {
            $ProjectDir
        }
        $ocJson = Join-Path $ocDir 'opencode.json'
        $ocJsonc = Join-Path $ocDir 'opencode.jsonc'
        $ocFile = if (Test-Path -LiteralPath $ocJson -PathType Leaf) { $ocJson }
            elseif (Test-Path -LiteralPath $ocJsonc -PathType Leaf) { $ocJsonc }
            else { $ocJson }
        $ocEntry = if ($versionPinned) { "@agent-snap/opencode@$targetVersion" } else { '@agent-snap/opencode' }

        $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
        if (-not $nodeCmd) {
            if ($DryRun) {
                Write-Warning 'node not found on PATH (real run requires node to update OpenCode config)'
                Write-Output "[dry-run] Would update OpenCode config -> $ocFile (entry: $ocEntry)"
            } else {
                throw 'node is required to update OpenCode configuration.'
            }
        } else {
            if (-not $workDir) {
                $workDir = Join-Path ([System.IO.Path]::GetTempPath()) ("agent-snap-install-" + [Guid]::NewGuid().ToString('N'))
                New-Item -ItemType Directory -Force -Path $workDir | Out-Null
            }
            $ocHelper = Join-Path $workDir 'update-opencode.mjs'
            $ocScript = @'
import fs from "node:fs";
import path from "node:path";

const filePath = process.env.OC_FILE;
const entry = process.env.OC_ENTRY;
const dryRun = process.env.OC_DRY_RUN === "1";

let config = {};
if (fs.existsSync(filePath)) {
  const raw = fs.readFileSync(filePath, "utf8");
  if (raw.trim() !== "") {
    try {
      config = JSON.parse(raw);
    } catch {
      console.error(`Error: cannot safely update ${filePath} because it is not strict JSON (comments or trailing commas cannot be preserved by JSON.parse).`);
      console.error(`Add "${entry}" manually under "plugins" (OpenCode 2.x) or "plugin" (OpenCode 1.x):`);
      console.error(`  { "plugins": ["${entry}"] }`);
      process.exit(1);
    }
  }
}

if (config === null || typeof config !== "object" || Array.isArray(config)) {
  console.error(`Error: ${filePath} must contain a JSON object at top level.`);
  process.exit(1);
}

const key = Object.prototype.hasOwnProperty.call(config, "plugins")
  ? "plugins"
  : Object.prototype.hasOwnProperty.call(config, "plugin")
    ? "plugin"
    : "plugins";

const current = config[key] === undefined ? [] : config[key];
if (!Array.isArray(current)) {
  console.error(`Error: "${key}" in ${filePath} must be an array.`);
  process.exit(1);
}

const updated = [];
let replaced = false;
for (const item of current) {
  if (item === "@agent-snap/opencode" || (typeof item === "string" && item.startsWith("@agent-snap/opencode@"))) {
    if (!replaced) {
      updated.push(entry);
      replaced = true;
    }
  } else {
    updated.push(item);
  }
}
if (!replaced) {
  updated.push(entry);
}
config[key] = updated;

if (dryRun) {
  console.log(`[dry-run] Would update OpenCode config ${filePath} (key: ${key}, entry: ${entry})`);
  process.exit(0);
}

const dir = path.dirname(filePath);
fs.mkdirSync(dir, { recursive: true });
const tmpPath = path.join(dir, `.opencode.tmp.${process.pid}.${Date.now()}`);
try {
  fs.writeFileSync(tmpPath, JSON.stringify(config, null, 2) + "\n", "utf8");
  fs.renameSync(tmpPath, filePath);
} catch (err) {
  try { fs.rmSync(tmpPath, { force: true }); } catch {}
  throw err;
}
console.log(`Updated OpenCode config -> ${filePath} (${key}: ${entry})`);
'@
            [System.IO.File]::WriteAllText($ocHelper, $ocScript, (New-Object System.Text.UTF8Encoding($false)))

            $prevOcFile = $env:OC_FILE
            $prevOcEntry = $env:OC_ENTRY
            $prevOcDry = $env:OC_DRY_RUN
            try {
                $env:OC_FILE = $ocFile
                $env:OC_ENTRY = $ocEntry
                $env:OC_DRY_RUN = if ($DryRun) { '1' } else { '0' }
                & $nodeCmd.Source $ocHelper
                if ($LASTEXITCODE -ne 0) {
                    throw "Failed to update OpenCode config $ocFile"
                }
            } finally {
                $env:OC_FILE = $prevOcFile
                $env:OC_ENTRY = $prevOcEntry
                $env:OC_DRY_RUN = $prevOcDry
            }
        }
    }

    if ($selected.Pi) {
        $selectedAny = $true
        $piCmd = Get-Command pi -ErrorAction SilentlyContinue
        $piSpec = if ($versionPinned) { "npm:@agent-snap/pi@$targetVersion" } else { 'npm:@agent-snap/pi' }
        if ($DryRun) {
            if (-not $piCmd) {
                Write-Warning 'pi CLI not found on PATH (real run would fail)'
            }
            if ($Scope -eq 'project') {
                Write-Output "[dry-run] Would ensure $piSpec in $ProjectDir (project scope)"
            } else {
                Write-Output "[dry-run] Would ensure $piSpec (global scope)"
            }
        } else {
            if (-not $piCmd) {
                throw 'pi CLI not found on PATH.'
            }
            $piPattern = '(^|[\s"''])(npm:)?@agent-snap/pi(@[^\s"'',]+)?($|[\s"'',])'
            if ($Scope -eq 'project') {
                $installed = $false
                $settingsPath = Join-Path $ProjectDir '.pi\settings.json'
                if (Test-Path -LiteralPath $settingsPath -PathType Leaf) {
                    try {
                        $rawSettings = Get-Content -LiteralPath $settingsPath -Raw
                        if (-not [string]::IsNullOrWhiteSpace($rawSettings)) {
                            $parsed = $rawSettings | ConvertFrom-Json
                            if ($null -ne $parsed -and $parsed.PSObject.Properties['packages'] -and ($parsed.packages -is [System.Array])) {
                                foreach ($pkg in @($parsed.packages)) {
                                    $spec = $null
                                    if ($pkg -is [string]) {
                                        $spec = $pkg
                                    } elseif ($null -ne $pkg -and $pkg.PSObject.Properties['source'] -and ($pkg.source -is [string])) {
                                        $spec = $pkg.source
                                    }
                                    if ($null -ne $spec -and ($spec.Trim() -match '^(npm:)?@agent-snap/pi(@.+)?$')) {
                                        $installed = $true
                                        break
                                    }
                                }
                            }
                        }
                    } catch {
                        $installed = $false
                    }
                } else {
                    Push-Location -LiteralPath $ProjectDir
                    try {
                        $listLines = & $piCmd.Source list
                        if ($LASTEXITCODE -ne 0) { throw "pi list failed with exit code $LASTEXITCODE" }
                        $inProj = $false
                        foreach ($line in $listLines) {
                            if ($line -match 'Project packages:') { $inProj = $true; continue }
                            if ($line -match 'User packages:') { $inProj = $false; continue }
                            if ($inProj -and ($line -match $piPattern)) { $installed = $true; break }
                        }
                    } finally {
                        Pop-Location
                    }
                }
                Push-Location -LiteralPath $ProjectDir
                try {
                    if ($installed -and -not $versionPinned) {
                        & $piCmd.Source update npm:@agent-snap/pi
                    } else {
                        & $piCmd.Source install $piSpec -l
                    }
                    if ($LASTEXITCODE -ne 0) {
                        throw "pi command failed with exit code $LASTEXITCODE"
                    }
                } finally {
                    Pop-Location
                }
                Write-Output "Installed/updated Pi extension ($piSpec, scope: project)"
            } else {
                $listText = (& $piCmd.Source list) -join "`n"
                if ($LASTEXITCODE -ne 0) { throw "pi list failed with exit code $LASTEXITCODE" }
                if (($listText -match $piPattern) -and -not $versionPinned) {
                    & $piCmd.Source update npm:@agent-snap/pi
                } else {
                    & $piCmd.Source install $piSpec
                }
                if ($LASTEXITCODE -ne 0) {
                    throw "pi command failed with exit code $LASTEXITCODE"
                }
                Write-Output "Installed/updated Pi extension ($piSpec, scope: global)"
            }
        }
    }

    if ($parsedHarness.Mode -eq 'auto' -and -not $selectedAny) {
        Write-Output 'No supported harnesses detected; installed/updated agent-snap binary only.'
    }
} finally {
    if ($workDir -and (Test-Path -LiteralPath $workDir)) {
        Remove-Item -LiteralPath $workDir -Recurse -Force -ErrorAction SilentlyContinue
    }
}
