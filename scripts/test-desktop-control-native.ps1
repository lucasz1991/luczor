# Native desktop control against one window the probe creates itself. Starts no other program.
# -Programs instead starts Editor, Rechner and Explorer, takes pointer and keyboard for a few
# seconds and closes only the windows it opened. Run it only when the user agreed to that.
# The test binary needs the same Common Controls v6 manifest as the packaged application.
param([switch]$Programs)
$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot
$mt = Get-ChildItem 'C:/Program Files (x86)/Windows Kits/10/bin' -Filter mt.exe -Recurse |
    Where-Object FullName -Match '[\\/]x64[\\/]mt\.exe$' | Sort-Object FullName | Select-Object -Last 1
if (-not $mt) { throw 'Windows SDK Manifest Tool (x64 mt.exe) is required.' }
$messages = & cargo test --manifest-path (Join-Path $projectRoot 'src-tauri/Cargo.toml') --lib --no-default-features --features native-browser-smoke --no-run --message-format=json
$compiled = $LASTEXITCODE -eq 0
$records = $messages | ForEach-Object { try { $_ | ConvertFrom-Json } catch { } }
if (-not $compiled) {
    $records | Where-Object { $_.message.level -eq 'error' } | ForEach-Object { $_.message.rendered }
    throw 'Native probe compilation failed.'
}
$probe = $records | Where-Object { $_.reason -eq 'compiler-artifact' -and $_.profile.test -and $_.executable } | Select-Object -Last 1
& $mt.FullName -nologo -manifest (Join-Path $projectRoot 'tests/native/browser-probe.manifest') "-outputresource:$($probe.executable);#1"
if ($LASTEXITCODE -ne 0) { throw 'Native probe manifest embedding failed.' }
# Windows PowerShell turns redirected native stderr into errors; the completion marker decides.
$ErrorActionPreference = 'Continue'
$filters = @(@('commands::desktop_'), @('commands::system'), @('native_desktop_uia_smoke', '--ignored'))
$marker = 'NATIVE_DESKTOP_UIA_OK'
if ($Programs) {
    $filters = , @('native_desktop_programs_smoke', '--ignored')
    $marker = 'NATIVE_DESKTOP_PROGRAMS_OK'
}
$result = foreach ($filter in $filters) {
    & $probe.executable @filter --test-threads=1 --nocapture 2>&1 | ForEach-Object { $line = [string]$_; Write-Host $line; $line }
}
if (($result -match 'test result: FAILED') -or -not ($result -match $marker)) { throw 'Native desktop probe did not complete successfully.' }
