# daemon/tray.ps1 —— Windows 托盘（零依赖：PowerShell NotifyIcon 托管隐藏的 node daemon）
# 用法：
#   双击 daemon\tray.cmd（无窗口启动）；或
#   powershell -NoProfile -ExecutionPolicy Bypass -File daemon\tray.ps1 [-Port 7331]
# 菜单：打开控制台（双击图标同效）/ 打开工作区 / 打开审校队列 / 状态 / 打开日志 / 重启 daemon / 退出
# 启动时若端口已有 daemon 在跑则「接管显示」（不持有进程，退出只关托盘）；
# 否则拉起隐藏 node 子进程，stdout/stderr 追加到 daemon\.tray-<端口>.log。
# 测试口（无 GUI）：
#   powershell -File daemon\tray.ps1 -TestSpawn -Port 7377   # 拉起(临时db)→等就绪→打印 TEST OK→杀掉
#   powershell -File daemon\tray.ps1 -SmokeGui 3             # 只初始化托盘 GUI，3 秒后自动退出（不杀已连 daemon）
param(
  [int]$Port = 0,          # 0 = 不传 --port，由 daemon 读 config.serve.port（缺省 7331）；显式传 N 才覆盖
  [switch]$TestSpawn,
  [int]$SmokeGui = 0
)
$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot
[System.Net.WebRequest]::DefaultWebProxy = New-Object System.Net.WebProxy
$PortExplicit = ($Port -ge 1)

# 实际端口探测：显式 -Port 优先；否则读 daemon 写的 .serve-port（serve 启动即落盘），缺省 7331
function Get-ServePort {
  $portFile = Join-Path $repoRoot 'daemon\.serve-port'
  if (Test-Path $portFile) {
    $p = 0
    if ([int]::TryParse((Get-Content $portFile -Raw).Trim(), [ref]$p) -and $p -ge 1) { return $p }
  }
  return 7331
}
$legacyLogFile = Join-Path $repoRoot 'daemon\.tray.log'
function Set-PortPaths([int]$p) {
  $script:Port = $p
  $script:base = "http://127.0.0.1:$p"
  # 日志按端口分文件：cmd 的 >> 会独占文件句柄，共用 .tray.log 会让「另一个端口的实例」起不来
  $script:logFile = Join-Path $repoRoot "daemon\.tray-$p.log"
  if (-not (Test-Path $script:logFile) -and (Test-Path $legacyLogFile)) {
    Copy-Item $legacyLogFile $script:logFile -ErrorAction SilentlyContinue
  }
}
if ($PortExplicit) { Set-PortPaths $Port } else { Set-PortPaths (Get-ServePort) }

function Get-Status {
  try { Invoke-RestMethod -Uri "$($script:base)/status" -TimeoutSec 2 } catch { $null }
}

function Get-DaemonPid([int]$p) {
  try {
    $conn = Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $conn) { return 0 }
    $proc = Get-CimInstance Win32_Process -Filter ("ProcessId=" + $conn.OwningProcess) -ErrorAction SilentlyContinue
    if ($proc -and $proc.CommandLine -match 'index\.mjs') { return [int]$conn.OwningProcess }
  } catch { }
  return 0
}

function Test-ActiveJobs($s) {
  if (-not $s) { return $false }
  if ($s.workspace -and $s.workspace.running) { return $true }
  foreach ($q in @($s.queue)) {
    if ($q.state -eq 'queued' -or $q.state -eq 'running') { return $true }
  }
  return $false
}

function Rotate-TrayLog([string]$logPath) {
  try {
    if (-not (Test-Path $logPath)) { return }
    $fi = Get-Item $logPath -ErrorAction SilentlyContinue
    if (-not $fi -or $fi.Length -le 5MB) { return }
    $bak = "$logPath.1"
    for ($i = 0; $i -lt 5; $i++) {
      try {
        if (Test-Path $bak) { Remove-Item $bak -Force -ErrorAction Stop }
        Move-Item $logPath $bak -Force -ErrorAction Stop
        break
      } catch { Start-Sleep -Milliseconds 150 }
    }
  } catch { }
}

function Start-DaemonChild([string]$extraArgs = '') {
  Rotate-TrayLog $script:logFile
  # cmd 包一层做 UTF-8 输出与日志重定向；CreateNoWindow 保持无窗口；端口默认由 daemon 自读（config.serve.port）
  $portArg = if ($PortExplicit) { " --port $($script:Port)" } else { '' }
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $env:ComSpec
  $psi.Arguments = "/c chcp 65001>nul & node daemon/index.mjs serve$portArg $extraArgs >> `"$($script:logFile)`" 2>&1"
  $psi.WorkingDirectory = $repoRoot
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  return [System.Diagnostics.Process]::Start($psi)
}

function Wait-Ready($proc = $null) {
  for ($i = 0; $i -lt 40; $i++) {
    Start-Sleep -Milliseconds 500
    # daemon 可能把端口写到 .serve-port（config.serve.port）——非显式端口时跟随并同步日志路径
    if (-not $PortExplicit) {
      $newPort = Get-ServePort
      if ($newPort -ne $script:Port) { Set-PortPaths $newPort }
    }
    if (Get-Status) { return $true }
    if ($proc -and $proc.HasExited) { return $false }
  }
  return $false
}

function Stop-DaemonChild($proc) {
  if ($proc -and -not $proc.HasExited) {
    & cmd /c taskkill /PID $proc.Id /T /F | Out-Null
  }
}

function Stop-DaemonGraceful($proc = $null, [int]$extPid = 0) {
  if ($script:Port -ge 1) {
    try {
      Invoke-RestMethod -Uri "$($script:base)/shutdown" -Method Post -ContentType 'application/json' -Body '{}' -TimeoutSec 2 | Out-Null
    } catch { }
  }
  for ($i = 0; $i -lt 25; $i++) {
    $stillRunning = $false
    if ($proc -and -not $proc.HasExited) { $stillRunning = $true }
    elseif ($extPid -gt 0 -and (Get-Process -Id $extPid -ErrorAction SilentlyContinue)) { $stillRunning = $true }
    elseif (Get-Status) { $stillRunning = $true }
    if (-not $stillRunning) { return }
    Start-Sleep -Milliseconds 200
  }
  if ($proc -and -not $proc.HasExited) { Stop-DaemonChild $proc; return }
  $targetPid = if ($extPid -gt 0) { $extPid } else { Get-DaemonPid $script:Port }
  if ($targetPid -gt 0) { & cmd /c taskkill /PID $targetPid /T /F | Out-Null }
}

if ($TestSpawn) {
  if (Get-Status) { Write-Output 'TEST SKIP: port already serving'; exit 0 }
  $tmpDb = 'daemon/.tmp-tray-test.db'
  $portFile = Join-Path $repoRoot 'daemon\.serve-port'
  $prevPort = if (Test-Path $portFile) { (Get-Content $portFile -Raw).Trim() } else { $null }   # 测完还原，别把真实端口带偏
  $proc = Start-DaemonChild "--db $tmpDb"
  $ok = Wait-Ready $proc
  $books = -1
  if ($ok) { $s = Get-Status; $books = @($s.books).Count }
  Stop-DaemonGraceful $proc 0
  if ($prevPort) { Set-Content -Path $portFile -Value $prevPort -NoNewline } else { Remove-Item $portFile -ErrorAction SilentlyContinue }
  foreach ($suffix in @('', '-wal', '-shm')) { Remove-Item ($tmpDb + $suffix) -ErrorAction SilentlyContinue }
  if ($ok) { Write-Output "TEST OK: books=$books"; exit 0 }
  Write-Output "TEST FAIL: daemon not ready in 20s (see daemon\.tray-$($script:Port).log)"
  exit 1
}

# 单实例托盘互斥：双击 tray.cmd 两次时只保留一个托盘，防止双图标
$trayMutex = $null
if ($SmokeGui -le 0) {
  $createdNew = $false
  $mutexName = if ($PortExplicit) { "Local\NtrDaemonTray_$($script:Port)" } else { 'Local\NtrDaemonTray_default' }
  $trayMutex = New-Object System.Threading.Mutex($true, $mutexName, [ref]$createdNew)
  if (-not $createdNew) {
    try { $trayMutex.Dispose() } catch { }
    exit 0
  }
}

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

function New-TrayIcon {
  $bmp = New-Object System.Drawing.Bitmap 32, 32
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $brush = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(255, 34, 119, 204))
  $g.FillEllipse($brush, 1, 1, 30, 30)
  $font = New-Object System.Drawing.Font ('Segoe UI', 15, [System.Drawing.FontStyle]::Bold)
  $g.DrawString('N', $font, [System.Drawing.Brushes]::White, 8, 3)
  $g.Dispose()
  $font.Dispose()
  $icon = [System.Drawing.Icon]::FromHandle($bmp.GetHicon())
  $bmp.Dispose()
  return $icon
}

$state = @{ Proc = $null; Attached = $false; NotifiedExit = $false }

$normalIcon = New-TrayIcon

function Format-TrayText([string]$text) {
  if (-not $text) { return '' }
  if ($text.Length -gt 63) { return $text.Substring(0, 63) }
  return $text
}

$notify = New-Object System.Windows.Forms.NotifyIcon
$notify.Icon = $normalIcon
$notify.Text = Format-TrayText "ntr daemon :$($script:Port)"
$notify.Visible = $true

function Set-TrayNormal([string]$suffix = '') {
  $notify.Icon = $normalIcon
  $t = if ($suffix) { "ntr daemon :$($script:Port) ($suffix)" } else { "ntr daemon :$($script:Port)" }
  $notify.Text = Format-TrayText $t
}

function Set-TrayAlert([string]$reason, [System.Drawing.Icon]$icon = [System.Drawing.SystemIcons]::Error) {
  $notify.Icon = $icon
  $notify.Text = Format-TrayText "ntr daemon :$($script:Port) - $reason"
}

function Balloon([string]$title, [string]$text, [System.Windows.Forms.ToolTipIcon]$type = [System.Windows.Forms.ToolTipIcon]::Info) {
  try { $notify.ShowBalloonTip(4000, $title, $text, $type) } catch { }
}

function Confirm-StopActiveJobs([string]$verb) {
  if ($SmokeGui -gt 0) { return $true }
  $s = Get-Status
  if (-not $s -or -not (Test-ActiveJobs $s)) { return $true }
  $res = [System.Windows.Forms.MessageBox]::Show(
    "当前有翻译或后台任务正在执行，确定要${verb}吗？`r`n（确认后将先请求优雅退出并保存已完成进度）",
    'ntr daemon',
    [System.Windows.Forms.MessageBoxButtons]::YesNo,
    [System.Windows.Forms.MessageBoxIcon]::Warning
  )
  return ($res -eq [System.Windows.Forms.DialogResult]::Yes)
}

function Open-DaemonUrl([string]$suffix = '/ui') {
  if (-not (Get-Status)) {
    Balloon 'ntr daemon' "端口 $($script:Port) 无响应（daemon 未运行），请先右键「重启 daemon」或「打开日志」排查" ([System.Windows.Forms.ToolTipIcon]::Warning)
    return
  }
  Start-Process "$($script:base)$suffix"
}

$waitState = @{ Active = $false; Tries = 0; MaxTries = 50; Mode = 'start'; WasAttached = $false }
$waitTimer = New-Object System.Windows.Forms.Timer
$waitTimer.Interval = 400
$waitTimer.add_Tick({
  if (-not $waitState.Active) { $waitTimer.Stop(); return }
  $waitState.Tries += 1
  if (-not $PortExplicit) {
    $newPort = Get-ServePort
    if ($newPort -ne $script:Port) { Set-PortPaths $newPort }
  }
  if (Get-Status) {
    $waitState.Active = $false
    $waitTimer.Stop()
    Set-TrayNormal
    if ($waitState.Mode -eq 'restart') {
      if ($waitState.WasAttached) { Balloon 'ntr daemon' "原外部 daemon 已停止，已由托盘重新拉起（端口 $($script:Port)）" }
      else { Balloon 'ntr daemon' "daemon 已重启（端口 $($script:Port)）" }
    } else {
      Balloon 'ntr daemon' "daemon 已启动（端口 $($script:Port)），控制台 $($script:base)/ui"
    }
    return
  }
  $exited = ($state.Proc -and $state.Proc.HasExited)
  if ($exited -or $waitState.Tries -ge $waitState.MaxTries) {
    $waitState.Active = $false
    $waitTimer.Stop()
    if ($exited) {
      $state.NotifiedExit = $true
      $code = $state.Proc.ExitCode
      Set-TrayAlert "启动退出(码 $code)" ([System.Drawing.SystemIcons]::Error)
      Balloon 'ntr daemon' "daemon 进程退出（码 $code），详见 daemon\.tray-$($script:Port).log" ([System.Windows.Forms.ToolTipIcon]::Error)
    } else {
      $tag = if ($waitState.Mode -eq 'restart') { '重启未就绪' } else { '启动未就绪' }
      Set-TrayAlert $tag ([System.Drawing.SystemIcons]::Error)
      Balloon 'ntr daemon' "daemon 20s 未就绪，详见 daemon\.tray-$($script:Port).log" ([System.Windows.Forms.ToolTipIcon]::Error)
    }
  }
})

function Start-AsyncReadyWait([string]$mode, [bool]$wasAttached = $false) {
  $waitState.Active = $true
  $waitState.Tries = 0
  $waitState.MaxTries = 50
  $waitState.Mode = $mode
  $waitState.WasAttached = $wasAttached
  Set-TrayNormal '启动中'
  $waitTimer.Start()
}

$menu = New-Object System.Windows.Forms.ContextMenuStrip

$itemOpen = New-Object System.Windows.Forms.ToolStripMenuItem ('打开控制台')
$itemOpen.add_Click({ Open-DaemonUrl '/ui' })
[void]$menu.Items.Add($itemOpen)

$itemWorkspace = New-Object System.Windows.Forms.ToolStripMenuItem ('打开工作区')
$itemWorkspace.add_Click({ Open-DaemonUrl '/ui#workspace' })
[void]$menu.Items.Add($itemWorkspace)

$itemReview = New-Object System.Windows.Forms.ToolStripMenuItem ('打开审校队列')
$itemReview.add_Click({ Open-DaemonUrl '/ui#review' })
[void]$menu.Items.Add($itemReview)

$itemStatus = New-Object System.Windows.Forms.ToolStripMenuItem ('状态')
$itemStatus.add_Click({
  try {
    $s = Get-Status
    if (-not $s) { Balloon 'ntr daemon' "端口 $($script:Port) 无响应（daemon 未运行）" ([System.Windows.Forms.ToolTipIcon]::Error); return }
    $books = @($s.books).Count
    $progress = 0
    foreach ($b in $s.books) { $progress += [int]$b.progress }
    $rss = ''
    if ($s.metrics -and @($s.metrics).Count -gt 0) { $rss = ' · RSS ' + [math]::Round($s.metrics[-1].rss, 1) + 'MB' }
    $queue = @($s.queue).Count
    $wsState = if ($s.workspace -and $s.workspace.running) { '工作区运行中' }
      elseif ($s.workspace -and $s.workspace.stopping) { '工作区停止中' }
      elseif ($s.workspace) { '工作区空闲' }
      else { '工作区未启用' }
    $pendingReviews = if ($s.reviewSummary -and $null -ne $s.reviewSummary.pending) { [int]$s.reviewSummary.pending } else { 0 }
    $pxSummary = if ($s.proxy -and $s.proxy.enabled -and $s.proxy.url) { ' · 代理开' } else { ' · 直连' }
    Balloon 'ntr daemon 状态' ("书 $books 本 · 已译 $progress 章 · 队列 $queue · 待审校 $pendingReviews · $wsState$pxSummary$rss")
  } catch { Balloon 'ntr daemon' ('状态获取失败：' + $_.Exception.Message) ([System.Windows.Forms.ToolTipIcon]::Error) }
})
[void]$menu.Items.Add($itemStatus)

$itemLog = New-Object System.Windows.Forms.ToolStripMenuItem ('打开日志')
$itemLog.add_Click({
  if (Test-Path $script:logFile) { Start-Process notepad.exe $script:logFile }
  elseif (Test-Path $legacyLogFile) { Start-Process notepad.exe $legacyLogFile }
  else { Balloon 'ntr daemon' "暂无日志（daemon\.tray-$($script:Port).log 还没生成）" }
})
[void]$menu.Items.Add($itemLog)

[void]$menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))

$itemRestart = New-Object System.Windows.Forms.ToolStripMenuItem ('重启 daemon')
$itemRestart.add_Click({
  try {
    if (-not (Confirm-StopActiveJobs '重启 daemon')) { return }
    $waitTimer.Stop()
    $waitState.Active = $false
    $wasAttached = $state.Attached
    if ($wasAttached) {
      $extPid = Get-DaemonPid $script:Port
      if ($extPid -ne 0 -or (Get-Status)) {
        Stop-DaemonGraceful $null $extPid
        for ($i = 0; $i -lt 15; $i++) { if (-not (Get-Status)) { break }; Start-Sleep -Milliseconds 200 }
      }
      if (Get-Status) {
        Balloon 'ntr daemon' "端口 $($script:Port) 上的外部 daemon 无法停止，请先手动关闭或执行 daemon.cmd restart" ([System.Windows.Forms.ToolTipIcon]::Warning)
        return
      }
      $state.Attached = $false
    } else {
      Stop-DaemonGraceful $state.Proc 0
    }
    $state.Proc = Start-DaemonChild ''
    $state.NotifiedExit = $false
    Start-AsyncReadyWait 'restart' $wasAttached
  } catch {
    Set-TrayAlert '重启异常' ([System.Drawing.SystemIcons]::Error)
    Balloon 'ntr daemon' ('重启失败：' + $_.Exception.Message) ([System.Windows.Forms.ToolTipIcon]::Error)
  }
})
[void]$menu.Items.Add($itemRestart)

$itemExit = New-Object System.Windows.Forms.ToolStripMenuItem ('退出')
$itemExit.add_Click({
  if (-not (Confirm-StopActiveJobs '退出 daemon')) { return }
  $waitTimer.Stop()
  $waitState.Active = $false
  if (-not $state.Attached) { Stop-DaemonGraceful $state.Proc 0 }
  $timer.Stop()
  $notify.Visible = $false
  $notify.Dispose()
  if ($normalIcon) { $normalIcon.Dispose() }
  if ($trayMutex) {
    try { $trayMutex.ReleaseMutex() } catch { }
    $trayMutex.Dispose()
  }
  [System.Windows.Forms.Application]::Exit()
})
[void]$menu.Items.Add($itemExit)

$notify.ContextMenuStrip = $menu
$notify.add_DoubleClick({ Open-DaemonUrl '/ui' })

$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 2000
$timer.add_Tick({
  if ($waitState.Active) { return }
  if ($state.Proc -and $state.Proc.HasExited -and -not $state.NotifiedExit) {
    $state.NotifiedExit = $true
    $code = $state.Proc.ExitCode
    $icon = if ($code -ne 0) { [System.Drawing.SystemIcons]::Error } else { [System.Drawing.SystemIcons]::Warning }
    Set-TrayAlert "异常退出(码 $code)" $icon
    Balloon 'ntr daemon' ("daemon 进程已退出（码 $code）；菜单「重启 daemon」可再拉起，详见日志") ([System.Windows.Forms.ToolTipIcon]::Warning)
  }
})
$timer.Start()

$smokePortFile = Join-Path $repoRoot 'daemon\.serve-port'
$smokePrevPort = if ($SmokeGui -gt 0 -and (Test-Path $smokePortFile)) { (Get-Content $smokePortFile -Raw).Trim() } else { $null }
if (Get-Status) {
  $state.Attached = $true
  Set-TrayNormal '外部'
  Balloon 'ntr daemon' "已连接到运行中的 daemon（端口 $($script:Port)）。右键可查看状态或重启接管。"
} else {
  $extraArg = if ($SmokeGui -gt 0) { '--db daemon/.tmp-tray-smoke.db' } else { '' }
  $state.Proc = Start-DaemonChild $extraArg
  Start-AsyncReadyWait 'start' $false
}

if ($SmokeGui -gt 0) {
  $smoke = New-Object System.Windows.Forms.Timer
  $smoke.Interval = $SmokeGui * 1000
  $smoke.add_Tick({
    $smoke.Stop()
    $waitTimer.Stop()
    $timer.Stop()
    if (-not $state.Attached) { Stop-DaemonGraceful $state.Proc 0 }
    if ($smokePrevPort) { Set-Content -Path $smokePortFile -Value $smokePrevPort -NoNewline } else { Remove-Item $smokePortFile -ErrorAction SilentlyContinue }
    foreach ($suffix in @('', '-wal', '-shm', '.serve.lock')) { Remove-Item ("daemon/.tmp-tray-smoke.db" + $suffix) -ErrorAction SilentlyContinue }
    $notify.Visible = $false
    $notify.Dispose()
    if ($normalIcon) { $normalIcon.Dispose() }
    [System.Windows.Forms.Application]::Exit()
  })
  $smoke.Start()
}

[System.Windows.Forms.Application]::Run()
