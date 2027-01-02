# collect-mcp-processes.ps1 - read-only Windows process/memory snapshot for AnySearch MCP.
#
# Measures the AnySearch MCP process tree and memory footprint on a Windows host.
# Classifies cmd.exe wrappers, ans.cjs mcp entries, legacy ans-mcp.cjs children,
# daemons, bridges, standalone probes, plugin server, hooks, context-mode, 1mcp,
# and Capy. Reports private memory (primary) and working set (auxiliary) per
# category and per jam.
#
# Only writes the -OutJson path supplied by the caller. For process_records it
# copies ans.db (plus -wal/-shm) to a temp directory, opens the copy read-only,
# and removes the copy afterwards. It does not kill processes, change config,
# write SQLite, or make network calls.
#
# Usage:
#   powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts\collect-mcp-processes.ps1
#   powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts\collect-mcp-processes.ps1 -OutJson C:\path\snapshot.json
#   powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts\collect-mcp-processes.ps1 -Json
#   powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts\collect-mcp-processes.ps1 -Samples 3 -IntervalMs 1000 -OutJson C:\path\snapshot.json
#   powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts\collect-mcp-processes.ps1 -N 88 -OutJson C:\path\snapshot.json
#
# Options:
#   -OutJson <path>    Write the full JSON snapshot (UTF-8, no BOM) and print a human summary.
#   -Json              Print only the full JSON snapshot to stdout.
#   -Samples <int>     Number of snapshots (default 1). >1 adds samples + median/min/max.
#   -IntervalMs <int>  Delay between samples in ms (default 1000; used when -Samples > 1).
#   -N <int>           Override the jam count N (default: derived from processes; use for
#                      shared-child hosts or when process count does not equal jam count).
#   -Help, -?          Print usage and exit 0.
#
# Exit codes: 0 ok (or -Help); 2 bad arguments, not Windows, or unsafe -OutJson path;
# 1 runtime failure.
#
# Manual Windows acceptance only: this script is not run in CI. Evidence belongs
# in docs/eval/ per docs/agents/eval-evidence.md.
#
# Design: one Win32_Process query for node.exe/cmd.exe/Capy.exe plus one 1mcp query
# and cached parent lookups keeps the snapshot fast on hosts with many node
# processes. Private memory (PrivatePageCount) is the primary metric; working set
# (WorkingSetSize) is auxiliary because Windows trims idle working sets.

$ErrorActionPreference = 'Stop'

if ([System.Environment]::OSVersion.Platform -ne [System.PlatformID]::Win32NT) {
  [Console]::Error.WriteLine('collect-mcp-processes: Windows only (Win32_Process / CIM required)')
  exit 2
}

$script:ScriptDir = $PSScriptRoot
if ([string]::IsNullOrEmpty($script:ScriptDir) -and $MyInvocation.MyCommand.Path) {
  $script:ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
}

$script:Usage = @'
collect-mcp-processes.ps1 - read-only AnySearch MCP process/memory snapshot (Windows PowerShell 5.1+)

Usage:
  powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts\collect-mcp-processes.ps1 [options]

Options:
  -OutJson <path>     Write the full JSON snapshot to <path> (UTF-8, no BOM) and print a human summary.
  -Json               Print only the full JSON snapshot to stdout.
  -Samples <int>      Number of snapshots to take (default 1). When > 1, output has samples + median/min/max.
  -IntervalMs <int>   Delay between samples in milliseconds (default 1000; used when -Samples > 1).
  -N <int>            Override the jam count N (default: derived from processes; use for shared-child
                      hosts or when process count does not equal jam count).
  -Help, -?           Show this usage and exit 0.

Exit codes:
  0  success (or -Help)
  2  bad arguments, unsupported host (not Windows), or unsafe -OutJson path
  1  runtime failure

Read-only:
  Only writes the -OutJson path. For process_records it copies ans.db to a temp
  directory, opens the copy read-only, and removes it afterwards. It does not kill
  processes, change configuration, write SQLite, or make network calls.
'@

function Write-StdoutUtf8([string]$Text) {
  $bytes = (New-Object System.Text.UTF8Encoding($false)).GetBytes($Text + "`n")
  $stdout = [Console]::OpenStandardOutput()
  $stdout.Write($bytes, 0, $bytes.Length)
  $stdout.Flush()
}

function Fail-Usage([string]$Message) {
  [Console]::Error.WriteLine('collect-mcp-processes: ' + $Message)
  [Console]::Error.WriteLine('')
  [Console]::Error.WriteLine($script:Usage)
  exit 2
}

$script:KnownOptions = @('-outjson', '-json', '-samples', '-intervalms', '-n', '-help', '--help', '-h', '-?', '/?')

function Test-KnownOption([string]$Value) {
  $v = ([string]$Value).ToLowerInvariant()
  return ($script:KnownOptions -contains $v)
}

function Test-MissingValue([string]$Value) {
  if ([string]::IsNullOrWhiteSpace($Value)) { return $true }
  if (Test-KnownOption $Value) { return $true }
  if ($Value.StartsWith('-') -and $Value -notmatch '^-\d+(\.\d+)?$') { return $true }
  return $false
}

function Resolve-FinalPath([string]$Path) {
  $current = [System.IO.Path]::GetFullPath($Path)
  for ($depth = 0; $depth -lt 10; $depth++) {
    $root = [System.IO.Path]::GetPathRoot($current)
    $parts = @($current.Substring($root.Length) -split '[\\/]' | Where-Object { $_ -ne '' })
    $built = $root
    $changed = $false
    foreach ($part in $parts) {
      $next = Join-Path $built $part
      if (Test-Path -LiteralPath $next) {
        try {
          $item = Get-Item -LiteralPath $next -Force -ErrorAction Stop
          if ($item.PSObject.Properties['LinkType'] -and $item.LinkType -and $item.PSObject.Properties['Target'] -and $item.Target) {
            $target = [string]@($item.Target)[0]
            if (-not [System.IO.Path]::IsPathRooted($target)) { $target = Join-Path $built $target }
            $target = [System.IO.Path]::GetFullPath($target)
            if (-not (Test-Path -LiteralPath $target)) { throw ('cannot resolve reparse point ' + $next + ' -> ' + $target) }
            $built = $target
            $changed = $true
            continue
          }
        } catch {
          throw ('cannot resolve ' + $next + ': ' + $_.Exception.Message)
        }
      } else {
        try {
          $attrs = [System.IO.File]::GetAttributes($next)
          if (($attrs -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
            throw ('cannot resolve reparse point ' + $next)
          }
        } catch {
          $ex = $_.Exception
          if ($ex -is [System.Management.Automation.MethodInvocationException] -and $ex.InnerException) { $ex = $ex.InnerException }
          if ($ex -isnot [System.IO.FileNotFoundException] -and $ex -isnot [System.IO.DirectoryNotFoundException]) { throw }
        }
      }
      $built = $next
    }
    $current = [System.IO.Path]::GetFullPath($built)
    if (-not $changed) { return $current }
  }
  throw ('too many symlink/junction redirects while resolving ' + $Path)
}

$OutJson = $null
$JsonOnly = $false
$Samples = 1
$IntervalMs = 1000
$NOverride = $null

$helpRequested = $false
$jsonRequested = $false
foreach ($a in $args) {
  $al = ([string]$a).ToLowerInvariant()
  if ($al -eq '-help' -or $al -eq '--help' -or $al -eq '-h' -or $al -eq '-?' -or $al -eq '/?') { $helpRequested = $true }
  if ($al -eq '-json') { $jsonRequested = $true }
}
if ($helpRequested) {
  if ($jsonRequested) { [Console]::Error.WriteLine($script:Usage) }
  else { Write-StdoutUtf8 $script:Usage }
  exit 0
}

$i = 0
while ($i -lt $args.Count) {
  $raw = [string]$args[$i]
  $arg = $raw.ToLowerInvariant()
  switch ($arg) {
    '-outjson' {
      if ($i + 1 -ge $args.Count) { Fail-Usage 'missing value for -OutJson' }
      $next = [string]$args[$i + 1]
      if ([string]::IsNullOrWhiteSpace($next) -or (Test-KnownOption $next)) { Fail-Usage 'missing value for -OutJson' }
      $OutJson = $next
      $i += 2
    }
    '-json' {
      $JsonOnly = $true
      $i += 1
    }
    '-samples' {
      if ($i + 1 -ge $args.Count -or (Test-MissingValue ([string]$args[$i + 1]))) { Fail-Usage 'missing value for -Samples' }
      $parsed = 0
      if (-not [int]::TryParse([string]$args[$i + 1], [ref]$parsed)) {
        Fail-Usage ('invalid integer for -Samples: ' + [string]$args[$i + 1])
      }
      if ($parsed -lt 1) { Fail-Usage ('-Samples must be >= 1 (got ' + $parsed + ')') }
      $Samples = $parsed
      $i += 2
    }
    '-intervalms' {
      if ($i + 1 -ge $args.Count -or (Test-MissingValue ([string]$args[$i + 1]))) { Fail-Usage 'missing value for -IntervalMs' }
      $parsed = 0
      if (-not [int]::TryParse([string]$args[$i + 1], [ref]$parsed)) {
        Fail-Usage ('invalid integer for -IntervalMs: ' + [string]$args[$i + 1])
      }
      if ($parsed -lt 0) { Fail-Usage ('-IntervalMs must be >= 0 (got ' + $parsed + ')') }
      $IntervalMs = $parsed
      $i += 2
    }
    '-n' {
      if ($i + 1 -ge $args.Count -or (Test-MissingValue ([string]$args[$i + 1]))) { Fail-Usage 'missing value for -N' }
      $parsed = 0
      if (-not [int]::TryParse([string]$args[$i + 1], [ref]$parsed)) {
        Fail-Usage ('invalid integer for -N: ' + [string]$args[$i + 1])
      }
      if ($parsed -lt 1) { Fail-Usage ('-N must be >= 1 (got ' + $parsed + ')') }
      $NOverride = $parsed
      $i += 2
    }
    default { Fail-Usage ('unknown argument: ' + $raw) }
  }
}

$homeDir = if ($env:USERPROFILE) { $env:USERPROFILE } else { $HOME }
if ([string]::IsNullOrEmpty($homeDir)) { Fail-Usage 'cannot resolve the user home directory' }
$ansDir = Join-Path $homeDir '.ans'

if ($null -ne $OutJson) {
  try {
    $OutJson = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($OutJson)
    $OutJson = Resolve-FinalPath $OutJson
  } catch {
    Fail-Usage ('invalid -OutJson path: ' + $_.Exception.Message)
  }
  try { $ansDirFull = Resolve-FinalPath $ansDir } catch { Fail-Usage ('invalid ~/.ans path: ' + $_.Exception.Message) }
  $ansPrefix = $ansDirFull.TrimEnd('\') + '\'
  if ($OutJson.Equals($ansDirFull, [System.StringComparison]::OrdinalIgnoreCase) -or
      $OutJson.StartsWith($ansPrefix, [System.StringComparison]::OrdinalIgnoreCase)) {
    Fail-Usage ('refusing to write inside ~/.ans (read-only guarantee): ' + $OutJson)
  }
  if (Test-Path -LiteralPath $OutJson -PathType Container) {
    Fail-Usage ('-OutJson points to a directory: ' + $OutJson)
  }
  $outParent = Split-Path -Parent $OutJson
  if ([string]::IsNullOrEmpty($outParent) -or -not (Test-Path -LiteralPath $outParent -PathType Container)) {
    Fail-Usage ('-OutJson parent directory does not exist: ' + $outParent)
  }
}

$script:CategoryNames = @(
  'cmdWrappers',
  'daemonCmdWrappers',
  'ansCjsMcp',
  'ansCjsMcpWithChild',
  'ansCjsMcpInProcess',
  'ansMcpPaired',
  'mcpEntry',
  'mcpDaemon',
  'mcpBridge',
  'mcpHttpStandalone',
  'ansMcpStandalone',
  'pluginServer',
  'hooks',
  'contextMode',
  'oneMcp',
  'nodeAll',
  'capy'
)

$script:StaticMetadata = $null
$script:Warnings = @()

function ConvertTo-MB([object]$Bytes) {
  if ($null -eq $Bytes) { return $null }
  return [math]::Round([double]$Bytes / 1MB, 1)
}

function ConvertTo-WinArg([string]$Value) {
  # Only quote when whitespace or a quote is present; trailing backslashes are doubled before the closing quote.
  $v = [string]$Value
  if ($v -notmatch '[\s"]') { return $v }
  $escaped = $v -replace '(\\*)"', '$1$1\"'
  $escaped = $escaped -replace '(\\+)$', '$1$1'
  return '"' + $escaped + '"'
}

function Add-ProcStats($Stats, [string]$Category, $Proc) {
  $s = $Stats[$Category]
  $s.count += 1
  $s.ws += [double]$Proc.WorkingSetSize
  $s.priv += [double]$Proc.PrivatePageCount
}

function Get-CategorySummary($Stats, [string]$Category) {
  $s = $Stats[$Category]
  $count = [int]$s.count
  $wsMB = [math]::Round([double]$s.ws / 1MB, 1)
  $privMB = [math]::Round([double]$s.priv / 1MB, 1)
  $avgWs = if ($count -gt 0) { [math]::Round(([double]$s.ws / $count) / 1MB, 1) } else { 0 }
  $avgPriv = if ($count -gt 0) { [math]::Round(([double]$s.priv / $count) / 1MB, 1) } else { 0 }
  return [pscustomobject]@{
    count = $count
    wsMB = $wsMB
    privMB = $privMB
    avgWsMB = $avgWs
    avgPrivMB = $avgPriv
  }
}

function Get-ExcludedSummary($Stats, [string]$Category) {
  $s = $Stats[$Category]
  return [pscustomobject]@{
    count = [int]$s.count
    privateMB = [math]::Round([double]$s.priv / 1MB, 1)
    workingSetMB = [math]::Round([double]$s.ws / 1MB, 1)
  }
}

function PerJamMB([double]$Bytes, [int]$N) {
  if ($N -le 0) { return $null }
  return [math]::Round(($Bytes / $N) / 1MB, 1)
}

function ConvertTo-CountOrDecimal([double]$Value) {
  if ($Value -eq [math]::Floor($Value)) { return [int]$Value }
  return [math]::Round($Value, 1)
}

function Test-PidAlive($TargetPid) {
  if ($null -eq $TargetPid) { return $null }
  $p = 0
  if (-not [int]::TryParse([string]$TargetPid, [ref]$p)) { return $null }
  if ($p -le 0) { return $false }
  try {
    $proc = Get-Process -Id $p -ErrorAction SilentlyContinue
    return [bool]$proc
  } catch {
    return $false
  }
}

function Test-Flag([string]$CommandLine, [string]$Flag) {
  if ([string]::IsNullOrEmpty($CommandLine)) { return $false }
  return ($CommandLine -match ('(?i)' + [regex]::Escape($Flag) + '(\s|$|")'))
}

function Test-HttpFlag([string]$CommandLine) {
  if ([string]::IsNullOrEmpty($CommandLine)) { return $false }
  if ($CommandLine -match '(?i)--transport(\s+|=)http(\s|$|")') { return $true }
  return $false
}

function Test-AnsCjsMcpCommandLine([string]$CommandLine) {
  if ([string]::IsNullOrEmpty($CommandLine)) { return $false }
  return ($CommandLine -match '(?i)(?:^|[\s"\\/])ans\.cjs"?\s+mcp(?:\s|"|$)')
}

# Design: match only known AnySearch layouts (a generic mcp/dist/index.js would count other packages' processes).
function Test-AnsMcpCommandLine([string]$CommandLine) {
  if ([string]::IsNullOrEmpty($CommandLine)) { return $false }
  return ($CommandLine -match '(?i)(?:^|[\s"\\/])(?:ans-mcp(?:\.cmd|\.cjs)?|@anysearch-cli[\\/](?:cli[\\/])?mcp[\\/]dist[\\/]index\.js|apps[\\/](?:cli[\\/])?mcp[\\/](?:dist[\\/]index\.js|src[\\/]index\.ts))(?=["\s]|$)')
}

function Test-AnsCmdMcpCommandLine([string]$CommandLine) {
  if ([string]::IsNullOrEmpty($CommandLine)) { return $false }
  return ($CommandLine -match '(?i)(?:^|[\s"\\/])ans\.cmd"?\s+mcp(?:\s|"|$)')
}

function Test-OneMcpProcess($Proc) {
  if ($null -eq $Proc) { return $false }
  $name = [string]$Proc.Name
  if ($name -match '(?i)^1mcp(?:[-.].*)?(?:\.exe)?$') { return $true }
  $cl = [string]$Proc.CommandLine
  if ([string]::IsNullOrEmpty($cl)) { return $false }
  return ($cl -match '(?i)(?:^|[\s"\\/])1mcp(?:[-.][^\s"\\/]*)?(?:\.exe)?(?=$|[\s"])')
}

function Test-CliRoot([string]$Root) {
  if ([string]::IsNullOrEmpty($Root)) { return $false }
  $pkg = Join-Path $Root 'package.json'
  if (-not (Test-Path -LiteralPath $pkg -PathType Leaf)) { return $false }
  try {
    $obj = Get-Content -LiteralPath $pkg -Raw -ErrorAction Stop | ConvertFrom-Json -ErrorAction Stop
    return ([string]$obj.name -eq '@anysearch-cli/cli')
  } catch {
    return $false
  }
}

function Test-BetterSqliteDir([string]$Dir) {
  if ([string]::IsNullOrEmpty($Dir)) { return $false }
  $pkg = Join-Path $Dir 'package.json'
  if (-not (Test-Path -LiteralPath $pkg -PathType Leaf)) { return $false }
  try {
    $obj = Get-Content -LiteralPath $pkg -Raw -ErrorAction Stop | ConvertFrom-Json -ErrorAction Stop
    if ([string]$obj.name -ne 'better-sqlite3') { return $false }
  } catch {
    return $false
  }
  try {
    $full = [System.IO.Path]::GetFullPath($Dir)
  } catch {
    return $false
  }
  return ($full -match '(?i)[\\/]node_modules[\\/]better-sqlite3$')
}

function Get-McpRole([string]$CommandLine) {
  if (Test-Flag $CommandLine '--bridge') { return 'bridge' }
  if (Test-Flag $CommandLine '--daemon') { return 'daemon' }
  if (Test-HttpFlag $CommandLine) { return 'http' }
  return 'plain'
}

function Test-KnownHost($ParentName, [string]$ParentCommandLine) {
  if (-not [string]::IsNullOrEmpty($ParentName) -and
      $ParentName -match '(?i)(capy|claude|codex|codebuddy|antigravity|dsh|electron)') {
    return $true
  }
  if (-not [string]::IsNullOrEmpty($ParentName) -and $ParentName -match '(?i)^node(\.exe)?$' -and
      -not [string]::IsNullOrEmpty($ParentCommandLine) -and
      $ParentCommandLine -match '(?i)(claude|codex|codebuddy|antigravity|dsh)') {
    return $true
  }
  return $false
}

function Get-ParentName([int]$Ppid, $ProcByPid, $ParentCache) {
  if ($ProcByPid.ContainsKey($Ppid)) {
    $p = $ProcByPid[$Ppid]
    return [pscustomobject]@{ name = $p.Name; proc = $p }
  }
  if ($ParentCache.ContainsKey($Ppid)) { return $ParentCache[$Ppid] }
  $info = [pscustomobject]@{ name = $null; proc = $null }
  try {
    $found = @(Get-CimInstance Win32_Process -Filter ('ProcessId=' + $Ppid) -ErrorAction Stop)
    if ($found.Count -gt 0 -and $null -ne $found[0]) {
      $p = $found[0]
      $info = [pscustomobject]@{ name = $p.Name; proc = $p }
    }
  } catch {
    $script:Warnings += ('parent lookup failed for pid ' + $Ppid + ': ' + $_.Exception.Message)
    return $info
  }
  $ParentCache[$Ppid] = $info
  return $info
}

function Test-KnownHostChain([int]$Ppid, $ProcByPid, $ParentCache) {
  $info = Get-ParentName $Ppid $ProcByPid $ParentCache
  if (-not $info) { return $false }
  $name = $info.name
  $cmd = if ($info.proc) { [string]$info.proc.CommandLine } else { $null }
  if (Test-KnownHost $name $cmd) { return $true }
  if ($name -match '(?i)^cmd(\.exe)?$' -and $info.proc) {
    $cmdLine = [string]$info.proc.CommandLine
    if ((Test-AnsMcpCommandLine $cmdLine) -or (Test-AnsCmdMcpCommandLine $cmdLine)) {
      $grand = Get-ParentName ([int]$info.proc.ParentProcessId) $ProcByPid $ParentCache
      if ($grand) {
        $grandCmd = if ($grand.proc) { [string]$grand.proc.CommandLine } else { $null }
        if (Test-KnownHost $grand.name $grandCmd) { return $true }
      }
    }
  }
  return $false
}

function Get-ProcessSummary($Proc, $ParentName, $Now) {
  $created = if ($Proc.CreationDate) { $Proc.CreationDate } else { $null }
  return [pscustomobject]@{
    pid = [int]$Proc.ProcessId
    ppid = [int]$Proc.ParentProcessId
    parentName = $ParentName
    created = if ($created) { $created.ToString('o') } else { $null }
    ageMinutes = if ($created) { [math]::Round(($Now - $created).TotalMinutes, 1) } else { $null }
    wsMB = ConvertTo-MB $Proc.WorkingSetSize
    privMB = ConvertTo-MB $Proc.PrivatePageCount
    cmd = $Proc.CommandLine
  }
}

function New-DirectEntryRow($Proc, [string]$Kind, $ParentName, $Now) {
  $created = if ($Proc.CreationDate) { $Proc.CreationDate } else { $null }
  return [pscustomobject]@{
    kind = $Kind
    cmdPid = $null
    nodePid = [int]$Proc.ProcessId
    ansCjsPid = $null
    ansMcpPid = $null
    parentName = $ParentName
    created = if ($created) { $created.ToString('o') } else { $null }
    ageMinutes = if ($created) { [math]::Round(($Now - $created).TotalMinutes, 1) } else { $null }
    cmdWsMB = $null
    cmdPrivMB = $null
    nodeWsMB = ConvertTo-MB $Proc.WorkingSetSize
    nodePrivMB = ConvertTo-MB $Proc.PrivatePageCount
    totalWsMB = ConvertTo-MB $Proc.WorkingSetSize
    totalPrivMB = ConvertTo-MB $Proc.PrivatePageCount
    cmd = $Proc.CommandLine
  }
}

function New-PidSet($Procs) {
  $set = @{}
  foreach ($p in @($Procs)) {
    if ($null -ne $p) { $set[[int]$p.ProcessId] = $true }
  }
  return $set
}

function New-ParentPidSet($Procs) {
  $set = @{}
  foreach ($p in @($Procs)) {
    if ($null -ne $p) { $set[[int]$p.ParentProcessId] = $true }
  }
  return $set
}

function New-DiscoveryResult($AnsDir) {
  return [pscustomobject]@{
    dir = Join-Path $AnsDir 'mcp'
    exists = $false
    files = @()
    error = $null
  }
}

function New-ServerResult {
  return [pscustomobject]@{ serverJson = $null; serverJsonPidAlive = $null; error = $null }
}

function Get-ProcessSummaryList($Procs, $Now, $ProcByPid, $ParentCache) {
  $items = @()
  foreach ($p in @($Procs | Sort-Object ProcessId)) {
    $parentInfo = Get-ParentName ([int]$p.ParentProcessId) $ProcByPid $ParentCache
    $parentName = if ($parentInfo) { $parentInfo.name } else { $null }
    $items += Get-ProcessSummary $p $parentName $Now
  }
  return @($items)
}

function Add-UniquePath($List, $Seen, [string]$Path) {
  if ([string]::IsNullOrEmpty($Path)) { return }
  $key = $Path.ToLowerInvariant()
  if (-not $Seen.ContainsKey($key)) {
    $Seen[$key] = $true
    $List.Add($Path)
  }
}

function Get-CommandLineTokens([string]$CommandLine) {
  $tokens = @()
  if ([string]::IsNullOrEmpty($CommandLine)) { return @() }
  foreach ($m in [regex]::Matches($CommandLine, '"([^"]*)"|(\S+)')) {
    $tok = if ($m.Groups[1].Success) { $m.Groups[1].Value } else { $m.Groups[2].Value }
    if (-not [string]::IsNullOrEmpty($tok)) { $tokens += $tok }
  }
  return @($tokens)
}

function Get-CliRootFromCommandLine([string]$CommandLine, [string]$Leaf) {
  if ([string]::IsNullOrEmpty($CommandLine)) { return $null }
  $leafPattern = '(?i)[\\/]' + [regex]::Escape($Leaf) + '$'
  $candidate = $null
  foreach ($tok in @(Get-CommandLineTokens $CommandLine)) {
    $clean = $tok.Trim('"')
    if ($clean -match $leafPattern -and $clean -match '^(?:[A-Za-z]:[\\/]|\\\\)') {
      # Only absolute paths ending with the entry leaf are accepted; relative ans.cjs in arguments is ignored.
      $candidate = $clean
      break
    }
  }
  if (-not $candidate) { return $null }
  try { $candidate = [System.IO.Path]::GetFullPath($candidate) } catch { }
  $binDir = Split-Path -Parent $candidate
  if ([string]::IsNullOrEmpty($binDir)) { return $null }
  $cliRoot = Split-Path -Parent $binDir
  if ([string]::IsNullOrEmpty($cliRoot)) { return $null }
  return $cliRoot
}

function Get-CliRootFromEntryScript([string]$CommandLine) {
  if ([string]::IsNullOrEmpty($CommandLine)) { return $null }
  foreach ($tok in @(Get-CommandLineTokens $CommandLine)) {
    $clean = $tok.Trim('"')
    if ($clean -notmatch '^(?:[A-Za-z]:[\\/]|\\\\)') { continue }
    if ($clean -notmatch '(?i)[\\/]mcp[\\/]dist[\\/]index\.js$') { continue }
    try { $clean = [System.IO.Path]::GetFullPath($clean) } catch { continue }
    $distDir = Split-Path -Parent $clean
    $mcpDir = Split-Path -Parent $distDir
    $root = Split-Path -Parent $mcpDir
    if (-not [string]::IsNullOrEmpty($root) -and (Test-CliRoot $root)) { return $root }
  }
  return $null
}

function Get-CliRoots($AnsCjsList, $AnsMcpList) {
  $roots = New-Object System.Collections.Generic.List[string]
  $seen = @{}
  foreach ($p in @($AnsCjsList)) {
    $root = Get-CliRootFromCommandLine ([string]$p.CommandLine) 'ans.cjs'
    if ($root -and (Test-CliRoot $root)) { Add-UniquePath $roots $seen $root }
  }
  foreach ($p in @($AnsMcpList)) {
    $root = Get-CliRootFromCommandLine ([string]$p.CommandLine) 'ans-mcp.cjs'
    if ($root -and (Test-CliRoot $root)) { Add-UniquePath $roots $seen $root }
    $entryRoot = Get-CliRootFromEntryScript ([string]$p.CommandLine)
    if ($entryRoot) { Add-UniquePath $roots $seen $entryRoot }
  }
  if ($env:APPDATA) {
    $defaultRoot = Join-Path $env:APPDATA 'npm\node_modules\@anysearch-cli\cli'
    if (Test-CliRoot $defaultRoot) { Add-UniquePath $roots $seen $defaultRoot }
  }
  return @($roots)
}

function Get-RepoCommit {
  $start = $script:ScriptDir
  if ([string]::IsNullOrEmpty($start)) { return $null }
  $dir = $start
  $repoRoot = $null
  while (-not [string]::IsNullOrEmpty($dir)) {
    if (Test-Path -LiteralPath (Join-Path $dir '.git')) { $repoRoot = $dir; break }
    $parent = Split-Path -Parent $dir
    if ([string]::IsNullOrEmpty($parent) -or $parent -eq $dir) { break }
    $dir = $parent
  }
  if (-not $repoRoot) { return $null }
  try {
    $out = & git -C $repoRoot rev-parse HEAD 2>$null
    if ($LASTEXITCODE -eq 0 -and $out) {
      $line = @($out)[0]
      if ($line) { return ([string]$line).Trim() }
    }
  } catch { }
  return $null
}

function Get-NodeInfo {
  $nodeCmd = Get-Command node -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  $nodePath = if ($nodeCmd) { $nodeCmd.Source } else { $null }
  if (-not $nodePath) {
    try {
      $nodeProc = Get-Process -Name node -ErrorAction SilentlyContinue | Select-Object -First 1
      if ($nodeProc -and $nodeProc.Path) { $nodePath = $nodeProc.Path }
    } catch { }
  }
  $nodeVersion = $null
  if ($nodePath) {
    try {
      $v = & $nodePath --version 2>$null
      if ($LASTEXITCODE -eq 0 -and $v) { $nodeVersion = ([string](@($v)[0])).Trim() }
    } catch { }
  }
  return [pscustomobject]@{ version = $nodeVersion; nodePath = $nodePath }
}

function Get-OsInfo {
  $psVer = $PSVersionTable.PSVersion.ToString()
  try {
    $os = Get-CimInstance Win32_OperatingSystem -Property Caption, Version, BuildNumber, OSArchitecture -ErrorAction Stop
    return [pscustomobject]@{
      caption = $os.Caption
      version = $os.Version
      build = $os.BuildNumber
      architecture = $os.OSArchitecture
      processorArchitecture = $env:PROCESSOR_ARCHITECTURE
      powershellVersion = $psVer
    }
  } catch {
    $osv = [System.Environment]::OSVersion.Version
    return [pscustomobject]@{
      caption = $null
      version = $osv.ToString()
      build = $osv.Build.ToString()
      architecture = $env:PROCESSOR_ARCHITECTURE
      processorArchitecture = $env:PROCESSOR_ARCHITECTURE
      powershellVersion = $psVer
    }
  }
}

function Get-StaticMetadata($AnsCjsList, $AnsMcpList) {
  if ($null -ne $script:StaticMetadata) { return $script:StaticMetadata }

  $buildInfo = $null
  $buildInfoError = $null
  $commit = $null
  $candidates = New-Object System.Collections.Generic.List[string]
  $seen = @{}

  foreach ($root in @(Get-CliRoots $AnsCjsList $AnsMcpList)) {
    Add-UniquePath $candidates $seen (Join-Path $root 'dist\build-info.json')
    Add-UniquePath $candidates $seen (Join-Path $root 'mcp\dist\build-info.json')
    Add-UniquePath $candidates $seen (Join-Path $root 'plugin\dist\build-info.json')
  }

  $lastError = $null
  $buildInfos = @()
  foreach ($cand in $candidates) {
    if (-not (Test-Path -LiteralPath $cand -PathType Leaf)) { continue }
    try {
      $raw = Get-Content -LiteralPath $cand -Raw -ErrorAction Stop
      if ([string]::IsNullOrWhiteSpace($raw)) { throw 'empty file' }
      $parsed = $raw | ConvertFrom-Json -ErrorAction Stop
      $bi = [ordered]@{ path = $cand }
      foreach ($prop in $parsed.PSObject.Properties) {
        if ($prop.Name -ne 'path') { $bi[$prop.Name] = $prop.Value }
      }
      $buildInfos += [pscustomobject]$bi
    } catch {
      $lastError = 'failed to parse ' + $cand + ': ' + $_.Exception.Message
    }
  }
  $staticWarnings = @()
  if ($buildInfos.Count -gt 0) {
    $buildInfos = @($buildInfos | Sort-Object path)
    $buildInfo = $buildInfos[0]
    $distinct = @($buildInfos | ForEach-Object { [string]$_.version + '|' + [string]$_.commit + '|' + [string]$_.builtAt } | Sort-Object -Unique)
    if ($distinct.Count -gt 1) {
      $staticWarnings += ('multiple build-info versions found: ' + (($buildInfos | ForEach-Object { [string]$_.version + '@' + [string]$_.commit + ' (' + [string]$_.path + ')' }) -join '; '))
    }
  }

  if ($null -eq $buildInfo) {
    if ($lastError) { $buildInfoError = $lastError }
    else { $buildInfoError = 'build-info.json not found (checked ' + $candidates.Count + ' candidate paths)' }
  } else {
    if ($buildInfo.PSObject.Properties['commit'] -and $null -ne $buildInfo.commit) {
      $c = [string]$buildInfo.commit
      if (-not [string]::IsNullOrEmpty($c)) { $commit = $c }
    }
  }

  $script:StaticMetadata = [pscustomobject]@{
    commit = $commit
    buildInfo = $buildInfo
    buildInfoError = $buildInfoError
    repoCommit = Get-RepoCommit
    node = Get-NodeInfo
    os = Get-OsInfo
    warnings = @($staticWarnings)
  }
  return $script:StaticMetadata
}

function New-ProcessRecordsResult {
  return [pscustomobject]@{
    dbPath = $null
    available = $false
    openByEntry = $null
    mcpOpen = $null
    mcpEnded = $null
    totalRows = $null
    openCliPids = @()
    cliOpenMatchesAnysearch = $null
    betterSqlitePath = $null
    note = 'process_records is a historical registry with stale rows and PID reuse; it is NOT a process count. Read from a temp copy; nothing is written under ~/.ans. The temp copy is a point-in-time copy; the source DB may change during the query.'
    cleanupWarning = $null
    error = $null
  }
}

function Get-ProcessRecords($AnsDir, $AnsCjsList, $AnsMcpList, $NodePath, $AnysearchProcs) {
  $result = New-ProcessRecordsResult
  $explicitDb = $env:ANS_DB_PATH
  if (-not [string]::IsNullOrWhiteSpace($explicitDb)) {
    $dbPath = $explicitDb.Trim()
  } else {
    $dbPath = Join-Path $AnsDir 'ans.db'
  }
  try { $dbPath = [System.IO.Path]::GetFullPath($dbPath) } catch { }
  $result.dbPath = $dbPath

  if (-not (Test-Path -LiteralPath $dbPath -PathType Leaf)) {
    $result.error = 'no database found at ' + $dbPath
    return $result
  }
  if ([string]::IsNullOrEmpty($NodePath)) {
    $result.error = 'node not found; cannot query SQLite'
    return $result
  }

  $betterSqliteCandidates = New-Object System.Collections.Generic.List[string]
  $seenBetterSqlite = @{}
  foreach ($root in @(Get-CliRoots $AnsCjsList $AnsMcpList)) {
    Add-UniquePath $betterSqliteCandidates $seenBetterSqlite (Join-Path $root 'node_modules\better-sqlite3')
  }

  $betterSqlitePath = $null
  foreach ($cand in $betterSqliteCandidates) {
    if (Test-BetterSqliteDir $cand) { $betterSqlitePath = $cand; break }
  }
  if (-not $betterSqlitePath) {
    try {
      $npmCmd = Get-Command npm -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
      if ($npmCmd) {
        $rootOut = & $npmCmd.Source root -g 2>$null
        if ($LASTEXITCODE -eq 0 -and $rootOut) {
          $globalRoot = ([string](@($rootOut)[0])).Trim()
          if ($globalRoot) {
            $cand = Join-Path $globalRoot '@anysearch-cli\cli\node_modules\better-sqlite3'
            if (Test-BetterSqliteDir $cand) { $betterSqlitePath = $cand }
          }
        }
      }
    } catch { }
  }
  if (-not $betterSqlitePath) {
    $result.error = 'better-sqlite3 not found (checked installed CLI package and global npm root)'
    return $result
  }
  $result.betterSqlitePath = $betterSqlitePath

  $js = @'
const D=require(process.argv[2]);const db=new D(process.argv[3],{readonly:true,fileMustExist:true});const qc=db.prepare('PRAGMA quick_check').all().map(r=>Object.values(r)[0]);const qcOk=qc.length===1&&qc[0]==='ok';const open=db.prepare(`SELECT entry, COUNT(*) AS c FROM process_records WHERE ended_at IS NULL GROUP BY entry ORDER BY entry`).all();const mcpOpen=db.prepare(`SELECT COUNT(*) AS c FROM process_records WHERE entry='mcp' AND ended_at IS NULL`).get().c;const mcpEnded=db.prepare(`SELECT COUNT(*) AS c FROM process_records WHERE entry='mcp' AND ended_at IS NOT NULL`).get().c;const totalRows=db.prepare(`SELECT COUNT(*) AS c FROM process_records`).get().c;const openCliPids=db.prepare(`SELECT pid FROM process_records WHERE entry='cli' AND ended_at IS NULL`).all().map(r=>r.pid);db.close();process.stdout.write(JSON.stringify({quickCheck:qcOk?'ok':qc.join('; '),openByEntry:open,mcpOpen:mcpOpen,mcpEnded:mcpEnded,totalRows:totalRows,openCliPids:openCliPids}));
'@

  $tempDir = Join-Path ([System.IO.Path]::GetTempPath()) ('ans-measure-' + [guid]::NewGuid().ToString('N'))
  try {
    New-Item -ItemType Directory -Path $tempDir -Force | Out-Null
    $copyDb = Join-Path $tempDir 'ans.db'
    $copied = $false
    for ($attempt = 0; $attempt -lt 2 -and -not $copied; $attempt++) {
      foreach ($suffix in @('', '-wal', '-shm')) {
        $tmp = $copyDb + $suffix
        if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue }
      }
      $before = @{}
      foreach ($suffix in @('', '-wal', '-shm')) {
        $src = $dbPath + $suffix
        if (Test-Path -LiteralPath $src -PathType Leaf) {
          $before[$suffix] = (Get-Item -LiteralPath $src).LastWriteTimeUtc.Ticks
        }
      }
      Copy-Item -LiteralPath $dbPath -Destination $copyDb -Force
      foreach ($suffix in @('-wal', '-shm')) {
        $sidecar = $dbPath + $suffix
        if (Test-Path -LiteralPath $sidecar -PathType Leaf) {
          Copy-Item -LiteralPath $sidecar -Destination ($copyDb + $suffix) -Force
        }
      }
      $changed = $false
      foreach ($suffix in @('', '-wal', '-shm')) {
        $src = $dbPath + $suffix
        $existed = $before.ContainsKey($suffix)
        $existsNow = Test-Path -LiteralPath $src -PathType Leaf
        if ($existed -ne $existsNow) { $changed = $true; break }
        if ($existsNow -and (Get-Item -LiteralPath $src).LastWriteTimeUtc.Ticks -ne $before[$suffix]) { $changed = $true; break }
      }
      if (-not $changed) { $copied = $true }
    }
    if (-not $copied) {
      $result.note = $result.note + ' Source DB changed during copy; the snapshot may be inconsistent.'
    }
    $jsFile = Join-Path $tempDir 'query.cjs'
    [System.IO.File]::WriteAllText($jsFile, $js, (New-Object System.Text.UTF8Encoding($false)))
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $NodePath
    $psi.Arguments = (ConvertTo-WinArg $jsFile) + ' ' + (ConvertTo-WinArg $betterSqlitePath) + ' ' + (ConvertTo-WinArg $copyDb)
    $psi.UseShellExecute = $false
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.CreateNoWindow = $true
    $proc = [System.Diagnostics.Process]::Start($psi)
    $outTask = $proc.StandardOutput.ReadToEndAsync()
    $errTask = $proc.StandardError.ReadToEndAsync()
    $exited = $proc.WaitForExit(30000)
    if (-not $exited) {
      try { $proc.Kill() } catch { }
      try { [void]$proc.WaitForExit(5000) } catch { }
      $result.error = 'node query timed out after 30000 ms'
      return $result
    }
    $outText = $outTask.GetAwaiter().GetResult().Trim()
    $errText = $errTask.GetAwaiter().GetResult().Trim()
    $nodeExit = $proc.ExitCode
    if ($nodeExit -ne 0) {
      $result.error = 'node query failed (exit ' + $nodeExit + '): ' + $errText
      return $result
    }
    $lines = @($outText -split '\r?\n' | Where-Object { $_.Trim() -ne '' })
    if ($lines.Count -eq 0) {
      $result.error = 'node query returned no output'
      return $result
    }
    $jsonLine = $lines[$lines.Count - 1]
    $parsed = $jsonLine | ConvertFrom-Json -ErrorAction Stop
    if ($parsed.PSObject.Properties['quickCheck'] -and [string]$parsed.quickCheck -ne 'ok') {
      $result.error = 'temp DB copy failed quick_check: ' + [string]$parsed.quickCheck
      return $result
    }
    $openMap = [ordered]@{}
    foreach ($row in @($parsed.openByEntry)) {
      if ($null -ne $row -and $null -ne $row.entry) {
        $openMap[[string]$row.entry] = [int]$row.c
      }
    }
    $result.openByEntry = [pscustomobject]$openMap
    $result.mcpOpen = [int]$parsed.mcpOpen
    $result.mcpEnded = [int]$parsed.mcpEnded
    $result.totalRows = [int]$parsed.totalRows
    $openCliPids = @()
    foreach ($pidVal in @($parsed.openCliPids)) {
      $pidInt = 0
      if ($null -ne $pidVal -and [int]::TryParse([string]$pidVal, [ref]$pidInt)) { $openCliPids += $pidInt }
    }
    $result.openCliPids = @($openCliPids)
    $anysearchPidSet = if ($null -ne $AnysearchProcs) { New-PidSet @($AnysearchProcs) } else { New-PidSet (@($AnsCjsList) + @($AnsMcpList)) }
    $matches = @($openCliPids | Where-Object { $anysearchPidSet.ContainsKey([int]$_) })
    $result.cliOpenMatchesAnysearch = $matches.Count
    $result.available = $true
  } catch {
    $result.error = 'node query failed: ' + $_.Exception.Message
  } finally {
    $cleanupError = $null
    if (Test-Path -LiteralPath $tempDir) {
      try { Remove-Item -LiteralPath $tempDir -Recurse -Force -ErrorAction Stop } catch { $cleanupError = $_.Exception.Message }
    }
    if ($cleanupError -or (Test-Path -LiteralPath $tempDir)) {
      $result.cleanupWarning = 'temp DB copy left at ' + $tempDir + $(if ($cleanupError) { ' (' + $cleanupError + ')' } else { '' })
    }
  }
  return $result
}

function Get-Discovery($AnsDir) {
  $mcpDir = Join-Path $AnsDir 'mcp'
  $result = New-DiscoveryResult $AnsDir
  try {
    if (Test-Path -LiteralPath $mcpDir -PathType Container) {
      $result.exists = $true
      $files = @()
      $items = @(Get-ChildItem -LiteralPath $mcpDir -Filter '*.json' -File -ErrorAction Stop | Sort-Object Name)
      foreach ($item in $items) {
        $entry = [ordered]@{
          file = $item.FullName
          domain = $null
          url = $null
          pid = $null
          pidAlive = $null
          startedAt = $null
          buildId = $null
          instanceId = $null
          error = $null
        }
        try {
          $raw = Get-Content -LiteralPath $item.FullName -Raw -ErrorAction Stop
          if ([string]::IsNullOrWhiteSpace($raw)) { throw 'empty file' }
          $obj = $raw | ConvertFrom-Json -ErrorAction Stop
          if ($obj.PSObject.Properties['domain']) { $entry.domain = $obj.domain }
          if ($obj.PSObject.Properties['url']) { $entry.url = $obj.url }
          if ($obj.PSObject.Properties['startedAt']) { $entry.startedAt = $obj.startedAt }
          if ($obj.PSObject.Properties['buildId']) { $entry.buildId = $obj.buildId }
          if ($obj.PSObject.Properties['instanceId']) { $entry.instanceId = $obj.instanceId }
          if ($obj.PSObject.Properties['pid']) {
            $pidVal = 0
            if ($null -ne $obj.pid -and [int]::TryParse([string]$obj.pid, [ref]$pidVal)) {
              $entry.pid = $pidVal
              $entry.pidAlive = Test-PidAlive $pidVal
            }
          }
        } catch {
          $entry.error = $_.Exception.Message
        }
        $files += [pscustomobject]$entry
      }
      $result.files = @($files)
    }
  } catch {
    $result.error = $_.Exception.Message
  }
  return $result
}

function Get-ServerJson($AnsDir) {
  $path = Join-Path $AnsDir 'server.json'
  $result = New-ServerResult
  try {
    if (Test-Path -LiteralPath $path -PathType Leaf) {
      $raw = Get-Content -LiteralPath $path -Raw -ErrorAction Stop
      if (-not [string]::IsNullOrWhiteSpace($raw)) {
        $result.serverJson = $raw | ConvertFrom-Json -ErrorAction Stop
        if ($result.serverJson.PSObject.Properties['pid']) {
          $result.serverJsonPidAlive = Test-PidAlive $result.serverJson.pid
        }
      } else {
        $result.error = 'empty server.json'
      }
    }
  } catch {
    $result.error = $_.Exception.Message
  }
  return $result
}

function Add-PortFromUrl($List, [string]$Url) {
  if ([string]::IsNullOrEmpty($Url)) { return }
  $candidate = $Url
  $hadScheme = $candidate -match '^[A-Za-z][A-Za-z0-9+.-]*://'
  if (-not $hadScheme) { $candidate = 'http://' + $candidate }
  try { $uri = [System.Uri]$candidate } catch { return }
  # Skip only an explicit scheme with an omitted/default port (http://host); scheme-less host:80 is kept.
  if ($hadScheme -and $uri.IsDefaultPort) { return }
  $port = $uri.Port
  if ($port -ge 1 -and $port -le 65535 -and -not $List.Contains($port)) { $List.Add($port) }
}

function Get-Ports($Discovery, $ServerJson) {
  $portsToCheck = New-Object System.Collections.Generic.List[int]
  foreach ($p in @(3001, 33333)) { $portsToCheck.Add($p) }
  if ($Discovery -and $Discovery.files) {
    foreach ($f in @($Discovery.files)) {
      if ($f.url) { Add-PortFromUrl $portsToCheck ([string]$f.url) }
    }
  }
  if ($ServerJson -and $ServerJson.PSObject.Properties['url'] -and $ServerJson.url) {
    Add-PortFromUrl $portsToCheck ([string]$ServerJson.url)
  }
  $portList = @($portsToCheck | Sort-Object -Unique)
  $portSet = @{}
  foreach ($p in $portList) { $portSet[[int]$p] = $true }
  $lines = @()
  try {
    $raw = @(netstat -ano 2>$null)
    foreach ($line in $raw) {
      if ($null -eq $line) { continue }
      $t = ([string]$line).Trim()
      if (-not $t) { continue }
      $parts = @($t -split '\s+')
      if ($parts.Count -lt 4) { continue }
      $proto = $parts[0].ToUpperInvariant()
      if ($proto -ne 'TCP' -and $proto -ne 'UDP') { continue }
      $local = $parts[1]
      if ($proto -eq 'TCP') {
        if ($parts.Count -lt 5) { continue }
        if ($parts[3].ToUpperInvariant() -ne 'LISTENING') { continue }
      }
      $m = [regex]::Match($local, ':(\d{1,5})$')
      if (-not $m.Success) { continue }
      $port = 0
      if (-not [int]::TryParse($m.Groups[1].Value, [ref]$port)) { continue }
      if (-not $portSet.ContainsKey($port)) { continue }
      if ($lines -notcontains $t) { $lines += $t }
    }
  } catch {
    $script:Warnings += ('netstat failed: ' + $_.Exception.Message)
  }
  return @($lines | Sort-Object)
}

function Get-Snapshot($AnsDir, $NOverride, $CachedProcessRecords) {
  $now = Get-Date
  $script:Warnings = @()

  $all = @()
  try {
    $all = @(Get-CimInstance Win32_Process -Filter "Name='node.exe' OR Name='cmd.exe' OR Name='Capy.exe'")
    $all = @($all | Where-Object { $null -ne $_ })
  } catch {
    throw ('Win32_Process query failed: ' + $_.Exception.Message)
  }

  $oneMcpRaw = @()
  try {
    $oneMcpRaw = @(Get-CimInstance Win32_Process -Filter "Name LIKE '1mcp%' OR CommandLine LIKE '%1mcp%'")
    $oneMcpRaw = @($oneMcpRaw | Where-Object { $null -ne $_ -and (Test-OneMcpProcess $_) })
  } catch {
    $script:Warnings += ('1mcp query failed: ' + $_.Exception.Message)
    $oneMcpRaw = @()
  }

  $procByPid = @{}
  foreach ($p in $all) { $procByPid[[int]$p.ProcessId] = $p }
  foreach ($p in $oneMcpRaw) {
    $pidInt = [int]$p.ProcessId
    if (-not $procByPid.ContainsKey($pidInt)) { $procByPid[$pidInt] = $p }
  }

  $oneMcpByPid = @{}
  foreach ($p in $oneMcpRaw) { $oneMcpByPid[[int]$p.ProcessId] = $p }
  foreach ($p in $all) {
    if (Test-OneMcpProcess $p) {
      $oneMcpByPid[[int]$p.ProcessId] = $p
    }
  }
  $oneMcpList = @($oneMcpByPid.Values | Sort-Object ProcessId)

  $nodeAll = @($all | Where-Object { $_.Name -eq 'node.exe' })
  $cmdAll = @($all | Where-Object { $_.Name -eq 'cmd.exe' })
  $capyAll = @($all | Where-Object { $_.Name -eq 'Capy.exe' })

  $ansCjsList = @()
  $ansMcpAll = @()
  $pluginServerList = @()
  $hooksList = @()
  $contextModeList = @()

  foreach ($p in $nodeAll) {
    $cl = [string]$p.CommandLine
    if ([string]::IsNullOrEmpty($cl)) { continue }
    if ($oneMcpByPid.ContainsKey([int]$p.ProcessId)) { continue }
    if ($cl -match '(?i)ans-plugin-server') { $pluginServerList += $p; continue }
    if ($cl -match '(?i)ans-hook-') { $hooksList += $p; continue }
    if ($cl -match '(?i)context-mode') { $contextModeList += $p; continue }
    if (Test-AnsCjsMcpCommandLine $cl) { $ansCjsList += $p; continue }
    if (Test-AnsMcpCommandLine $cl) { $ansMcpAll += $p; continue }
  }

  $ansCjsPidSet = New-PidSet $ansCjsList
  $ansMcpAllPidSet = New-PidSet $ansMcpAll

  $ansMcpPaired = @()
  $ansMcpUnpaired = @()
  foreach ($p in $ansMcpAll) {
    if ($ansCjsPidSet.ContainsKey([int]$p.ParentProcessId) -and (Get-McpRole ([string]$p.CommandLine)) -eq 'plain') { $ansMcpPaired += $p }
    else { $ansMcpUnpaired += $p }
  }

  $ansMcpParentPidSet = New-ParentPidSet $ansMcpPaired
  $ansCjsWithChild = @()
  $ansCjsInProcess = @()
  foreach ($p in $ansCjsList) {
    if ($ansMcpParentPidSet.ContainsKey([int]$p.ProcessId)) { $ansCjsWithChild += $p }
    else { $ansCjsInProcess += $p }
  }

  $ansCjsBridge = @()
  $ansCjsDaemon = @()
  $ansCjsHttp = @()
  $ansCjsPlain = @()
  foreach ($p in $ansCjsInProcess) {
    switch (Get-McpRole ([string]$p.CommandLine)) {
      'bridge' { $ansCjsBridge += $p }
      'daemon' { $ansCjsDaemon += $p }
      'http' { $ansCjsHttp += $p }
      default { $ansCjsPlain += $p }
    }
  }

  $parentCache = @{}
  $ansMcpBridgeUnpaired = @()
  $ansMcpDaemonUnpaired = @()
  $ansMcpHttpUnpaired = @()
  $directMcpEntryList = @()
  $ansMcpStandaloneList = @()

  foreach ($p in $ansMcpUnpaired) {
    $role = Get-McpRole ([string]$p.CommandLine)
    if ($role -eq 'bridge') { $ansMcpBridgeUnpaired += $p; continue }
    if ($role -eq 'daemon') { $ansMcpDaemonUnpaired += $p; continue }
    if ($role -eq 'http') { $ansMcpHttpUnpaired += $p; continue }
    $parentInfo = Get-ParentName ([int]$p.ParentProcessId) $procByPid $parentCache
    $parentName = if ($parentInfo) { $parentInfo.name } else { $null }
    if (Test-KnownHostChain ([int]$p.ParentProcessId) $procByPid $parentCache) {
      $directMcpEntryList += [pscustomobject]@{ proc = $p; parentName = $parentName }
    } else {
      $ansMcpStandaloneList += [pscustomobject]@{ proc = $p; parentName = $parentName }
    }
  }

  $mcpBridgeList = @($ansCjsBridge) + @($ansMcpBridgeUnpaired)
  $mcpDaemonList = @($ansCjsDaemon) + @($ansMcpDaemonUnpaired)
  $mcpHttpStandaloneList = @($ansCjsHttp) + @($ansMcpHttpUnpaired)
  $mcpEntryList = @($ansCjsPlain) + @($directMcpEntryList | ForEach-Object { $_.proc })

  $directEntryParentByPid = @{}
  foreach ($item in $directMcpEntryList) {
    $directEntryParentByPid[[int]$item.proc.ProcessId] = $item.parentName
  }

  $cmdWrappers = @()
  $daemonCmdWrappers = @()
  foreach ($p in $cmdAll) {
    $cl = [string]$p.CommandLine
    if ([string]::IsNullOrEmpty($cl)) { continue }
    if ($oneMcpByPid.ContainsKey([int]$p.ProcessId)) { continue }
    $isWrapper = (Test-AnsCmdMcpCommandLine $cl) -or (Test-AnsCjsMcpCommandLine $cl) -or (Test-AnsMcpCommandLine $cl)
    if (-not $isWrapper) { continue }
    if (Test-Flag $cl '--daemon') { $daemonCmdWrappers += $p; continue }
    if ((Test-HttpFlag $cl) -and -not (Test-Flag $cl '--bridge')) { continue }
    $cmdWrappers += $p
  }

  $capyMain = $null
  if ($capyAll.Count -gt 0) {
    $sortedCapy = @($capyAll | Sort-Object @{Expression={ if ($_.CreationDate) { $_.CreationDate } else { [datetime]::MaxValue } }}, @{Expression={ [int]$_.ProcessId }})
    if ($sortedCapy.Count -gt 0) { $capyMain = $sortedCapy[0] }
  }

  $stats = @{}
  foreach ($cat in $script:CategoryNames) { $stats[$cat] = @{ count = 0; ws = 0.0; priv = 0.0 } }

  foreach ($p in $cmdWrappers) { Add-ProcStats $stats 'cmdWrappers' $p }
  foreach ($p in $daemonCmdWrappers) { Add-ProcStats $stats 'daemonCmdWrappers' $p }
  foreach ($p in $ansCjsList) { Add-ProcStats $stats 'ansCjsMcp' $p }
  foreach ($p in $ansCjsWithChild) { Add-ProcStats $stats 'ansCjsMcpWithChild' $p }
  foreach ($p in $ansCjsInProcess) { Add-ProcStats $stats 'ansCjsMcpInProcess' $p }
  foreach ($p in $ansMcpPaired) { Add-ProcStats $stats 'ansMcpPaired' $p }
  foreach ($p in $mcpEntryList) { Add-ProcStats $stats 'mcpEntry' $p }
  foreach ($p in $mcpDaemonList) { Add-ProcStats $stats 'mcpDaemon' $p }
  foreach ($p in $mcpBridgeList) { Add-ProcStats $stats 'mcpBridge' $p }
  foreach ($p in $mcpHttpStandaloneList) { Add-ProcStats $stats 'mcpHttpStandalone' $p }
  foreach ($item in $ansMcpStandaloneList) { Add-ProcStats $stats 'ansMcpStandalone' $item.proc }
  foreach ($p in $pluginServerList) { Add-ProcStats $stats 'pluginServer' $p }
  foreach ($p in $hooksList) { Add-ProcStats $stats 'hooks' $p }
  foreach ($p in $contextModeList) { Add-ProcStats $stats 'contextMode' $p }
  foreach ($p in $oneMcpList) { Add-ProcStats $stats 'oneMcp' $p }
  foreach ($p in $nodeAll) { Add-ProcStats $stats 'nodeAll' $p }
  if ($capyMain) { Add-ProcStats $stats 'capy' $capyMain }

  $counts = [ordered]@{}
  $sums = [ordered]@{}
  $averages = [ordered]@{}
  foreach ($cat in $script:CategoryNames) {
    $cs = Get-CategorySummary $stats $cat
    $counts[$cat] = $cs.count
    $sums[$cat + 'WsMB'] = $cs.wsMB
    $sums[$cat + 'PrivMB'] = $cs.privMB
    $averages[$cat + 'WsMB'] = $cs.avgWsMB
    $averages[$cat + 'PrivMB'] = $cs.avgPrivMB
  }

  $cmdWrapperCount = [int]$stats['cmdWrappers'].count
  $cmdWrapperPidSet = New-PidSet $cmdWrappers
  $nonJamCjsPidSet = New-PidSet (@($ansCjsDaemon) + @($ansCjsHttp) + @($ansCjsBridge))
  $ansCjsNotUnderCmd = @($ansCjsList | Where-Object {
    -not $cmdWrapperPidSet.ContainsKey([int]$_.ParentProcessId) -and -not $nonJamCjsPidSet.ContainsKey([int]$_.ProcessId)
  })
  $directEntryNotUnderCmd = @($directMcpEntryList | Where-Object { -not $cmdWrapperPidSet.ContainsKey([int]$_.proc.ParentProcessId) })
  $directBridgeNotUnderCmd = @(@($ansCjsBridge) + @($ansMcpBridgeUnpaired) | Where-Object { -not $cmdWrapperPidSet.ContainsKey([int]$_.ParentProcessId) })

  if ($null -ne $NOverride) {
    $n = [int]$NOverride
    $nSource = 'override'
  } else {
    $n = $cmdWrapperCount + $ansCjsNotUnderCmd.Count + $directEntryNotUnderCmd.Count + $directBridgeNotUnderCmd.Count
    $nSource = 'derived'
  }
  $nWarning = if ($n -le 0) { 'n is 0; pass -N <jams> if jams are running' } else { $null }
  $nBreakdown = [pscustomobject]@{
    cmdWrappers = $cmdWrapperCount
    ansCjsNotUnderCmd = $ansCjsNotUnderCmd.Count
    directMcpEntry = $directEntryNotUnderCmd.Count
    directBridge = $directBridgeNotUnderCmd.Count
    override = $NOverride
  }

  $anysearchCats = @('cmdWrappers', 'daemonCmdWrappers', 'ansCjsMcpWithChild', 'ansMcpPaired', 'mcpEntry', 'mcpDaemon', 'mcpBridge')
  $anysearchCount = 0
  $anysearchWs = 0.0
  $anysearchPriv = 0.0
  foreach ($cat in $anysearchCats) {
    $s = $stats[$cat]
    $anysearchCount += [int]$s.count
    $anysearchWs += [double]$s.ws
    $anysearchPriv += [double]$s.priv
  }

  $perJam = [pscustomobject]@{
    privateMB = PerJamMB $anysearchPriv $n
    workingSetMB = PerJamMB $anysearchWs $n
    processCount = if ($n -gt 0) { [math]::Round($anysearchCount / $n, 2) } else { $null }
    cmdPrivateMB = PerJamMB ([double]$stats['cmdWrappers'].priv) $n
    mcpEntryPrivateMB = PerJamMB ([double]$stats['mcpEntry'].priv) $n
    mcpBridgePrivateMB = PerJamMB ([double]$stats['mcpBridge'].priv) $n
    mcpDaemonPrivateMB = PerJamMB ([double]$stats['mcpDaemon'].priv) $n
    ansMcpPairedPrivateMB = PerJamMB ([double]$stats['ansMcpPaired'].priv) $n
    ansCjsPrivateMB = PerJamMB ([double]$stats['ansCjsMcpWithChild'].priv) $n
  }

  $anysearch = [pscustomobject]@{
    processCount = $anysearchCount
    privateMB = [math]::Round($anysearchPriv / 1MB, 1)
    workingSetMB = [math]::Round($anysearchWs / 1MB, 1)
    perJam = $perJam
  }

  $excluded = [pscustomobject]@{
    contextMode = Get-ExcludedSummary $stats 'contextMode'
    oneMcp = Get-ExcludedSummary $stats 'oneMcp'
    pluginServer = Get-ExcludedSummary $stats 'pluginServer'
    hooks = Get-ExcludedSummary $stats 'hooks'
    ansMcpStandalone = Get-ExcludedSummary $stats 'ansMcpStandalone'
    mcpHttpStandalone = Get-ExcludedSummary $stats 'mcpHttpStandalone'
  }

  $ansCjsByPid = @{}
  foreach ($p in $ansCjsList) { $ansCjsByPid[[int]$p.ProcessId] = $p }
  $cmdWrapperByPid = @{}
  foreach ($p in $cmdWrappers) { $cmdWrapperByPid[[int]$p.ProcessId] = $p }

  $pairs = @()
  foreach ($m in $ansMcpPaired) {
    $ansCjs = $null
    $ppid = [int]$m.ParentProcessId
    if ($ansCjsByPid.ContainsKey($ppid)) { $ansCjs = $ansCjsByPid[$ppid] }
    $wrap = $null
    if ($ansCjs) {
      $wpid = [int]$ansCjs.ParentProcessId
      if ($cmdWrapperByPid.ContainsKey($wpid)) { $wrap = $cmdWrapperByPid[$wpid] }
    }
    $created = if ($m.CreationDate) { $m.CreationDate } else { $null }
    $cmdWsBytes = if ($wrap) { [double]$wrap.WorkingSetSize } else { 0.0 }
    $cmdPrivBytes = if ($wrap) { [double]$wrap.PrivatePageCount } else { 0.0 }
    $cjsWsBytes = if ($ansCjs) { [double]$ansCjs.WorkingSetSize } else { 0.0 }
    $cjsPrivBytes = if ($ansCjs) { [double]$ansCjs.PrivatePageCount } else { 0.0 }
    $mcpWsBytes = [double]$m.WorkingSetSize
    $mcpPrivBytes = [double]$m.PrivatePageCount
    $pairs += [pscustomobject]@{
      cmdPid = if ($wrap) { [int]$wrap.ProcessId } else { $null }
      ansCjsPid = if ($ansCjs) { [int]$ansCjs.ProcessId } else { $null }
      ansMcpPid = [int]$m.ProcessId
      created = if ($created) { $created.ToString('o') } else { $null }
      ageMinutes = if ($created) { [math]::Round(($now - $created).TotalMinutes, 1) } else { $null }
      cmdWsMB = if ($wrap) { ConvertTo-MB $wrap.WorkingSetSize } else { $null }
      cmdPrivMB = if ($wrap) { ConvertTo-MB $wrap.PrivatePageCount } else { $null }
      ansCjsWsMB = if ($ansCjs) { ConvertTo-MB $ansCjs.WorkingSetSize } else { $null }
      ansCjsPrivMB = if ($ansCjs) { ConvertTo-MB $ansCjs.PrivatePageCount } else { $null }
      ansMcpWsMB = ConvertTo-MB $m.WorkingSetSize
      ansMcpPrivMB = ConvertTo-MB $m.PrivatePageCount
      pairWsMB = [math]::Round(($cmdWsBytes + $cjsWsBytes + $mcpWsBytes) / 1MB, 1)
      pairPrivMB = [math]::Round(($cmdPrivBytes + $cjsPrivBytes + $mcpPrivBytes) / 1MB, 1)
    }
  }
  $pairs = @($pairs | Sort-Object @{Expression={ if ($_.created) { $_.created } else { '' } }}, @{Expression={ $_.ansMcpPid }})

  $nodeChildrenByParent = @{}
  foreach ($p in $nodeAll) {
    $ppid = [int]$p.ParentProcessId
    if (-not $nodeChildrenByParent.ContainsKey($ppid)) { $nodeChildrenByParent[$ppid] = @() }
    $nodeChildrenByParent[$ppid] += $p
  }

  $ansCjsWithChildPidSet = New-PidSet $ansCjsWithChild
  $mcpBridgePidSet = New-PidSet $mcpBridgeList
  $mcpDaemonPidSet = New-PidSet $mcpDaemonList
  $mcpEntryPidSet = New-PidSet $mcpEntryList
  $ansMcpPairedByParentPid = @{}
  foreach ($m in $ansMcpPaired) {
    $pp = [int]$m.ParentProcessId
    if (-not $ansMcpPairedByParentPid.ContainsKey($pp)) { $ansMcpPairedByParentPid[$pp] = @() }
    $ansMcpPairedByParentPid[$pp] += $m
  }

  $entries = @()
  $coveredNodePids = @{}
  foreach ($wrap in @($cmdWrappers | Sort-Object ProcessId)) {
    $wrapPid = [int]$wrap.ProcessId
    $child = $null
    if ($nodeChildrenByParent.ContainsKey($wrapPid)) {
      $candidates = @($nodeChildrenByParent[$wrapPid] | Where-Object { $ansCjsPidSet.ContainsKey([int]$_.ProcessId) -or $ansMcpAllPidSet.ContainsKey([int]$_.ProcessId) })
      if ($candidates.Count -gt 0) { $child = $candidates[0] }
    }
    $kind = 'unknown'
    $ansCjsPid = $null
    $ansMcpPid = $null
    $ansMcpProc = $null
    if ($child) {
      $childPid = [int]$child.ProcessId
      $coveredNodePids[$childPid] = $true
      if ($ansCjsWithChildPidSet.ContainsKey($childPid)) {
        $kind = 'legacy-pair'
        $ansCjsPid = $childPid
        if ($ansMcpPairedByParentPid.ContainsKey($childPid)) {
          $ansMcpProc = @($ansMcpPairedByParentPid[$childPid])[0]
          if ($ansMcpProc) {
            $ansMcpPid = [int]$ansMcpProc.ProcessId
            $coveredNodePids[$ansMcpPid] = $true
          }
        }
      } elseif ($mcpBridgePidSet.ContainsKey($childPid)) {
        $kind = 'mcpBridge'
      } elseif ($mcpDaemonPidSet.ContainsKey($childPid)) {
        $kind = 'mcpDaemon'
      } elseif ($mcpEntryPidSet.ContainsKey($childPid)) {
        $kind = 'mcpEntry'
      }
    }
    $created = if ($child -and $child.CreationDate) { $child.CreationDate } elseif ($wrap.CreationDate) { $wrap.CreationDate } else { $null }
    $cmdWsBytes = [double]$wrap.WorkingSetSize
    $cmdPrivBytes = [double]$wrap.PrivatePageCount
    $nodeWsBytes = if ($child) { [double]$child.WorkingSetSize } else { 0.0 }
    $nodePrivBytes = if ($child) { [double]$child.PrivatePageCount } else { 0.0 }
    $mcpWsBytes = if ($ansMcpProc) { [double]$ansMcpProc.WorkingSetSize } else { 0.0 }
    $mcpPrivBytes = if ($ansMcpProc) { [double]$ansMcpProc.PrivatePageCount } else { 0.0 }
    $wrapParentInfo = Get-ParentName ([int]$wrap.ParentProcessId) $procByPid $parentCache
    $entries += [pscustomobject]@{
      kind = $kind
      cmdPid = $wrapPid
      nodePid = if ($child) { [int]$child.ProcessId } else { $null }
      ansCjsPid = $ansCjsPid
      ansMcpPid = $ansMcpPid
      parentName = if ($wrapParentInfo) { $wrapParentInfo.name } else { $null }
      created = if ($created) { $created.ToString('o') } else { $null }
      ageMinutes = if ($created) { [math]::Round(($now - $created).TotalMinutes, 1) } else { $null }
      cmdWsMB = ConvertTo-MB $wrap.WorkingSetSize
      cmdPrivMB = ConvertTo-MB $wrap.PrivatePageCount
      nodeWsMB = if ($child) { ConvertTo-MB $child.WorkingSetSize } else { $null }
      nodePrivMB = if ($child) { ConvertTo-MB $child.PrivatePageCount } else { $null }
      totalWsMB = [math]::Round(($cmdWsBytes + $nodeWsBytes + $mcpWsBytes) / 1MB, 1)
      totalPrivMB = [math]::Round(($cmdPrivBytes + $nodePrivBytes + $mcpPrivBytes) / 1MB, 1)
      cmd = if ($child) { $child.CommandLine } else { $wrap.CommandLine }
    }
  }

  foreach ($p in @($mcpEntryList | Sort-Object ProcessId)) {
    $pidInt = [int]$p.ProcessId
    if ($coveredNodePids.ContainsKey($pidInt)) { continue }
    $ppid = [int]$p.ParentProcessId
    $parentName = if ($directEntryParentByPid.ContainsKey($pidInt)) { $directEntryParentByPid[$pidInt] } else {
      $pi = Get-ParentName $ppid $procByPid $parentCache
      if ($pi) { $pi.name } else { $null }
    }
    $entries += New-DirectEntryRow $p 'mcpEntry' $parentName $now
  }

  foreach ($p in @($mcpBridgeList | Sort-Object ProcessId)) {
    $pidInt = [int]$p.ProcessId
    if ($coveredNodePids.ContainsKey($pidInt)) { continue }
    $ppid = [int]$p.ParentProcessId
    $pi = Get-ParentName $ppid $procByPid $parentCache
    $parentName = if ($pi) { $pi.name } else { $null }
    $entries += New-DirectEntryRow $p 'mcpBridge' $parentName $now
  }

  $entries = @($entries | Sort-Object @{Expression={ if ($null -ne $_.cmdPid) { 0 } else { 1 } }}, @{Expression={ if ($null -ne $_.cmdPid) { $_.cmdPid } else { 0 } }}, @{Expression={ if ($null -ne $_.nodePid) { $_.nodePid } else { 0 } }})

  $daemons = Get-ProcessSummaryList $mcpDaemonList $now $procByPid $parentCache
  $bridges = Get-ProcessSummaryList $mcpBridgeList $now $procByPid $parentCache
  $httpStandalone = Get-ProcessSummaryList $mcpHttpStandaloneList $now $procByPid $parentCache

  $standalone = @()
  foreach ($item in @($ansMcpStandaloneList | Sort-Object @{Expression={ [int]$_.proc.ProcessId }})) {
    $standalone += Get-ProcessSummary ($item.proc) $item.parentName $now
  }

  $capyObj = $null
  if ($capyMain) {
    $created = if ($capyMain.CreationDate) { $capyMain.CreationDate } else { $null }
    $capyObj = [pscustomobject]@{
      pid = [int]$capyMain.ProcessId
      created = if ($created) { $created.ToString('o') } else { $null }
      wsMB = ConvertTo-MB $capyMain.WorkingSetSize
      privMB = ConvertTo-MB $capyMain.PrivatePageCount
      cmd = $capyMain.CommandLine
    }
  }

  $nodeAllSummary = [pscustomobject]@{
    count = [int]$stats['nodeAll'].count
    wsMB = [math]::Round([double]$stats['nodeAll'].ws / 1MB, 1)
    privMB = [math]::Round([double]$stats['nodeAll'].priv / 1MB, 1)
  }

  $static = Get-StaticMetadata $ansCjsList $ansMcpAll
  foreach ($w in @($static.warnings)) { $script:Warnings += [string]$w }
  if ($null -ne $CachedProcessRecords) {
    $processRecords = $CachedProcessRecords
  } else {
    try {
      $ansCjsHttpPidSet = New-PidSet $ansCjsHttp
      $anysearchProcs = @($cmdWrappers) + @($daemonCmdWrappers) + @($ansCjsList | Where-Object { -not $ansCjsHttpPidSet.ContainsKey([int]$_.ProcessId) }) + @($ansMcpPaired) + @($directMcpEntryList | ForEach-Object { $_.proc }) + @($ansMcpBridgeUnpaired) + @($ansMcpDaemonUnpaired)
      $processRecords = Get-ProcessRecords $AnsDir $ansCjsList $ansMcpAll ($static.node.nodePath) $anysearchProcs
    } catch {
      $processRecords = New-ProcessRecordsResult
      $processRecords.error = $_.Exception.Message
    }
  }
  try {
    $discovery = Get-Discovery $AnsDir
  } catch {
    $discovery = New-DiscoveryResult $AnsDir
    $discovery.error = $_.Exception.Message
  }
  try {
    $server = Get-ServerJson $AnsDir
  } catch {
    $server = New-ServerResult
    $server.error = $_.Exception.Message
  }
  try {
    $ports = Get-Ports $discovery ($server.serverJson)
  } catch {
    $script:Warnings += ('ports query failed: ' + $_.Exception.Message)
    $ports = @()
  }

  $notes = @(
    'n is the jam count N: -N override when given; otherwise cmdWrappers + ansCjsNotUnderCmd + directMcpEntry + directBridge (see nBreakdown).',
    'perJam values divide by the first sample n (see perJamN; null when n is 0); processCount uses 2 decimals, other perJam values use 1 decimal.',
    'processRecords is read from a temp copy of ANS_DB_PATH or ~/.ans/ans.db; stale rows and PID reuse mean it is not a process count.',
    'warnings lists non-fatal lookup failures; top-level warnings is the unique union of per-sample warnings.',
    'Private memory (PrivatePageCount) is the primary metric; working set (WorkingSetSize) is auxiliary and can be trimmed by Windows.'
  )

  $snapshot = [pscustomobject]@{
    capturedAt = $now.ToString('o')
    n = $n
    nSource = $nSource
    nBreakdown = $nBreakdown
    nWarning = $nWarning
    commit = $static.commit
    buildInfo = $static.buildInfo
    buildInfoError = $static.buildInfoError
    repoCommit = $static.repoCommit
    node = $static.node
    os = $static.os
    counts = [pscustomobject]$counts
    sums = [pscustomobject]$sums
    averages = [pscustomobject]$averages
    anysearch = $anysearch
    excluded = $excluded
    pairs = @($pairs)
    entries = @($entries)
    daemons = @($daemons)
    bridges = @($bridges)
    standalone = @($standalone)
    httpStandalone = @($httpStandalone)
    processRecords = $processRecords
    discovery = $discovery
    serverJson = $server.serverJson
    serverJsonPidAlive = $server.serverJsonPidAlive
    serverJsonError = $server.error
    ports = @($ports)
    capyMain = $capyObj
    nodeAll = $nodeAllSummary
    warnings = @($script:Warnings)
    notes = @($notes)
  }
  return $snapshot
}

function Get-KeyStats($Samples, [string]$Mode, [int]$N) {
  $values = @{
    'anysearch.processCount' = @()
    'anysearch.privateMB' = @()
    'anysearch.workingSetMB' = @()
    'counts.mcpEntry' = @()
    'counts.mcpBridge' = @()
    'counts.mcpDaemon' = @()
    'counts.cmdWrappers' = @()
    'counts.ansMcpPaired' = @()
    'sums.cmdWrappersPrivMB' = @()
    'sums.mcpEntryPrivMB' = @()
    'sums.mcpBridgePrivMB' = @()
    'sums.mcpDaemonPrivMB' = @()
    'sums.ansMcpPairedPrivMB' = @()
    'sums.ansCjsMcpWithChildPrivMB' = @()
  }
  foreach ($s in $Samples) {
    $values['anysearch.processCount'] += [double]$s.anysearch.processCount
    $values['anysearch.privateMB'] += [double]$s.anysearch.privateMB
    $values['anysearch.workingSetMB'] += [double]$s.anysearch.workingSetMB
    $values['counts.mcpEntry'] += [double]$s.counts.mcpEntry
    $values['counts.mcpBridge'] += [double]$s.counts.mcpBridge
    $values['counts.mcpDaemon'] += [double]$s.counts.mcpDaemon
    $values['counts.cmdWrappers'] += [double]$s.counts.cmdWrappers
    $values['counts.ansMcpPaired'] += [double]$s.counts.ansMcpPaired
    $values['sums.cmdWrappersPrivMB'] += [double]$s.sums.cmdWrappersPrivMB
    $values['sums.mcpEntryPrivMB'] += [double]$s.sums.mcpEntryPrivMB
    $values['sums.mcpBridgePrivMB'] += [double]$s.sums.mcpBridgePrivMB
    $values['sums.mcpDaemonPrivMB'] += [double]$s.sums.mcpDaemonPrivMB
    $values['sums.ansMcpPairedPrivMB'] += [double]$s.sums.ansMcpPairedPrivMB
    $values['sums.ansCjsMcpWithChildPrivMB'] += [double]$s.sums.ansCjsMcpWithChildPrivMB
  }
  $agg = @{}
  foreach ($key in $values.Keys) {
    $arr = @($values[$key] | Sort-Object)
    $v = 0.0
    if ($arr.Count -gt 0) {
      if ($Mode -eq 'min') { $v = [double]$arr[0] }
      elseif ($Mode -eq 'max') { $v = [double]$arr[$arr.Count - 1] }
      else {
        $mid = [int][math]::Floor($arr.Count / 2)
        if (($arr.Count % 2) -eq 1) { $v = [double]$arr[$mid] }
        else { $v = ([double]$arr[$mid - 1] + [double]$arr[$mid]) / 2.0 }
      }
    }
    $agg[$key] = $v
  }
  $perJam = {
    param([string]$Key, [int]$Digits = 1)
    if ($N -le 0) { return $null }
    return [math]::Round($agg[$Key] / $N, $Digits)
  }
  return [pscustomobject]@{
    perJamN = if ($N -gt 0) { $N } else { $null }
    anysearch = [pscustomobject]@{
      processCount = ConvertTo-CountOrDecimal ($agg['anysearch.processCount'])
      privateMB = [math]::Round($agg['anysearch.privateMB'], 1)
      workingSetMB = [math]::Round($agg['anysearch.workingSetMB'], 1)
      perJam = [pscustomobject]@{
        privateMB = & $perJam 'anysearch.privateMB'
        workingSetMB = & $perJam 'anysearch.workingSetMB'
        processCount = & $perJam 'anysearch.processCount' 2
        cmdPrivateMB = & $perJam 'sums.cmdWrappersPrivMB'
        mcpEntryPrivateMB = & $perJam 'sums.mcpEntryPrivMB'
        mcpBridgePrivateMB = & $perJam 'sums.mcpBridgePrivMB'
        mcpDaemonPrivateMB = & $perJam 'sums.mcpDaemonPrivMB'
        ansMcpPairedPrivateMB = & $perJam 'sums.ansMcpPairedPrivMB'
        ansCjsPrivateMB = & $perJam 'sums.ansCjsMcpWithChildPrivMB'
      }
    }
    counts = [pscustomobject]@{
      mcpEntry = ConvertTo-CountOrDecimal ($agg['counts.mcpEntry'])
      mcpBridge = ConvertTo-CountOrDecimal ($agg['counts.mcpBridge'])
      mcpDaemon = ConvertTo-CountOrDecimal ($agg['counts.mcpDaemon'])
      cmdWrappers = ConvertTo-CountOrDecimal ($agg['counts.cmdWrappers'])
      ansMcpPaired = ConvertTo-CountOrDecimal ($agg['counts.ansMcpPaired'])
    }
  }
}

function Write-HumanSummary($Result, [string]$OutPath, [int]$Interval) {
  $lines = @()
  if ($Result.PSObject.Properties['median']) {
    $lines += 'capturedAt=' + $Result.capturedAt
    $lines += 'samples=' + $Result.sampleCount + ' requested=' + $Result.samplesRequested + ' intervalMs=' + $Interval
    $lines += 'n=' + $Result.n + ' (' + $Result.nSource + ') breakdown=' + ($Result.nBreakdown | ConvertTo-Json -Compress -Depth 4)
    if ($Result.nWarning) { $lines += 'nWarning: ' + $Result.nWarning }
    if ($Result.buildInfo) {
      $lines += 'buildInfo: version=' + $Result.buildInfo.version + ' commit=' + $Result.buildInfo.commit + ' builtAt=' + $Result.buildInfo.builtAt + ' path=' + $Result.buildInfo.path
    } else {
      $lines += 'buildInfo: null (' + $Result.buildInfoError + ')'
    }
    $lines += 'repoCommit=' + $(if ($Result.repoCommit) { $Result.repoCommit } else { 'null' })
    $lines += 'node=' + $(if ($Result.node.version) { $Result.node.version } else { 'null' }) + ' path=' + $(if ($Result.node.nodePath) { $Result.node.nodePath } else { 'null' })
    $lines += 'os: version=' + $Result.os.version + ' build=' + $Result.os.build + ' arch=' + $Result.os.processorArchitecture + ' powershell=' + $Result.os.powershellVersion
    $lines += 'median: ' + ($Result.median | ConvertTo-Json -Compress -Depth 6)
    $lines += 'min: ' + ($Result.min | ConvertTo-Json -Compress -Depth 6)
    $lines += 'max: ' + ($Result.max | ConvertTo-Json -Compress -Depth 6)
    $lines += 'median.anysearch: ' + ($Result.median.anysearch | ConvertTo-Json -Compress -Depth 6)
    $lines += 'median.counts: ' + ($Result.median.counts | ConvertTo-Json -Compress -Depth 4)
    if ($Result.sampleErrors -and @($Result.sampleErrors).Count -gt 0) {
      $lines += 'sampleErrors: ' + ((@($Result.sampleErrors) | ForEach-Object { ([string]$_ -replace '\s+', ' ') }) -join '; ')
    }
    $prIssues = @()
    foreach ($s in @($Result.samples)) {
      if ($s.processRecords) {
        if ($s.processRecords.error) { $prIssues += ('sample ' + $s.capturedAt + ' error=' + $s.processRecords.error) }
        if ($s.processRecords.cleanupWarning) { $prIssues += ('sample ' + $s.capturedAt + ' cleanupWarning=' + $s.processRecords.cleanupWarning) }
      }
    }
    if ($prIssues.Count -gt 0) { $lines += 'processRecordsIssues: ' + (($prIssues | ForEach-Object { ([string]$_ -replace '\s+', ' ') }) -join '; ') }
    $prSample = $null
    foreach ($s in @($Result.samples)) {
      if ($s.processRecords -and ($null -eq $prSample -or $s.processRecords.available -or -not $prSample.available)) { $prSample = $s.processRecords }
    }
    if ($prSample) {
      $lines += 'processRecords: available=' + $prSample.available + ' dbPath=' + $(if ($prSample.dbPath) { $prSample.dbPath } else { 'null' }) + ' error=' + $(if ($prSample.error) { $prSample.error } else { 'null' })
    }
    if ($Result.serverJsonError) { $lines += 'serverJsonError: ' + $Result.serverJsonError }
    $lines += 'warnings: ' + @($Result.warnings).Count
  } else {
    $lines += 'capturedAt=' + $Result.capturedAt
    $lines += 'n=' + $Result.n + ' (' + $Result.nSource + ') breakdown=' + ($Result.nBreakdown | ConvertTo-Json -Compress -Depth 4)
    if ($Result.nWarning) { $lines += 'nWarning: ' + $Result.nWarning }
    if ($Result.buildInfo) {
      $lines += 'buildInfo: version=' + $Result.buildInfo.version + ' commit=' + $Result.buildInfo.commit + ' builtAt=' + $Result.buildInfo.builtAt + ' path=' + $Result.buildInfo.path
    } else {
      $lines += 'buildInfo: null (' + $Result.buildInfoError + ')'
    }
    $lines += 'repoCommit=' + $(if ($Result.repoCommit) { $Result.repoCommit } else { 'null' })
    $lines += 'node=' + $(if ($Result.node.version) { $Result.node.version } else { 'null' }) + ' path=' + $(if ($Result.node.nodePath) { $Result.node.nodePath } else { 'null' })
    $lines += 'os: version=' + $Result.os.version + ' build=' + $Result.os.build + ' arch=' + $Result.os.processorArchitecture + ' powershell=' + $Result.os.powershellVersion
    $lines += 'counts: ' + ($Result.counts | ConvertTo-Json -Compress -Depth 4)
    $lines += 'sums: ' + ($Result.sums | ConvertTo-Json -Compress -Depth 4)
    $lines += 'averages: ' + ($Result.averages | ConvertTo-Json -Compress -Depth 4)
    $lines += 'anysearch: ' + ($Result.anysearch | ConvertTo-Json -Compress -Depth 6)
    $lines += 'excluded: ' + ($Result.excluded | ConvertTo-Json -Compress -Depth 6)
    $lines += 'pairs=' + @($Result.pairs).Count + ' entries=' + @($Result.entries).Count + ' daemons=' + @($Result.daemons).Count + ' bridges=' + @($Result.bridges).Count + ' standalone=' + @($Result.standalone).Count
    $pr = $Result.processRecords
    $prOpen = if ($pr.openByEntry) { $pr.openByEntry | ConvertTo-Json -Compress -Depth 4 } else { 'null' }
    $prMcpOpen = if ($null -ne $pr.mcpOpen) { $pr.mcpOpen } else { 'null' }
    $prMcpEnded = if ($null -ne $pr.mcpEnded) { $pr.mcpEnded } else { 'null' }
    $prTotal = if ($null -ne $pr.totalRows) { $pr.totalRows } else { 'null' }
    $prError = if ($pr.error) { ' error=' + $pr.error } else { '' }
    $prCleanup = if ($pr.cleanupWarning) { ' cleanupWarning=' + $pr.cleanupWarning } else { '' }
    $prCliMatch = if ($null -ne $pr.cliOpenMatchesAnysearch) { $pr.cliOpenMatchesAnysearch } else { 'null' }
    $lines += 'processRecords: available=' + $pr.available + ' dbPath=' + $(if ($pr.dbPath) { $pr.dbPath } else { 'null' }) + ' openByEntry=' + $prOpen + ' mcpOpen=' + $prMcpOpen + ' mcpEnded=' + $prMcpEnded + ' totalRows=' + $prTotal + ' cliOpenMatchesAnysearch=' + $prCliMatch + $prError + $prCleanup
    $lines += 'discovery: dir=' + $Result.discovery.dir + ' exists=' + $Result.discovery.exists + ' files=' + @($Result.discovery.files).Count
    $sj = if ($null -ne $Result.serverJson) { $Result.serverJson | ConvertTo-Json -Compress -Depth 4 } else { 'null' }
    $sjAlive = if ($null -ne $Result.serverJsonPidAlive) { $Result.serverJsonPidAlive } else { 'null' }
    $sjError = if ($Result.serverJsonError) { ' error=' + $Result.serverJsonError } else { '' }
    $lines += 'serverJson: ' + $sj + ' pidAlive=' + $sjAlive + $sjError
    $lines += 'ports: ' + @($Result.ports).Count + ' lines'
    $lines += 'warnings: ' + @($Result.warnings).Count
  }
  if ($OutPath) { $lines += 'wrote: ' + $OutPath }
  Write-StdoutUtf8 ($lines -join "`n")
}

$exitCode = 0
try {
  $sampleList = New-Object System.Collections.Generic.List[object]
  $sampleErrors = @()
  $cachedProcessRecords = $null
  for ($s = 0; $s -lt $Samples; $s++) {
    if ($s -gt 0 -and $IntervalMs -gt 0) { Start-Sleep -Milliseconds $IntervalMs }
    try {
      $passCache = if ($cachedProcessRecords -and $cachedProcessRecords.available) { $cachedProcessRecords } else { $null }
      $snap = Get-Snapshot $ansDir $NOverride $passCache
      if ($null -eq $cachedProcessRecords -or -not $cachedProcessRecords.available) { $cachedProcessRecords = $snap.processRecords }
      $sampleList.Add($snap)
    } catch {
      $sampleErrors += ('sample ' + ($s + 1) + ' failed: ' + $_.Exception.Message)
      if ($sampleList.Count -eq 0) { throw }
    }
  }
  if ($sampleList.Count -eq 0) { throw 'no samples captured' }

  if ($Samples -eq 1) {
    $result = $sampleList[0]
  } else {
    $first = $sampleList[0]
    $sampleArray = @($sampleList.ToArray())
    $mergedWarnings = New-Object System.Collections.Generic.List[string]
    foreach ($sample in $sampleArray) {
      foreach ($w in @($sample.warnings)) {
        if ($null -eq $w) { continue }
        $text = [string]$w
        if (-not $mergedWarnings.Contains($text)) { $mergedWarnings.Add($text) }
      }
    }
    $medianStats = Get-KeyStats $sampleArray 'median' $first.n
    $minStats = Get-KeyStats $sampleArray 'min' $first.n
    $maxStats = Get-KeyStats $sampleArray 'max' $first.n
    $result = [pscustomobject]@{
      capturedAt = $first.capturedAt
      n = $first.n
      nSource = $first.nSource
      nBreakdown = $first.nBreakdown
      nWarning = $first.nWarning
      warnings = @($mergedWarnings.ToArray())
      serverJsonError = $first.serverJsonError
      commit = $first.commit
      buildInfo = $first.buildInfo
      buildInfoError = $first.buildInfoError
      repoCommit = $first.repoCommit
      node = $first.node
      os = $first.os
      sampleCount = $sampleList.Count
      samplesRequested = $Samples
      intervalMs = $IntervalMs
      samples = $sampleArray
      sampleErrors = @($sampleErrors)
      median = $medianStats
      min = $minStats
      max = $maxStats
      notes = @($first.notes)
    }
  }

  $json = $result | ConvertTo-Json -Depth 12
  if ([string]::IsNullOrWhiteSpace($json)) { throw 'empty JSON output' }

  if ($OutJson) {
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    $tmpPath = $OutJson + '.tmp'
    try {
      [System.IO.File]::WriteAllText($tmpPath, $json, $utf8NoBom)
      Move-Item -LiteralPath $tmpPath -Destination $OutJson -Force
    } catch {
      if (Test-Path -LiteralPath $tmpPath) { Remove-Item -LiteralPath $tmpPath -Force -ErrorAction SilentlyContinue }
      throw
    }
  }

  if ($JsonOnly) {
    Write-StdoutUtf8 $json
  } else {
    Write-HumanSummary $result $OutJson $IntervalMs
  }
  if ($sampleErrors.Count -gt 0) {
    [Console]::Error.WriteLine('collect-mcp-processes: ' + $sampleErrors.Count + ' sample(s) failed')
    $exitCode = 1
  }
  $cleanupWarnings = @()
  if ($result.PSObject.Properties['samples']) {
    foreach ($s in @($result.samples)) {
      if ($s.processRecords -and $s.processRecords.cleanupWarning) { $cleanupWarnings += [string]$s.processRecords.cleanupWarning }
    }
  } elseif ($result.PSObject.Properties['processRecords'] -and $result.processRecords.cleanupWarning) {
    $cleanupWarnings += [string]$result.processRecords.cleanupWarning
  }
  if ($cleanupWarnings.Count -gt 0) {
    [Console]::Error.WriteLine('collect-mcp-processes: temp DB copy cleanup failed: ' + ($cleanupWarnings -join '; '))
    $exitCode = 1
  }
} catch {
  [Console]::Error.WriteLine('collect-mcp-processes: ' + $_.Exception.Message)
  $exitCode = 1
}
exit $exitCode
