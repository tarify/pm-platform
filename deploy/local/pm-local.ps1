[CmdletBinding()]
param(
  [Parameter(Position = 0)]
  [ValidateSet("install", "start", "stop", "restart", "status", "migrate", "mcp", "import-legacy", "backup", "restore", "uninstall", "token")]
  [string]$Command = "status",
  [string]$StateDir = "",
  [string]$BackupFile,
  [string]$TargetDatabase,
  [string]$ProjectId,
  [int]$ExpectedRevision,
  [string]$LegacyFile,
  [string]$IdempotencyKey
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$script:RepoRoot = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot "..\.."))
# Team mode only (local access): the registered scheduled task runs this
# checkout's own script with the fixed `-StateDir` argument, so every source
# path is the checkout that was installed and built. The retired self-contained
# product package had a separate AppRoot; nothing resolves through one any more.
$script:StateDir = if ($StateDir) {
  [System.IO.Path]::GetFullPath($StateDir)
} elseif ($env:PM_STATE_DIR) {
  $env:PM_STATE_DIR
} else {
  Join-Path $env:LOCALAPPDATA "PM Platform"
}
$script:ConfigFile = Join-Path $script:StateDir "local.env"
$script:BackupDir = Join-Path $script:StateDir "backups"
$script:LogDir = Join-Path $script:StateDir "logs"
# The task name is fixed for production. PM_TASK_NAME exists only for isolated
# acceptance runs; it never accepts a command path or arbitrary process input.
$script:TaskName = if ($env:PM_TASK_NAME) { $env:PM_TASK_NAME } else { "PM Platform Local Production" }
$script:ServerEntry = Join-Path $script:RepoRoot "apps\server\dist\local-production-main.js"
$script:NodeExe = (Get-Command node -ErrorAction SilentlyContinue).Source
$script:PgVersion = "17.12-2"
$script:PgArchiveName = "postgresql-$($script:PgVersion)-windows-x64-binaries.zip"
$script:PgArchiveUrl = "https://get.enterprisedb.com/postgresql/$($script:PgArchiveName)"
$script:PgArchiveSha256 = "520c8c6f19abb3b31fa83ec5e486e2f769eedd7593d94e60a7cda8a5bfb4df91"
$script:PgRoot = Join-Path $script:StateDir "runtime\postgresql-$($script:PgVersion)\pgsql"
$script:PgBin = Join-Path $script:PgRoot "bin"
$script:PgData = Join-Path $script:StateDir "data"
$script:Config = @{}

function Assert-NativeSuccess([string]$Operation) {
  if ($LASTEXITCODE -ne 0) {
    throw "$Operation failed with exit code $LASTEXITCODE."
  }
}

function New-UrlSafeSecret([int]$Bytes = 32) {
  $value = [System.Security.Cryptography.RandomNumberGenerator]::GetBytes($Bytes)
  return [Convert]::ToBase64String($value).TrimEnd("=").Replace("+", "-").Replace("/", "_")
}

function Protect-UserPath([string]$Path) {
  $identity = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
  if (Test-Path -PathType Container $Path) {
    & icacls $Path /inheritance:r /grant:r "${identity}:(OI)(CI)(F)" "SYSTEM:(OI)(CI)(F)" | Out-Null
  } else {
    & icacls $Path /inheritance:r /grant:r "${identity}:(F)" "SYSTEM:(F)" | Out-Null
  }
  Assert-NativeSuccess "Restrict permissions on $Path"
}

function Initialize-StateDirectory {
  [System.IO.Directory]::CreateDirectory($script:StateDir) | Out-Null
  [System.IO.Directory]::CreateDirectory($script:BackupDir) | Out-Null
  [System.IO.Directory]::CreateDirectory($script:LogDir) | Out-Null
  Protect-UserPath $script:StateDir
}

function Write-InitialConfig {
  if (Test-Path $script:ConfigFile) {
    return
  }
  $postgresPassword = New-UrlSafeSecret 36
  $ownerToken = New-UrlSafeSecret 32
  # Team mode serves the Console built by this checkout. The retired product
  # package kept its copy at <AppRoot>\console; nothing points there any more.
  $consoleRoot = Join-Path $script:RepoRoot "apps\console\dist\web"
  $appPort = if ($env:PM_PORT) { $env:PM_PORT } else { "3000" }
  $pgPort = if ($env:PM_POSTGRES_PORT) { $env:PM_POSTGRES_PORT } else { "5432" }
  if ($appPort -notmatch "^\d{1,5}$" -or $pgPort -notmatch "^\d{1,5}$") {
    throw "PM_PORT and PM_POSTGRES_PORT must be numeric."
  }
  $lines = @(
    "PM_HOST=127.0.0.1",
    "PM_PORT=$appPort",
    "PM_POSTGRES_PORT=$pgPort",
    "PM_POSTGRES_DB=pm_platform",
    "PM_POSTGRES_USER=pm_platform",
    "PM_POSTGRES_PASSWORD=$postgresPassword",
    "PM_LOCAL_OWNER_TOKEN=$ownerToken",
    "PM_DATABASE_URL=postgresql://pm_platform:$postgresPassword@127.0.0.1:$pgPort/pm_platform",
    "PM_STATE_DIR=$($script:StateDir)",
    "PM_CONSOLE_ROOT=$consoleRoot"
  )
  [System.IO.File]::WriteAllLines($script:ConfigFile, $lines, [System.Text.UTF8Encoding]::new($false))
  Protect-UserPath $script:ConfigFile
}

function Import-LocalConfig {
  if (-not (Test-Path $script:ConfigFile)) {
    throw "Local configuration is missing. Run install first."
  }
  $script:Config = @{}
  foreach ($line in [System.IO.File]::ReadAllLines($script:ConfigFile)) {
    if ([string]::IsNullOrWhiteSpace($line) -or $line.TrimStart().StartsWith("#")) {
      continue
    }
    $parts = $line.Split("=", 2)
    if ($parts.Count -ne 2 -or [string]::IsNullOrEmpty($parts[1])) {
      throw "Local configuration contains an invalid entry."
    }
    $script:Config[$parts[0]] = $parts[1]
    [Environment]::SetEnvironmentVariable($parts[0], $parts[1], "Process")
  }
  foreach ($name in @("PM_POSTGRES_DB", "PM_POSTGRES_USER")) {
    if ($script:Config[$name] -notmatch "^[a-z][a-z0-9_]{0,62}$") {
      throw "$name must be a lowercase PostgreSQL identifier."
    }
  }
  if ($script:Config["PM_POSTGRES_PORT"] -notmatch "^\d{1,5}$") {
    throw "PM_POSTGRES_PORT must be a valid port."
  }
  $env:PGPASSWORD = $script:Config["PM_POSTGRES_PASSWORD"]
}

function Install-PostgreSQL {
  if (Test-Path (Join-Path $script:PgBin "postgres.exe")) {
    return
  }
  $runtimeDir = Join-Path $script:StateDir "runtime\postgresql-$($script:PgVersion)"
  [System.IO.Directory]::CreateDirectory($runtimeDir) | Out-Null
  $downloadDir = Join-Path $script:StateDir "downloads"
  $archive = Join-Path $downloadDir $script:PgArchiveName
  [System.IO.Directory]::CreateDirectory($downloadDir) | Out-Null
  Invoke-WebRequest -Uri $script:PgArchiveUrl -OutFile $archive
  # The upstream archive hash is verified before it is ever expanded.
  $actualHash = (Get-FileHash -Algorithm SHA256 $archive).Hash.ToLowerInvariant()
  if ($actualHash -ne $script:PgArchiveSha256) {
    throw "PostgreSQL binary archive checksum verification failed."
  }
  Expand-Archive -LiteralPath $archive -DestinationPath $runtimeDir -Force
  & (Join-Path $script:PgBin "postgres.exe") --version
  Assert-NativeSuccess "PostgreSQL binary verification"
}

function Initialize-Database {
  if (Test-Path (Join-Path $script:PgData "PG_VERSION")) {
    return
  }
  [System.IO.Directory]::CreateDirectory($script:PgData) | Out-Null
  $passwordFile = Join-Path $script:StateDir "initdb.password.tmp"
  try {
    [System.IO.File]::WriteAllText($passwordFile, "$($script:Config['PM_POSTGRES_PASSWORD'])`n", [System.Text.UTF8Encoding]::new($false))
    & (Join-Path $script:PgBin "initdb.exe") -D $script:PgData -U $script:Config["PM_POSTGRES_USER"] --pwfile=$passwordFile -E UTF8 --auth-host=scram-sha-256 --auth-local=trust --locale=C
    Assert-NativeSuccess "initdb"
    $configPath = Join-Path $script:PgData "postgresql.conf"
    [System.IO.File]::AppendAllText($configPath, "`nlisten_addresses = '127.0.0.1'`nport = $($script:Config['PM_POSTGRES_PORT'])`n")
  } finally {
    if (Test-Path $passwordFile) {
      Remove-Item -LiteralPath $passwordFile -Force
    }
  }
  & (Join-Path $script:PgBin "pg_ctl.exe") -D $script:PgData -l (Join-Path $script:LogDir "postgres.log") -w -t 60 start
  Assert-NativeSuccess "Initial PostgreSQL start"
  & (Join-Path $script:PgBin "psql.exe") -h 127.0.0.1 -p $script:Config["PM_POSTGRES_PORT"] -U $script:Config["PM_POSTGRES_USER"] -d postgres -c "CREATE DATABASE $($script:Config['PM_POSTGRES_DB'])"
  Assert-NativeSuccess "Create PM database"
}

function Start-Database {
  & (Join-Path $script:PgBin "pg_ctl.exe") -D $script:PgData status *> $null
  if ($LASTEXITCODE -ne 0) {
    & (Join-Path $script:PgBin "pg_ctl.exe") -D $script:PgData -l (Join-Path $script:LogDir "postgres.log") -w -t 60 start
    Assert-NativeSuccess "PostgreSQL start"
  }
  $deadline = [DateTime]::UtcNow.AddSeconds(60)
  do {
    & (Join-Path $script:PgBin "pg_isready.exe") -h 127.0.0.1 -p $script:Config["PM_POSTGRES_PORT"] -U $script:Config["PM_POSTGRES_USER"] -d $script:Config["PM_POSTGRES_DB"] *> $null
    if ($LASTEXITCODE -eq 0) {
      return
    }
    Start-Sleep -Seconds 1
  } while ([DateTime]::UtcNow -lt $deadline)
  throw "PostgreSQL did not become ready within one minute."
}

function Stop-Database {
  if (Test-Path (Join-Path $script:PgData "PG_VERSION")) {
    & (Join-Path $script:PgBin "pg_ctl.exe") -D $script:PgData -m fast -w -t 60 stop
    Assert-NativeSuccess "PostgreSQL stop"
  }
}

function Wait-Ready {
  $port = $script:Config["PM_PORT"]
  $deadline = [DateTime]::UtcNow.AddSeconds(45)
  do {
    try {
      $ready = Invoke-RestMethod -Uri "http://127.0.0.1:$port/readyz" -TimeoutSec 2
      if ($ready.status -eq "ready") {
        return
      }
    } catch {
      # The process may still be migrating; keep waiting until the bounded deadline.
    }
    Start-Sleep -Seconds 1
  } while ([DateTime]::UtcNow -lt $deadline)
  throw "PM Platform did not become ready. Inspect the logs directory."
}

function Install-Local {
  foreach ($name in @("node", "pnpm")) {
    if (-not (Get-Command $name -ErrorAction SilentlyContinue)) {
      throw "$name is required."
    }
  }
  Initialize-StateDirectory
  Write-InitialConfig
  Import-LocalConfig
  Install-PostgreSQL
  & pnpm install --frozen-lockfile
  Assert-NativeSuccess "pnpm install"
  & pnpm build
  Assert-NativeSuccess "pnpm build"
  Initialize-Database
  Start-Database

  $pwsh = (Get-Process -Id $PID).Path
  $action = New-ScheduledTaskAction -Execute $pwsh -Argument "-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$PSCommandPath`" -StateDir `"$($script:StateDir)`" start"
  $trigger = New-ScheduledTaskTrigger -AtLogOn -User ([System.Security.Principal.WindowsIdentity]::GetCurrent().Name)
  $principal = New-ScheduledTaskPrincipal -UserId ([System.Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel Limited
  $settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -MultipleInstances IgnoreNew -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero)
  Register-ScheduledTask -TaskName $script:TaskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
  Start-ScheduledTask -TaskName $script:TaskName
  Wait-Ready
  Write-Output "Installed and started PM Platform at http://127.0.0.1:$($script:Config['PM_PORT']) (loopback only)."
  Write-Output "Configuration: $($script:ConfigFile)"
  Write-Output "Use 'pm-local.ps1 token' only when you need to enter the local owner token in Console."
}

function Move-LogIfLarge([string]$Path) {
  if ((Test-Path $Path) -and (Get-Item $Path).Length -gt 10MB) {
    $archive = "$Path.$([DateTime]::UtcNow.ToString('yyyyMMddHHmmss')).old"
    Move-Item -LiteralPath $Path -Destination $archive
  }
}

function Start-Local {
  Import-LocalConfig
  Start-Database
  Set-Location $script:RepoRoot
  $stdout = Join-Path $script:LogDir "server.out.log"
  $stderr = Join-Path $script:LogDir "server.err.log"
  Move-LogIfLarge $stdout
  Move-LogIfLarge $stderr
  $process = Start-Process $script:NodeExe -ArgumentList @("`"$($script:ServerEntry)`"") -WorkingDirectory $script:RepoRoot -WindowStyle Hidden -RedirectStandardOutput $stdout -RedirectStandardError $stderr -Wait -PassThru
  if ($process.ExitCode -ne 0) {
    throw "PM Platform exited with code $($process.ExitCode). Inspect $stderr."
  }
}

function Start-McpStdio {
  Import-LocalConfig
  Start-Database *> $null
  Set-Location $script:RepoRoot
  & $script:NodeExe $script:ServerEntry --stdio
  Assert-NativeSuccess "MCP stdio server"
}

function Stop-PmApplication {
  Import-LocalConfig
  $task = Get-ScheduledTask -TaskName $script:TaskName -ErrorAction SilentlyContinue
  if ($task -and $task.State -eq "Running") {
    Stop-ScheduledTask -TaskName $script:TaskName
  }
  $escapedEntry = [Regex]::Escape($script:ServerEntry)
  # Stopping the scheduled task does not terminate its Node child; wait for
  # the fixed server process to exit, then force-stop with a bounded deadline.
  $deadline = [DateTime]::UtcNow.AddSeconds(30)
  do {
    $processes = Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" | Where-Object {
      $_.CommandLine -and $_.CommandLine -match $escapedEntry -and $_.CommandLine -notmatch "--stdio"
    }
    if (-not $processes) { return }
    Start-Sleep -Milliseconds 500
  } while ([DateTime]::UtcNow -lt $deadline)
  foreach ($process in $processes) {
    Stop-Process -Id $process.ProcessId -Force
  }
}

function Stop-Local {
  Stop-PmApplication
  Stop-Database
}

function Show-Status {
  Import-LocalConfig
  $task = Get-ScheduledTask -TaskName $script:TaskName -ErrorAction SilentlyContinue
  $port = $script:Config["PM_PORT"]
  $health = "unavailable"
  $ready = "unavailable"
  try { $health = (Invoke-RestMethod -Uri "http://127.0.0.1:$port/healthz" -TimeoutSec 2).status } catch {}
  try { $ready = (Invoke-RestMethod -Uri "http://127.0.0.1:$port/readyz" -TimeoutSec 2).status } catch {}
  [PSCustomObject]@{
    TaskState = if ($task) { $task.State } else { "NotInstalled" }
    Url = "http://127.0.0.1:$port"
    Health = $health
    Ready = $ready
    Config = $script:ConfigFile
    Data = $script:PgData
    Backups = $script:BackupDir
  }
}

function Invoke-Migration {
  Import-LocalConfig
  Start-Database
  Set-Location $script:RepoRoot
  & $script:NodeExe $script:ServerEntry --migrate
  Assert-NativeSuccess "Database migration"
}

function Import-LegacySnapshot {
  Import-LocalConfig
  if (-not $ProjectId -or $ExpectedRevision -lt 1 -or -not $LegacyFile) {
    throw "import-legacy requires -ProjectId, -ExpectedRevision and -LegacyFile."
  }
  $resolvedLegacyFile = (Resolve-Path $LegacyFile).Path
  $key = if ($IdempotencyKey) { $IdempotencyKey } else { "legacy_$([Guid]::NewGuid().ToString('N'))" }
  # Team mode imports through the built server in this checkout; the product
  # layout placed the entry under <AppRoot>\server, which no longer exists.
  $entry = Join-Path $script:RepoRoot "apps\server\dist\local-import-main.js"
  Set-Location $script:RepoRoot
  & $script:NodeExe $entry $ProjectId $ExpectedRevision $resolvedLegacyFile $key
  Assert-NativeSuccess "Legacy snapshot import"
}

function New-Backup {
  Import-LocalConfig
  [System.IO.Directory]::CreateDirectory($script:BackupDir) | Out-Null
  $stamp = [DateTime]::UtcNow.ToString("yyyyMMddTHHmmssZ")
  $destination = Join-Path $script:BackupDir "pm-platform-$stamp.dump"
  & (Join-Path $script:PgBin "pg_dump.exe") -h 127.0.0.1 -p $script:Config["PM_POSTGRES_PORT"] -U $script:Config["PM_POSTGRES_USER"] -d $script:Config["PM_POSTGRES_DB"] --format=custom --file=$destination
  Assert-NativeSuccess "pg_dump"
  if (-not (Test-Path $destination) -or (Get-Item $destination).Length -eq 0) {
    throw "Backup did not produce a non-empty file."
  }
  $hash = (Get-FileHash -Algorithm SHA256 $destination).Hash.ToLowerInvariant()
  [System.IO.File]::WriteAllText("$destination.sha256", "$hash  $([System.IO.Path]::GetFileName($destination))`n")
  Write-Output $destination
}

function Restore-Backup {
  Import-LocalConfig
  if (-not $BackupFile) {
    throw "restore requires -BackupFile."
  }
  $resolvedBackup = (Resolve-Path $BackupFile).Path
  $hashFile = "$resolvedBackup.sha256"
  if (-not (Test-Path $hashFile)) {
    throw "Restore requires the backup SHA-256 sidecar file."
  }
  $hashRecord = [System.IO.File]::ReadAllText($hashFile).Trim()
  $hashMatch = [regex]::Match($hashRecord, "^([0-9a-f]{64})\s+")
  if (-not $hashMatch.Success) {
    throw "The backup SHA-256 sidecar file is invalid."
  }
  $actualHash = (Get-FileHash -Algorithm SHA256 $resolvedBackup).Hash.ToLowerInvariant()
  if ($actualHash -ne $hashMatch.Groups[1].Value) {
    throw "Backup checksum verification failed; refusing to restore."
  }
  if (-not $TargetDatabase) {
    $TargetDatabase = "pm_platform_restore_$([DateTime]::UtcNow.ToString('yyyyMMdd_HHmmss'))"
  }
  if ($TargetDatabase -notmatch "^[a-z][a-z0-9_]{0,62}$") {
    throw "TargetDatabase must be a lowercase PostgreSQL identifier."
  }
  if ($TargetDatabase -eq $script:Config["PM_POSTGRES_DB"]) {
    throw "Refusing to overwrite the active PM database; use a separate restore database."
  }
  $common = @("-h", "127.0.0.1", "-p", $script:Config["PM_POSTGRES_PORT"], "-U", $script:Config["PM_POSTGRES_USER"])
  $exists = & (Join-Path $script:PgBin "psql.exe") @common -d postgres -tAc "SELECT 1 FROM pg_database WHERE datname = '$TargetDatabase'"
  Assert-NativeSuccess "Check restore database"
  if ("$exists".Trim() -eq "1") {
    throw "The restore database already exists; choose a new TargetDatabase."
  }
  & (Join-Path $script:PgBin "createdb.exe") @common $TargetDatabase
  Assert-NativeSuccess "Create restore database"
  & (Join-Path $script:PgBin "pg_restore.exe") @common --dbname=$TargetDatabase --no-owner --no-privileges --exit-on-error $resolvedBackup
  Assert-NativeSuccess "pg_restore"
  $summary = & (Join-Path $script:PgBin "psql.exe") @common --dbname=$TargetDatabase --tuples-only --no-align --command="SELECT (SELECT COALESCE(MAX(version), 0) FROM schema_migrations), (SELECT COUNT(*) FROM projects), (SELECT COUNT(*) FROM entities), (SELECT COUNT(*) FROM audit_events), (SELECT COUNT(*) FROM idempotency_records), (SELECT COUNT(*) FROM outbox_events)"
  Assert-NativeSuccess "Validate restored database"
  $parts = "$summary".Trim().Split("|")
  [PSCustomObject]@{
    Backup = $resolvedBackup
    RestoredDatabase = $TargetDatabase
    SchemaVersion = [int]$parts[0]
    Projects = [long]$parts[1]
    Entities = [long]$parts[2]
    AuditEvents = [long]$parts[3]
    IdempotencyRecords = [long]$parts[4]
    OutboxEvents = [long]$parts[5]
  }
}

switch ($Command) {
  "install" { Install-Local }
  "start" { Start-Local }
  "stop" { Stop-Local }
  "restart" { Stop-Local; Start-Local }
  "status" { Show-Status }
  "migrate" { Invoke-Migration }
  "mcp" { Start-McpStdio }
  "import-legacy" { Import-LegacySnapshot }
  "backup" { New-Backup }
  "restore" { Restore-Backup }
  "uninstall" {
    Stop-Local
    Unregister-ScheduledTask -TaskName $script:TaskName -Confirm:$false -ErrorAction SilentlyContinue
    Write-Output "Removed the scheduled task. Database files, configuration and backups were preserved."
  }
  "token" { Import-LocalConfig; Write-Output $script:Config["PM_LOCAL_OWNER_TOKEN"] }
}
