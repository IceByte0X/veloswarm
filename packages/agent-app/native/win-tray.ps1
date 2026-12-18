param(
  [string]$ConsoleUrl = "http://127.0.0.1:47832",
  [string]$DaemonScript = "",
  [string]$ServerScript = "",
  [string]$NodeExe = "",
  [int]$AppServerPid = 0
)

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

# Single-instance guard so re-opening VeloSwarm never duplicates the tray icon
$createdNew = $false
$trayMutex = New-Object System.Threading.Mutex($true, "Local\VeloSwarmTrayMutex", [ref]$createdNew)
if (-not $createdNew) {
  exit 0
}

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$stateDir = Join-Path $env:USERPROFILE ".synapse-agent"
$statePath = Join-Path $stateDir "daemon.json"
$appPidPath = Join-Path $stateDir "win-app-server.pid"

function Resolve-NodeBinary {
  if ($NodeExe -and (Test-Path $NodeExe)) { return $NodeExe }
  $bundled = Join-Path $scriptDir "..\runtime\node.exe"
  if (Test-Path $bundled) { return (Resolve-Path $bundled).Path }
  $cmd = Get-Command node -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  return "node"
}

function Resolve-DaemonScript {
  if ($DaemonScript -and (Test-Path $DaemonScript)) { return $DaemonScript }
  $candidates = @(
    (Join-Path $scriptDir "..\daemon\daemon.mjs"),
    (Join-Path $scriptDir "..\..\agent-daemon\dist\daemon.mjs")
  )
  foreach ($c in $candidates) {
    if (Test-Path $c) { return (Resolve-Path $c).Path }
  }
  return $null
}

function Open-VeloSwarmWindow {
  param([switch]$BrowserTab)
  if (-not $BrowserTab) {
    $browsers = @(
      (Join-Path ${env:ProgramFiles(x86)} "Microsoft\Edge\Application\msedge.exe"),
      (Join-Path $env:ProgramFiles "Microsoft\Edge\Application\msedge.exe"),
      (Join-Path $env:ProgramFiles "Google\Chrome\Application\chrome.exe"),
      (Join-Path ${env:ProgramFiles(x86)} "Google\Chrome\Application\chrome.exe")
    )
    foreach ($b in $browsers) {
      if ($b -and (Test-Path $b)) {
        $profileDir = Join-Path $env:LOCALAPPDATA "VeloSwarm\WebProfile"
        Start-Process -FilePath $b -ArgumentList "--app=$ConsoleUrl", "--user-data-dir=`"$profileDir`"", "--window-size=1360,860"
        return
      }
    }
  }
  Start-Process $ConsoleUrl
}

function Get-DaemonState {
  if (-not (Test-Path $statePath)) { return $null }
  try {
    return Get-Content -Path $statePath -Raw -Encoding UTF8 | ConvertFrom-Json
  } catch {
    return $null
  }
}

function Get-DaemonHealthLabel {
  $state = Get-DaemonState
  $hostAddr = if ($state -and $state.host) { $state.host } else { "127.0.0.1" }
  $port = if ($state -and $state.port) { $state.port } else { 47831 }
  $url = "http://${hostAddr}:${port}/v1/health"
  $headers = @{}
  if ($state -and $state.token) {
    $headers["Authorization"] = "Bearer $($state.token)"
  }
  try {
    $resp = Invoke-RestMethod -Uri $url -Headers $headers -TimeoutSec 2 -Method Get
    if ($resp -and $resp.ok) {
      return "VeloSwarm Daemon: Online v$($resp.version) (:${port}, $($resp.workspaceCount) workspaces)"
    }
  } catch {
    # Offline fallback
  }
  return "VeloSwarm Daemon: Offline (:${port})"
}

$notifyIcon = New-Object System.Windows.Forms.NotifyIcon
$icoPath = Join-Path $scriptDir "VeloSwarm.ico"
if (Test-Path $icoPath) {
  try {
    $notifyIcon.Icon = New-Object System.Drawing.Icon($icoPath)
  } catch {
    $notifyIcon.Icon = [System.Drawing.SystemIcons]::Application
  }
} else {
  $notifyIcon.Icon = [System.Drawing.SystemIcons]::Application
}
$notifyIcon.Text = "VeloSwarm Control Console"
$notifyIcon.Visible = $true

$menu = New-Object System.Windows.Forms.ContextMenuStrip

$statusItem = New-Object System.Windows.Forms.ToolStripMenuItem
$statusItem.Text = Get-DaemonHealthLabel
$statusItem.Enabled = $false
[void]$menu.Items.Add($statusItem)

[void]$menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))

$openAppItem = New-Object System.Windows.Forms.ToolStripMenuItem("Open VeloSwarm")
$openAppItem.Add_Click({
  Open-VeloSwarmWindow
})
[void]$menu.Items.Add($openAppItem)

$openBrowserItem = New-Object System.Windows.Forms.ToolStripMenuItem("Open in Default Browser")
$openBrowserItem.Add_Click({
  Open-VeloSwarmWindow -BrowserTab
})
[void]$menu.Items.Add($openBrowserItem)

$refreshItem = New-Object System.Windows.Forms.ToolStripMenuItem("Refresh Status")
$refreshItem.Add_Click({
  $statusItem.Text = Get-DaemonHealthLabel
})
[void]$menu.Items.Add($refreshItem)

$restartItem = New-Object System.Windows.Forms.ToolStripMenuItem("Restart VeloSwarm Daemon")
$restartItem.Add_Click({
  $state = Get-DaemonState
  if ($state -and $state.pid) {
    try { Stop-Process -Id ([int]$state.pid) -Force -ErrorAction SilentlyContinue } catch {}
  }
  $entry = Resolve-DaemonScript
  if ($entry) {
    $nodeBin = Resolve-NodeBinary
    Start-Process -FilePath $nodeBin -ArgumentList "`"$entry`"" -WindowStyle Hidden
  }
  Start-Sleep -Milliseconds 1200
  $statusItem.Text = Get-DaemonHealthLabel
})
[void]$menu.Items.Add($restartItem)

[void]$menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))

$quitItem = New-Object System.Windows.Forms.ToolStripMenuItem("Quit VeloSwarm")
$quitItem.Add_Click({
  $state = Get-DaemonState
  if ($state -and $state.pid) {
    try { Stop-Process -Id ([int]$state.pid) -Force -ErrorAction SilentlyContinue } catch {}
  }
  $pidToStop = $AppServerPid
  if ($pidToStop -le 0 -and (Test-Path $appPidPath)) {
    try { $pidToStop = [int](Get-Content -Path $appPidPath -Raw).Trim() } catch { $pidToStop = 0 }
  }
  if ($pidToStop -gt 0) {
    try { Stop-Process -Id $pidToStop -Force -ErrorAction SilentlyContinue } catch {}
  }
  if (Test-Path $appPidPath) {
    Remove-Item -Path $appPidPath -Force -ErrorAction SilentlyContinue
  }
  $notifyIcon.Visible = $false
  $notifyIcon.Dispose()
  try { $trayMutex.ReleaseMutex() } catch {}
  $trayMutex.Dispose()
  [System.Windows.Forms.Application]::Exit()
})
[void]$menu.Items.Add($quitItem)

$notifyIcon.ContextMenuStrip = $menu
$notifyIcon.Add_DoubleClick({
  Open-VeloSwarmWindow
})

$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 10000
$timer.Add_Tick({
  $statusItem.Text = Get-DaemonHealthLabel
})
$timer.Start()

[System.Windows.Forms.Application]::Run()
