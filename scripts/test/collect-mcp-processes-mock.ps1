param([string]$Scenario, [string]$Extra = '')

$global:FakeProcs = @()
$global:FakeNetstat = @()
$global:Scenario = $Scenario
$global:MainQueryCount = 0

function New-FakeProc([string]$Name, [int]$ProcId, [int]$ParentId, [string]$Cmd, [double]$WsMB, [double]$PrivMB) {
  return [pscustomobject]@{
    Name = $Name
    ProcessId = $ProcId
    ParentProcessId = $ParentId
    CommandLine = $Cmd
    CreationDate = (Get-Date).AddMinutes(-10)
    WorkingSetSize = [int64]($WsMB * 1MB)
    PrivatePageCount = [int64]($PrivMB * 1MB)
  }
}

function Get-CimInstance {
  param([string]$ClassName, [string]$Filter, $Property, $ErrorAction)
  if ($ClassName -eq 'Win32_OperatingSystem') {
    return [pscustomobject]@{ Caption = 'Mock Windows'; Version = '10.0.0'; BuildNumber = '1'; OSArchitecture = '64-bit' }
  }
  if ($ClassName -eq 'Win32_Process') {
    if ($Filter -match 'ProcessId=(\d+)') {
      $target = [int]$Matches[1]
      return @($global:FakeProcs | Where-Object { $_.ProcessId -eq $target })
    }
    if ($Filter -match "Name='node.exe' OR Name='cmd.exe' OR Name='Capy.exe'") {
      # Get-Snapshot runs this main Win32_Process query once per sample; sample-failure fails the second sample.
      $global:MainQueryCount += 1
      if ($global:Scenario -eq 'sample-failure' -and $global:MainQueryCount -ge 2) {
        throw 'simulated CIM failure'
      }
      if ($global:Scenario -eq 'sample-n-change' -and $global:MainQueryCount -ge 2) {
        return @($global:FakeProcs | Where-Object { $_.Name -in @('node.exe', 'cmd.exe', 'Capy.exe') -and $_.ProcessId -notin @(200, 201) })
      }
      return @($global:FakeProcs | Where-Object { $_.Name -in @('node.exe', 'cmd.exe', 'Capy.exe') })
    }
    if ($Filter -match '1mcp') {
      return @($global:FakeProcs | Where-Object { $_.Name -like '1mcp*' -or ($_.CommandLine -and $_.CommandLine -match '1mcp') })
    }
    throw ('[' + $global:Scenario + '] unexpected Win32_Process filter: ' + $Filter)
  }
  throw ('[' + $global:Scenario + '] unexpected CIM class: ' + $ClassName)
}

function netstat {
  param([Parameter(ValueFromRemainingArguments = $true)]$Rest)
  return @($global:FakeNetstat)
}

function Get-Process {
  param([int]$Id, [string]$Name, $ErrorAction)
  if ($Name -eq 'node') { return $null }
  if ($Id -gt 0) { return $null }
  throw ('[' + $global:Scenario + '] unexpected Get-Process call: Id=' + $Id + ' Name=' + $Name)
}

function Get-Command {
  param([string]$Name, [string]$CommandType, $ErrorAction)
  if ($Name -eq 'node') {
    if ($env:ANS_MOCK_NODE) { return [pscustomobject]@{ Source = $env:ANS_MOCK_NODE } }
    return $null
  }
  if ($Name -eq 'npm') { return $null }
  throw ('[' + $global:Scenario + '] unexpected Get-Command: ' + $Name)
}

function git {
  param([Parameter(ValueFromRemainingArguments = $true)]$Rest)
  $global:LASTEXITCODE = 0
  return 'mockcommit'
}

$capy = New-FakeProc 'Capy.exe' 1 0 '"C:\Capy\Capy.exe"' 200 250
$ansCjs = 'node "C:\npm\node_modules\@anysearch-cli\cli\bin\ans.cjs" mcp'
$ansMcp = 'node "C:\npm\node_modules\@anysearch-cli\cli\bin\ans-mcp.cjs"'
$cmdLine = 'cmd.exe /d /s /c "C:\npm\ans.cmd mcp"'

switch ($Scenario) {
  'phase0-cmd' {
    $global:FakeProcs = @(
      $capy,
      (New-FakeProc 'cmd.exe' 100 1 $cmdLine 1 2.5),
      (New-FakeProc 'node.exe' 101 100 $ansCjs 10 50),
      (New-FakeProc 'node.exe' 102 101 $ansMcp 20 65),
      (New-FakeProc 'cmd.exe' 200 1 $cmdLine 1 2.5),
      (New-FakeProc 'node.exe' 201 200 $ansCjs 10 50),
      (New-FakeProc 'node.exe' 202 201 $ansMcp 20 65)
    )
  }
  'phase0-nocmd' {
    $global:FakeProcs = @(
      $capy,
      (New-FakeProc 'node.exe' 101 1 $ansCjs 10 50),
      (New-FakeProc 'node.exe' 102 101 $ansMcp 20 65),
      (New-FakeProc 'node.exe' 201 1 $ansCjs 10 50),
      (New-FakeProc 'node.exe' 202 201 $ansMcp 20 65)
    )
  }
  'phase1-cmd' {
    $global:FakeProcs = @(
      $capy,
      (New-FakeProc 'cmd.exe' 100 1 $cmdLine 1 2.5),
      (New-FakeProc 'node.exe' 101 100 $ansCjs 10 67),
      (New-FakeProc 'cmd.exe' 200 1 $cmdLine 1 2.5),
      (New-FakeProc 'node.exe' 201 200 $ansCjs 10 67)
    )
  }
  'phase2b-cmd' {
    $global:FakeProcs = @(
      $capy,
      (New-FakeProc 'cmd.exe' 100 1 $cmdLine 1 2.5),
      (New-FakeProc 'node.exe' 101 100 ($ansMcp + ' --bridge') 10 30),
      (New-FakeProc 'cmd.exe' 200 1 $cmdLine 1 2.5),
      (New-FakeProc 'node.exe' 201 200 ($ansMcp + ' --bridge') 10 30),
      (New-FakeProc 'node.exe' 301 1 ($ansMcp + ' --transport http --daemon') 20 70)
    )
  }
  'phase2b-direct' {
    $global:FakeProcs = @(
      $capy,
      (New-FakeProc 'node.exe' 101 1 ($ansMcp + ' --bridge') 10 30),
      (New-FakeProc 'node.exe' 201 1 ($ansMcp + ' --bridge') 10 30),
      (New-FakeProc 'node.exe' 301 1 ($ansMcp + ' --transport http --daemon') 20 70)
    )
  }
  'phase2b-entry-script' {
    $global:FakeProcs = @(
      $capy,
      (New-FakeProc 'cmd.exe' 100 1 'cmd.exe /d /s /c "C:\npm\ans-mcp.cmd --bridge"' 1 2.5),
      (New-FakeProc 'node.exe' 101 100 ($ansMcp + ' --bridge') 10 30),
      (New-FakeProc 'cmd.exe' 200 1 'cmd.exe /d /s /c "C:\npm\ans-mcp.cmd --bridge"' 1 2.5),
      (New-FakeProc 'node.exe' 201 200 ($ansMcp + ' --bridge') 10 30),
      (New-FakeProc 'node.exe' 301 101 'node "C:\npm\node_modules\@anysearch-cli\cli\mcp\dist\index.js" --transport http --daemon' 20 70)
    )
  }
  'phase2b-dev-tsx' {
    $global:FakeProcs = @(
      $capy,
      (New-FakeProc 'node.exe' 101 1 'node --import tsx D:\repo\apps\mcp\src\index.ts --bridge' 10 30),
      (New-FakeProc 'node.exe' 201 1 'node --import tsx D:\repo\apps\mcp\src\index.ts --bridge' 10 30),
      (New-FakeProc 'node.exe' 301 101 'node --import tsx D:\repo\apps\mcp\src\index.ts --transport http --daemon' 20 70)
    )
  }
  'phase2b-entry-script-pure' {
    $global:FakeProcs = @(
      $capy,
      (New-FakeProc 'node.exe' 101 1 'node "C:\npm\node_modules\@anysearch-cli\cli\mcp\dist\index.js" --bridge' 10 30),
      (New-FakeProc 'node.exe' 201 1 'node "C:\npm\node_modules\@anysearch-cli\cli\mcp\dist\index.js" --bridge' 10 30),
      (New-FakeProc 'node.exe' 301 101 'node "C:\npm\node_modules\@anysearch-cli\cli\mcp\dist\index.js" --transport http --daemon' 20 70)
    )
  }
  'phase2b-mcp-package' {
    $global:FakeProcs = @(
      $capy,
      (New-FakeProc 'node.exe' 101 1 'node "C:\npm\node_modules\@anysearch-cli\mcp\dist\index.js" --bridge' 10 30),
      (New-FakeProc 'node.exe' 201 1 'node "C:\npm\node_modules\@anysearch-cli\mcp\dist\index.js" --bridge' 10 30),
      (New-FakeProc 'node.exe' 301 101 'node "C:\npm\node_modules\@anysearch-cli\mcp\dist\index.js" --transport http --daemon' 20 70)
    )
  }
  'phase2b-dev-dist' {
    $global:FakeProcs = @(
      $capy,
      (New-FakeProc 'node.exe' 101 1 'node D:\repo\apps\mcp\dist\index.js --bridge' 10 30),
      (New-FakeProc 'node.exe' 201 1 'node D:\repo\apps\mcp\dist\index.js --bridge' 10 30),
      (New-FakeProc 'node.exe' 301 101 'node D:\repo\apps\mcp\dist\index.js --transport http --daemon' 20 70)
    )
  }
  'phase2b-anscjs-bridge' {
    $global:FakeProcs = @(
      $capy,
      (New-FakeProc 'node.exe' 101 1 ($ansCjs + ' --bridge') 10 30),
      (New-FakeProc 'node.exe' 201 1 ($ansCjs + ' --bridge') 10 30),
      (New-FakeProc 'node.exe' 301 101 'node "C:\npm\node_modules\@anysearch-cli\cli\mcp\dist\index.js" --transport http --daemon' 20 70)
    )
  }
  'phase2b-anscjs-bridge-cmd' {
    $global:FakeProcs = @(
      $capy,
      (New-FakeProc 'cmd.exe' 100 1 'cmd.exe /d /s /c "C:\npm\ans.cmd mcp --bridge"' 1 1),
      (New-FakeProc 'node.exe' 101 100 ($ansCjs + ' --bridge') 10 30),
      (New-FakeProc 'node.exe' 301 101 'node "C:\npm\node_modules\@anysearch-cli\cli\mcp\dist\index.js" --transport http --daemon' 20 70)
    )
  }
  'direct-stdio' {
    $global:FakeProcs = @(
      $capy,
      (New-FakeProc 'node.exe' 101 1 $ansMcp 10 60),
      (New-FakeProc 'cmd.exe' 2 1 'cmd.exe /d /s /c "C:\npm\ans-mcp.cmd"' 1 2.5),
      (New-FakeProc 'node.exe' 201 2 $ansMcp 10 60)
    )
  }
  'standalone' {
    $global:FakeProcs = @(
      $capy,
      (New-FakeProc 'powershell.exe' 5 1 'powershell.exe -File probe.ps1' 10 20),
      (New-FakeProc 'node.exe' 101 5 $ansMcp 10 60)
    )
  }
  'excluded' {
    $global:FakeProcs = @(
      $capy,
      (New-FakeProc 'cmd.exe' 100 1 $cmdLine 1 2.5),
      (New-FakeProc 'node.exe' 101 100 $ansCjs 10 50),
      (New-FakeProc 'node.exe' 401 1 'node C:\tools\context-mode\index.js' 10 40),
      (New-FakeProc '1mcp-win32-x64.exe' 501 1 'C:\tools\1mcp\1mcp-win32-x64.exe' 5 20),
      (New-FakeProc 'node.exe' 601 1 'node C:\npm\node_modules\@anysearch-cli\cli\bin\ans-plugin-server.cjs' 10 30),
      (New-FakeProc 'node.exe' 701 1 'node C:\npm\node_modules\@anysearch-cli\cli\bin\ans-hook-claude.cjs' 5 10),
      (New-FakeProc 'node.exe' 801 1 'node C:\tools\other\mcp\dist\index.js --transport http --daemon' 10 40),
      (New-FakeProc 'node.exe' 802 1 'node C:\tools\other\cli\mcp\dist\index.js --transport http --daemon' 10 40)
    )
  }
  'http-standalone' {
    $global:FakeProcs = @(
      $capy,
      (New-FakeProc 'node.exe' 101 1 ($ansCjs + ' --transport http') 10 50),
      (New-FakeProc 'node.exe' 201 1 ($ansMcp + ' --transport http') 10 60)
    )
  }
  'daemon-cjs' {
    $global:FakeProcs = @(
      $capy,
      (New-FakeProc 'node.exe' 101 1 ($ansCjs + ' --daemon') 10 50),
      (New-FakeProc 'node.exe' 201 1 ($ansMcp + ' --transport http --daemon') 20 70)
    )
  }
  'daemon-cmd' {
    $global:FakeProcs = @(
      $capy,
      (New-FakeProc 'cmd.exe' 100 1 'cmd.exe /d /s /c "C:\npm\ans-mcp.cmd --transport http --daemon"' 1 2.5),
      (New-FakeProc 'node.exe' 101 100 ($ansMcp + ' --transport http --daemon') 20 70)
    )
  }
  'bridge-http-cmd' {
    $global:FakeProcs = @(
      $capy,
      (New-FakeProc 'cmd.exe' 100 1 'cmd.exe /d /s /c "C:\npm\ans-mcp.cmd --transport http --bridge"' 1 2.5),
      (New-FakeProc 'node.exe' 101 100 ($ansMcp + ' --transport http --bridge') 10 30)
    )
  }
  'oneMcp-false-positive' {
    $global:FakeProcs = @(
      $capy,
      (New-FakeProc 'cmd.exe' 100 1 'cmd.exe /d /s /c "C:\tmp\11mcp-test\ans.cmd mcp"' 1 2.5),
      (New-FakeProc 'node.exe' 101 100 'node "C:\tmp\11mcp-test\ans.cjs" mcp' 10 50),
      (New-FakeProc 'node.exe' 201 1 'node "C:\Users\u1mcp\ans-mcp.cjs"' 10 60),
      (New-FakeProc 'node.exe' 301 1 'node "C:\tmp\1mcp-test\ans.cjs" mcp' 10 50),
      (New-FakeProc 'node.exe' 401 1 'node "C:\Users\1mcp.user\ans-mcp.cjs"' 10 60)
    )
  }
  'ports' {
    $global:FakeProcs = @($capy)
    $global:FakeNetstat = @(
      'TCP    127.0.0.1:3001         0.0.0.0:0              LISTENING       1234',
      'TCP    127.0.0.1:4000         127.0.0.1:3001         ESTABLISHED     1234',
      'TCP    127.0.0.1:33333        0.0.0.0:0              LISTENING       5678',
      'UDP    0.0.0.0:3001           *:*                                    1234'
    )
  }
  'ports-url' {
    $global:FakeProcs = @($capy)
    $global:FakeNetstat = @(
      'TCP    127.0.0.1:3101         0.0.0.0:0              LISTENING       1234',
      'TCP    127.0.0.1:3102         0.0.0.0:0              LISTENING       1234'
    )
  }
  'sample-failure' {
    $global:FakeProcs = @(
      $capy,
      (New-FakeProc 'cmd.exe' 100 1 $cmdLine 1 2.5),
      (New-FakeProc 'node.exe' 101 100 $ansCjs 10 67)
    )
  }
  'sample-n-change' {
    $global:FakeProcs = @(
      $capy,
      (New-FakeProc 'cmd.exe' 100 1 $cmdLine 1 2.5),
      (New-FakeProc 'node.exe' 101 100 $ansCjs 10 67),
      (New-FakeProc 'cmd.exe' 200 1 $cmdLine 1 2.5),
      (New-FakeProc 'node.exe' 201 200 $ansCjs 10 67)
    )
  }
  'bridge-cjs-direct' {
    $global:FakeProcs = @(
      $capy,
      (New-FakeProc 'node.exe' 101 1 ($ansCjs + ' --bridge') 10 30)
    )
  }
  'build-info-conflict' {
    $global:FakeProcs = @($capy)
  }
  'entry-script-root' {
    $global:FakeProcs = @($capy)
  }
  'process-records' {
    $global:FakeProcs = @(
      $capy,
      (New-FakeProc 'cmd.exe' 100 1 $cmdLine 1 2.5),
      (New-FakeProc 'node.exe' 101 100 $ansCjs 10 67),
      (New-FakeProc 'node.exe' 102 101 $ansMcp 20 65),
      (New-FakeProc 'node.exe' 999 5 $ansMcp 10 60)
    )
  }
  default { throw "unknown scenario: $Scenario" }
}

$tempHome = Join-Path ([System.IO.Path]::GetTempPath()) ('ans-measure-mock-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tempHome -Force | Out-Null
$oldUserProfile = $env:USERPROFILE
$oldHome = $env:HOME
$oldAppData = $env:APPDATA
$oldAnsDbPath = $env:ANS_DB_PATH
$env:USERPROFILE = $tempHome
$env:HOME = $tempHome
$env:APPDATA = $tempHome
$env:ANS_DB_PATH = Join-Path $tempHome 'no-such-ans.db'
if ($Scenario -eq 'ports-url') {
  $mcpDir = Join-Path $tempHome '.ans\mcp'
  New-Item -ItemType Directory -Path $mcpDir -Force | Out-Null
  [System.IO.File]::WriteAllText((Join-Path $mcpDir 'default.json'), '{"url":"localhost:3101"}')
  [System.IO.File]::WriteAllText((Join-Path $tempHome '.ans\server.json'), '{"url":"http://localhost:3102"}')
}
if ($Scenario -eq 'build-info-conflict') {
  $rootA = Join-Path $tempHome 'cli-a'
  $rootB = Join-Path $tempHome 'cli-b'
  foreach ($r in @($rootA, $rootB)) {
    New-Item -ItemType Directory -Path (Join-Path $r 'dist') -Force | Out-Null
    [System.IO.File]::WriteAllText((Join-Path $r 'package.json'), '{"name":"@anysearch-cli/cli"}')
  }
  [System.IO.File]::WriteAllText((Join-Path $rootA 'dist\build-info.json'), '{"version":"1.0.0","commit":"aaa","builtAt":"2026-01-01T00:00:00Z"}')
  [System.IO.File]::WriteAllText((Join-Path $rootB 'dist\build-info.json'), '{"version":"2.0.0","commit":"bbb","builtAt":"2026-01-02T00:00:00Z"}')
  $global:FakeProcs += @(
    (New-FakeProc 'node.exe' 101 1 ('node "' + (Join-Path $rootA 'bin\ans.cjs') + '" mcp') 10 50),
    (New-FakeProc 'node.exe' 201 1 ('node "' + (Join-Path $rootB 'bin\ans.cjs') + '" mcp') 10 50)
  )
}
if ($Scenario -eq 'entry-script-root') {
  $cliRoot = Join-Path $tempHome 'node_modules\@anysearch-cli\cli'
  New-Item -ItemType Directory -Path (Join-Path $cliRoot 'dist') -Force | Out-Null
  New-Item -ItemType Directory -Path (Join-Path $cliRoot 'mcp\dist') -Force | Out-Null
  [System.IO.File]::WriteAllText((Join-Path $cliRoot 'package.json'), '{"name":"@anysearch-cli/cli"}')
  [System.IO.File]::WriteAllText((Join-Path $cliRoot 'dist\build-info.json'), '{"version":"1.2.3","commit":"abc123","builtAt":"2026-01-01T00:00:00Z"}')
  $entry = Join-Path $cliRoot 'mcp\dist\index.js'
  $global:FakeProcs += @(
    (New-FakeProc 'node.exe' 101 1 ('node "' + $entry + '" --bridge') 10 30),
    (New-FakeProc 'node.exe' 301 101 ('node "' + $entry + '" --transport http --daemon') 20 70)
  )
}
if ($Scenario -eq 'process-records') {
  if ($env:ANS_MOCK_DB) { $env:ANS_DB_PATH = $env:ANS_MOCK_DB }
  if ($env:ANS_MOCK_BETTER_SQLITE) {
    $cliRoot = Join-Path $tempHome 'npm\node_modules\@anysearch-cli\cli'
    New-Item -ItemType Directory -Path $cliRoot -Force | Out-Null
    [System.IO.File]::WriteAllText((Join-Path $cliRoot 'package.json'), '{"name":"@anysearch-cli/cli"}')
    $bsDir = Join-Path $cliRoot 'node_modules\better-sqlite3'
    New-Item -ItemType Directory -Path (Split-Path -Parent $bsDir) -Force | Out-Null
    New-Item -ItemType Junction -Path $bsDir -Target $env:ANS_MOCK_BETTER_SQLITE -Force | Out-Null
  }
}

$code = 0
try {
  $target = Join-Path (Split-Path -Parent $PSScriptRoot) 'collect-mcp-processes.ps1'
  $argList = @('-Json')
  if ($Extra) { $argList += ($Extra -split ' ' | Where-Object { $_ -ne '' }) }
  & $target @argList
  $code = $LASTEXITCODE
} catch {
  [Console]::Error.WriteLine('mock failed: ' + $_.Exception.Message)
  $code = 1
} finally {
  if ($tempHome) {
    if ($null -ne $oldUserProfile) { $env:USERPROFILE = $oldUserProfile } else { Remove-Item Env:\USERPROFILE -ErrorAction SilentlyContinue }
    if ($null -ne $oldHome) { $env:HOME = $oldHome } else { Remove-Item Env:\HOME -ErrorAction SilentlyContinue }
    if ($null -ne $oldAppData) { $env:APPDATA = $oldAppData } else { Remove-Item Env:\APPDATA -ErrorAction SilentlyContinue }
    if ($null -ne $oldAnsDbPath) { $env:ANS_DB_PATH = $oldAnsDbPath } else { Remove-Item Env:\ANS_DB_PATH -ErrorAction SilentlyContinue }
    Remove-Item -LiteralPath $tempHome -Recurse -Force -ErrorAction SilentlyContinue
  }
}
exit $code
