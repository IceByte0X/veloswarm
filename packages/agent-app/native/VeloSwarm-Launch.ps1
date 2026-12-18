param(
  [int]$AppPort = 47832,
  [switch]$BrowserOnly
)

$ErrorActionPreference = "SilentlyContinue"
Add-Type -AssemblyName System.Windows.Forms

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$installDir = (Resolve-Path (Join-Path $scriptDir "..")).Path
$daemonScript = Join-Path $installDir "daemon\daemon.mjs"
$serverScript = Join-Path $installDir "app\server.mjs"
$trayScript = Join-Path $scriptDir "win-tray.ps1"
$bundledNode = Join-Path $installDir "runtime\node.exe"
$stateDir = Join-Path $env:USERPROFILE ".synapse-agent"
$appPidPath = Join-Path $stateDir "win-app-server.pid"
$consoleUrl = "http://127.0.0.1:$AppPort"

if (-not (Test-Path $stateDir)) {
  New-Item -ItemType Directory -Path $stateDir -Force | Out-Null
}

function Resolve-NodeExe {
  if (Test-Path $bundledNode) {
    return $bundledNode
  }
  $cmd = Get-Command node -ErrorAction SilentlyContinue
  if ($cmd -and (Test-Path $cmd.Source)) {
    return $cmd.Source
  }
  return $null
}

function Test-ConsoleReady {
  try {
    $resp = Invoke-WebRequest -Uri "$consoleUrl/api/bootstrap" -UseBasicParsing -TimeoutSec 2
    return ($resp.StatusCode -eq 200)
  } catch {
    return $false
  }
}

function Open-DesktopWindow {
  if (-not $BrowserOnly) {
    $browsers = @(
      (Join-Path ${env:ProgramFiles(x86)} "Microsoft\Edge\Application\msedge.exe"),
      (Join-Path $env:ProgramFiles "Microsoft\Edge\Application\msedge.exe"),
      (Join-Path $env:ProgramFiles "Google\Chrome\Application\chrome.exe"),
      (Join-Path ${env:ProgramFiles(x86)} "Google\Chrome\Application\chrome.exe")
    )
    foreach ($b in $browsers) {
      if ($b -and (Test-Path $b)) {
        $profileDir = Join-Path $env:LOCALAPPDATA "VeloSwarm\WebProfile"
        Start-Process -FilePath $b -ArgumentList "--app=$consoleUrl", "--user-data-dir=`"$profileDir`"", "--window-size=1360,860"
        return
      }
    }
  }
  Start-Process $consoleUrl
}

$nodeExe = Resolve-NodeExe
if (-not $nodeExe) {
  $res = [System.Windows.Forms.MessageBox]::Show(
    "VeloSwarm requires Node.js 20 or later (no bundled runtime detected).`n`nOpen https://nodejs.org to download Node.js LTS now?",
    "VeloSwarm - Node.js Required",
    [System.Windows.Forms.MessageBoxButtons]::YesNo,
    [System.Windows.Forms.MessageBoxIcon]::Information
  )
  if ($res -eq [System.Windows.Forms.DialogResult]::Yes) {
    Start-Process "https://nodejs.org/"
  }
  exit 1
}

$serverPid = 0
if (-not (Test-ConsoleReady)) {
  if (Test-Path $daemonScript) {
    $env:SYNAPSE_DAEMON_ENTRY = $daemonScript
  }
  $proc = Start-Process -FilePath $nodeExe -ArgumentList "`"$serverScript`"", "--port=$AppPort", "--headless" -WorkingDirectory $installDir -WindowStyle Hidden -PassThru
  if ($proc) {
    $serverPid = $proc.Id
    Set-Content -Path $appPidPath -Value "$serverPid" -Encoding ASCII
  }

  for ($i = 0; $i -lt 40; $i++) {
    if (Test-ConsoleReady) { break }
    Start-Sleep -Milliseconds 250
  }
}

if (Test-Path $trayScript) {
  Start-Process -FilePath "powershell.exe" -ArgumentList "-NoProfile", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-File", "`"$trayScript`"", "-ConsoleUrl", "`"$consoleUrl`"", "-DaemonScript", "`"$daemonScript`"", "-ServerScript", "`"$serverScript`"", "-NodeExe", "`"$nodeExe`"", "-AppServerPid", "$serverPid" -WindowStyle Hidden
}

Open-DesktopWindow
