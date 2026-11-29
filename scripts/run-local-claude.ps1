#Requires -Version 5.1
<#
.SYNOPSIS
  Lokale Luczor-Instanz für Claude als Hauptmodell: isolierter Laravel-Server plus
  Desktop-Variante "Luczor Local Test" (eigenes Profil, eigener Schlüsselbund-Eintrag).

.DESCRIPTION
  - Alles Persistente liegt unter -Root (Standard D:\Luczor\claude-local): SQLite-Datenbank,
    Storage, Caches, privater Konfigurationsstand und der lokale Geräteschlüssel.
  - Die Produktionskonfiguration (admin_api_app\.env) und die lokale MySQL-Datenbank werden
    nicht verwendet. Laravel lädt ausschließlich die hier erzeugte admin_api_app\.env.local.
    Hinweis: run-local-model-test.ps1 überschreibt dieselbe Datei; dieses Skript stellt sie
    bei jedem Start wieder her.
  - Der Anthropic-Schlüssel wird NICHT von diesem Skript gesetzt. Jeder Benutzer trägt seinen
    eigenen Schlüssel in der App unter Einstellungen -> Claude API ein.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\run-local-claude.ps1
  powershell -ExecutionPolicy Bypass -File scripts\run-local-claude.ps1 -ServerOnly
  powershell -ExecutionPolicy Bypass -File scripts\run-local-claude.ps1 -Stop
#>
param(
    [string]$Root = 'D:\Luczor\claude-local',
    [ValidateRange(1024, 65535)][int]$Port = 8790,
    [string]$Php = '',
    [switch]$ServerOnly,
    [switch]$Stop
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$appRoot = Split-Path -Parent $PSScriptRoot
$adminRoot = Join-Path (Split-Path -Parent $appRoot) 'admin_api_app'
if (-not $Php) {
    $cmd = Get-Command php -ErrorAction SilentlyContinue
    $Php = if ($cmd) { $cmd.Source } elseif (Test-Path 'C:\xampp\php\php.exe') { 'C:\xampp\php\php.exe' } else { throw 'PHP nicht gefunden; -Php angeben.' }
}

$configPath = Join-Path $Root 'control-plane.env'
$databasePath = Join-Path $Root 'control-plane.sqlite'
$storageRoot = Join-Path $Root 'storage'
$cacheRoot = Join-Path $Root 'bootstrap-cache'
$deviceKeyPath = Join-Path $Root 'device-key.txt'
$pidPath = Join-Path $Root 'processes.json'
$logRoot = Join-Path $Root 'logs'

function Set-PrivateAcl([string]$Path) {
    $icacls = Join-Path $env:SystemRoot 'System32\icacls.exe'
    & $icacls $Path /inheritance:r /grant:r "${env:USERNAME}:(F)" | Out-Null
}
function New-RandomBase64([int]$Bytes = 32) {
    $buffer = New-Object byte[] $Bytes
    [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($buffer)
    [Convert]::ToBase64String($buffer)
}
function Write-Utf8NoBom([string]$Path, [string]$Content) {
    [System.IO.File]::WriteAllText($Path, $Content, (New-Object System.Text.UTF8Encoding $false))
}
function Stop-Recorded {
    if (-not (Test-Path -LiteralPath $pidPath)) { return }
    $recorded = Get-Content -LiteralPath $pidPath -Raw | ConvertFrom-Json
    foreach ($entry in @($recorded)) {
        $process = Get-Process -Id ([int]$entry.id) -ErrorAction SilentlyContinue
        # Only a process with the recorded start time is ours; never stop a reused PID.
        if ($process -and $process.StartTime.ToUniversalTime().Ticks -eq [Int64]$entry.ticks) {
            & "$env:SystemRoot\System32\taskkill.exe" /PID $process.Id /T /F 2>&1 | Out-Null
            Write-Host "Beendet: $($entry.name) (PID $($process.Id))"
        }
    }
    Remove-Item -LiteralPath $pidPath -Force
}

if ($Stop) { Stop-Recorded; return }

foreach ($dir in @($Root, $storageRoot, $cacheRoot, $logRoot,
        (Join-Path $storageRoot 'app'), (Join-Path $storageRoot 'logs'),
        (Join-Path $storageRoot 'framework\cache\data'), (Join-Path $storageRoot 'framework\sessions'),
        (Join-Path $storageRoot 'framework\views'))) {
    New-Item -ItemType Directory -Force -Path $dir | Out-Null
}
Stop-Recorded

# Persistent identity of this local instance. APP_KEY must stay stable: it encrypts
# the stored Anthropic keys. It is generated once and never printed.
if (-not (Test-Path -LiteralPath $configPath)) {
    $secrets = [ordered]@{
        APP_KEY = "base64:$(New-RandomBase64 32)"
        LUCZOR_MEMORY_NAMESPACE_KEY = New-RandomBase64 32
        LUCZOR_MEMORY_LEDGER_KEY = New-RandomBase64 32
    }
    Write-Utf8NoBom $configPath ((($secrets.GetEnumerator() | ForEach-Object { "$($_.Key)=$($_.Value)" }) -join "`n") + "`n")
    Set-PrivateAcl $configPath
}
$secret = @{}
foreach ($line in Get-Content -LiteralPath $configPath) {
    if ($line -match '^([A-Z_]+)=(.*)$') { $secret[$Matches[1]] = $Matches[2] }
}
if (-not (Test-Path -LiteralPath $databasePath)) { New-Item -ItemType File -Path $databasePath | Out-Null }

$slash = { param($p) $p.Replace('\', '/') }
$origins = (1420..1425 | ForEach-Object { "http://127.0.0.1:$_,http://localhost:$_" }) -join ','
# Every value that could reach production services is pinned or emptied, so the
# production .env is never needed (Laravel loads .env.local for APP_ENV=local).
$isolation = [ordered]@{
    APP_NAME = 'Luczor Local (Claude)'; APP_ENV = 'local'; APP_DEBUG = 'false'
    APP_URL = "http://127.0.0.1:$Port"; APP_KEY = $secret.APP_KEY
    APP_CONFIG_CACHE = & $slash (Join-Path $cacheRoot 'config.php')
    APP_SERVICES_CACHE = & $slash (Join-Path $cacheRoot 'services.php')
    APP_PACKAGES_CACHE = & $slash (Join-Path $cacheRoot 'packages.php')
    APP_EVENTS_CACHE = & $slash (Join-Path $cacheRoot 'events.php')
    APP_ROUTES_CACHE = & $slash (Join-Path $cacheRoot 'routes.php')
    LARAVEL_STORAGE_PATH = & $slash $storageRoot
    VIEW_COMPILED_PATH = & $slash (Join-Path $storageRoot 'framework\views')
    LOG_CHANNEL = 'single'; LOG_LEVEL = 'warning'; LOG_DEPRECATIONS_CHANNEL = 'null'
    DB_CONNECTION = 'sqlite'; DB_DATABASE = & $slash $databasePath; DB_FOREIGN_KEYS = 'true'
    DB_URL = ''; DATABASE_URL = ''; DB_HOST = ''; DB_PORT = ''; DB_USERNAME = ''; DB_PASSWORD = ''
    CACHE_STORE = 'file'; CACHE_DRIVER = 'file'; CACHE_PREFIX = 'luczor_claude_local'
    SESSION_DRIVER = 'file'; SESSION_SECURE_COOKIE = 'false'; SESSION_DOMAIN = ''
    QUEUE_CONNECTION = 'sync'; QUEUE_FAILED_DRIVER = 'null'
    BROADCAST_DRIVER = 'null'; BROADCAST_CONNECTION = 'null'
    REVERB_APP_KEY = ''; REVERB_APP_SECRET = ''; REVERB_APP_ID = ''; REVERB_HOST = ''
    PUSHER_APP_KEY = ''; PUSHER_APP_SECRET = ''; PUSHER_APP_ID = ''
    MAIL_MAILER = 'array'; MAIL_HOST = ''; MAIL_USERNAME = ''; MAIL_PASSWORD = ''
    FILESYSTEM_DISK = 'local'; AWS_ACCESS_KEY_ID = ''; AWS_SECRET_ACCESS_KEY = ''; AWS_BUCKET = ''
    REDIS_URL = ''; REDIS_HOST = ''; REDIS_PASSWORD = ''; REDIS_PORT = ''
    CORS_ALLOWED_ORIGINS = $origins
    SANCTUM_STATEFUL_DOMAINS = ((1420..1425 | ForEach-Object { "127.0.0.1:$_,localhost:$_" }) -join ',')
    LUCZOR_MEMORY_NAMESPACE_KEY = $secret.LUCZOR_MEMORY_NAMESPACE_KEY
    LUCZOR_MEMORY_LEDGER_KEY = $secret.LUCZOR_MEMORY_LEDGER_KEY
    LUCZOR_ALLOW_REGISTRATION = 'false'
    LUCZOR_JOB_PRIVATE_KEY = ''; LUCZOR_JOB_PRIVATE_KEY_FILE = ''
    LUCZOR_VOICE_MANIFEST_JSON = '{}'; LUCZOR_VOICE_MANIFEST_FILE = ''
    COGNEE_ENABLED = 'false'; COGNEE_BASE_URL = ''; COGNEE_API_KEY = ''; COGNEE_API_KEY_FILE = ''
    COGNEE_IMPROVE_ENABLED = 'false'
}
$envFile = Join-Path $adminRoot '.env.local'
$lines = foreach ($entry in $isolation.GetEnumerator()) {
    $value = [string]$entry.Value
    if ($value.Contains("'") -or $value.Contains("`n")) { throw "Unsicherer Wert: $($entry.Key)" }
    "$($entry.Key)='$value'"
}
Write-Utf8NoBom $envFile (($lines -join "`n") + "`n")
Set-PrivateAcl $envFile

$saved = @{}
foreach ($name in @($isolation.Keys)) {
    $saved[$name] = [Environment]::GetEnvironmentVariable($name, 'Process')
    [Environment]::SetEnvironmentVariable($name, [string]$isolation[$name], 'Process')
}
$processes = @()
try {
    Push-Location $adminRoot
    try {
        & $Php artisan migrate --force --no-interaction --env=local
        if ($LASTEXITCODE -ne 0) { throw 'Migration fehlgeschlagen.' }
        & $Php artisan luczor:claude:install-profiles --env=local
        if ($LASTEXITCODE -ne 0) { throw 'Claude-Profile konnten nicht angelegt werden.' }
        $setup = @'
<?php
// Local owner account, the Claude release switch and a device key for the local app.
$user = App\Models\User::query()->where('email', 'lokal@luczor.test')->first()
    ?? App\Models\User::query()->forceCreate([
        'name' => 'Lokaler Benutzer', 'email' => 'lokal@luczor.test', 'role' => 'admin',
        'password' => Illuminate\Support\Facades\Hash::make(Illuminate\Support\Str::random(40)),
        'email_verified_at' => now(),
    ]);
$claude = app(App\Services\ClaudeAccessService::class);
$claude->putSetting(App\Services\ClaudeAccessService::SETTING_MODES_ALLOWED, true);
$claude->putSetting(App\Services\ClaudeAccessService::SETTING_USER_KEYS_ALLOWED, true);
$path = $argv[1];
if (! is_file($path) || App\Models\ApiKey::query()->where('token_hash', App\Models\ApiKey::hashToken(trim((string) file_get_contents($path))))->where('active', true)->doesntExist()) {
    $minted = App\Models\ApiKey::mint([
        'user_id' => $user->id, 'name' => 'Luczor Local Test', 'active' => true,
        'abilities' => App\Models\ApiKey::DEVICE_ABILITIES,
    ]);
    file_put_contents($path, $minted['plain']);
}
echo 'LUCZOR_CLAUDE_LOCAL_SETUP_OK';
'@
        $setupPath = Join-Path $Root 'setup.php'
        Write-Utf8NoBom $setupPath $setup
        $runner = @"
<?php
require 'vendor/autoload.php';
`$app = require 'bootstrap/app.php';
`$app->make(Illuminate\Contracts\Console\Kernel::class)->bootstrap();
require '$(& $slash $setupPath)';
"@
        $runnerPath = Join-Path $Root 'run-setup.php'
        Write-Utf8NoBom $runnerPath $runner
        $out = & $Php $runnerPath $deviceKeyPath
        if ($LASTEXITCODE -ne 0 -or -not ($out -join '').EndsWith('LUCZOR_CLAUDE_LOCAL_SETUP_OK')) { throw 'Lokale Einrichtung fehlgeschlagen.' }
        Set-PrivateAcl $deviceKeyPath
    } finally { Pop-Location }

    $server = Start-Process -FilePath $Php -ArgumentList @('artisan', 'serve', '--host=127.0.0.1', "--port=$Port", '--no-reload', '--env=local') `
        -WorkingDirectory $adminRoot -WindowStyle Hidden -PassThru `
        -RedirectStandardOutput (Join-Path $logRoot 'server.out.log') -RedirectStandardError (Join-Path $logRoot 'server.err.log')
    $processes += [pscustomobject]@{ name = 'server'; id = $server.Id; ticks = $server.StartTime.ToUniversalTime().Ticks }
    $deadline = (Get-Date).AddSeconds(30); $healthy = $false
    while ((Get-Date) -lt $deadline -and -not $healthy) {
        Start-Sleep -Milliseconds 500
        try { $healthy = (Invoke-WebRequest -UseBasicParsing -Uri "http://127.0.0.1:$Port/api/v1/health" -TimeoutSec 3).StatusCode -eq 200 } catch { }
    }
    if (-not $healthy) { throw "Der lokale Server antwortet nicht auf Port $Port (Logs: $logRoot)." }
} finally {
    foreach ($name in @($saved.Keys)) { [Environment]::SetEnvironmentVariable($name, $saved[$name], 'Process') }
}

if (-not $ServerOnly) {
    # Point the separate "Luczor Local Test" profile at this server. The installed app's
    # profile (de.luczor.desktop) is never touched. The device key is entered once in the
    # app (Einstellungen -> Server) because it lives in the OS keychain.
    $profileDir = Join-Path $env:APPDATA 'de.luczor.desktop.local-test'
    $settingsPath = Join-Path $profileDir 'luczor.settings.json'
    New-Item -ItemType Directory -Force -Path $profileDir | Out-Null
    $settings = if (Test-Path -LiteralPath $settingsPath) { Get-Content -LiteralPath $settingsPath -Raw | ConvertFrom-Json } else { [pscustomobject]@{} }
    $settings | Add-Member -NotePropertyName 'luczor_api_base_url' -NotePropertyValue "http://127.0.0.1:$Port" -Force
    Write-Utf8NoBom $settingsPath ($settings | ConvertTo-Json -Depth 20)

    $tauri =Start-Process -FilePath 'cmd.exe' -ArgumentList @('/c', 'pnpm', 'tauri', 'dev', '--config', 'src-tauri/tauri.local-test.conf.json') `
        -WorkingDirectory $appRoot -WindowStyle Hidden -PassThru `
        -RedirectStandardOutput (Join-Path $logRoot 'desktop.out.log') -RedirectStandardError (Join-Path $logRoot 'desktop.err.log')
    $processes += [pscustomobject]@{ name = 'desktop'; id = $tauri.Id; ticks = $tauri.StartTime.ToUniversalTime().Ticks }
}
Write-Utf8NoBom $pidPath (ConvertTo-Json -InputObject @($processes))

Write-Host ''
Write-Host "Lokaler Luczor-Server: http://127.0.0.1:$Port"
Write-Host "Geräteschlüssel für die App: $deviceKeyPath"
if (-not $ServerOnly) { Write-Host "Desktop 'Luczor Local Test' startet (erster Start kompiliert, Logs: $logRoot)." }
Write-Host 'Beenden: run-local-claude.ps1 -Stop'
