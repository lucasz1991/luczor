//! One bounded, non-interactive command in the user's own shell. This is not a sandbox: the
//! command has the user's rights. Admission, Not-Aus and the caller's approval are the boundary.
use super::ensure_main_webview;
use super::execution::{admit, Guarded};
use serde::Deserialize;
use std::path::PathBuf;
use std::process::Command;
use std::time::Duration;

const MAX_OUTPUT: usize = 24_000;

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Shell {
    Powershell,
    Cmd,
    Sh,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ShellRequest {
    command: String,
    shell: Option<Shell>,
    working_directory: Option<String>,
    timeout_seconds: Option<u64>,
}

fn default_shell() -> Shell {
    if cfg!(windows) {
        Shell::Powershell
    } else {
        Shell::Sh
    }
}

#[cfg(windows)]
fn system_executable(relative: &str) -> PathBuf {
    // Never resolve the shell itself through a writable PATH entry or working directory.
    let root = std::env::var_os("SystemRoot").unwrap_or_else(|| "C:\\Windows".into());
    PathBuf::from(root).join("System32").join(relative)
}

#[cfg(windows)]
fn shell_command(shell: Shell, text: &str) -> Result<Command, String> {
    use base64::Engine;
    use std::os::windows::process::CommandExt;
    match shell {
        Shell::Powershell => {
            // The last statement decides the exit code, as in an interactive session.
            let script = format!(
                "{text}\nif (-not $?) {{ if ($LASTEXITCODE) {{ exit $LASTEXITCODE }} else {{ exit 1 }} }}"
            );
            let bytes: Vec<u8> = script.encode_utf16().flat_map(u16::to_le_bytes).collect();
            let encoded = base64::engine::general_purpose::STANDARD.encode(bytes);
            if encoded.len() > 30_000 {
                return Err("system_shell_command_too_long".into());
            }
            // -EncodedCommand would turn redirected errors into CLIXML instead of readable text.
            let loader = format!("$ProgressPreference='SilentlyContinue'; [Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); $OutputEncoding=[Console]::OutputEncoding; . ([scriptblock]::Create([Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('{encoded}'))))");
            let mut command =
                Command::new(system_executable("WindowsPowerShell\\v1.0\\powershell.exe"));
            command.args([
                "-NoLogo",
                "-NoProfile",
                "-NonInteractive",
                "-OutputFormat",
                "Text",
                "-Command",
                &loader,
            ]);
            Ok(command)
        }
        Shell::Cmd => {
            if text.contains(['\r', '\n']) {
                return Err("system_shell_cmd_requires_one_line".into());
            }
            // A cmd keeps the code page it started with, so a second one runs the command in UTF-8.
            // Delayed expansion passes the text on unparsed; only the inner cmd interprets it.
            let cmd = system_executable("cmd.exe");
            let mut command = Command::new(&cmd);
            command
                .args(["/D", "/V:ON", "/S", "/C"])
                .raw_arg(format!(
                    // The full path: with an incomplete PATH, umlauts would arrive garbled.
                    "\"\"{}\" 65001>nul & \"{}\" /D /V:OFF /S /C \"!LUCZOR_SHELL_COMMAND!\"\"",
                    system_executable("chcp.com").display(),
                    cmd.display()
                ))
                .env("LUCZOR_SHELL_COMMAND", text);
            Ok(command)
        }
        Shell::Sh => Err("system_shell_unavailable".into()),
    }
}

#[cfg(not(windows))]
fn shell_command(shell: Shell, text: &str) -> Result<Command, String> {
    if shell != Shell::Sh {
        return Err("system_shell_unavailable".into());
    }
    let mut command = Command::new("/bin/sh");
    command.args(["-c", text]);
    Ok(command)
}

fn working_directory(requested: Option<&str>) -> Result<PathBuf, String> {
    let path = match requested.map(str::trim).filter(|path| !path.is_empty()) {
        Some(path) => PathBuf::from(path),
        None => std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" })
            .map(PathBuf::from)
            .ok_or("system_shell_directory_invalid")?,
    };
    if !path.is_absolute() || !path.is_dir() {
        return Err("system_shell_directory_invalid".into());
    }
    Ok(path)
}

pub(super) fn run(payload: Guarded<ShellRequest>) -> Result<serde_json::Value, String> {
    let lease = admit(&payload.execution, true)?;
    let request = payload.request;
    let text = request.command.trim();
    if text.is_empty() || text.len() > 8_000 || text.contains('\0') {
        return Err("system_shell_command_invalid".into());
    }
    let timeout = request.timeout_seconds.unwrap_or(60);
    if !(1..=600).contains(&timeout) {
        return Err("system_shell_timeout_invalid".into());
    }
    let directory = working_directory(request.working_directory.as_deref())?;
    let mut command = shell_command(request.shell.unwrap_or_else(default_shell), text)?;
    command.current_dir(&directory);
    let started = std::time::Instant::now();
    let output = super::process::run_bounded_command_guarded(
        command,
        None,
        Duration::from_secs(timeout),
        MAX_OUTPUT,
        Some(lease),
    )?;
    Ok(serde_json::json!({
        "ok": output.success,
        "exitCode": output.code,
        "stdout": output.stdout,
        "stderr": output.stderr,
        "stdoutTruncated": output.stdout_truncated,
        "stderrTruncated": output.stderr_truncated,
        "timedOut": output.timed_out,
        "durationMs": started.elapsed().as_millis() as u64,
        "workingDirectory": directory.to_string_lossy(),
    }))
}

#[tauri::command]
pub async fn system_shell_run(
    window: super::CallerWebview,
    payload: Guarded<ShellRequest>,
) -> Result<serde_json::Value, String> {
    ensure_main_webview(&window)?;
    tauri::async_runtime::spawn_blocking(move || run(payload))
        .await
        .map_err(|_| "system_shell_worker_failed")?
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    fn execute(
        shell: Shell,
        text: &str,
        seconds: u64,
    ) -> super::super::process::BoundedProcessOutput {
        let mut command = shell_command(shell, text).unwrap();
        command.current_dir(working_directory(None).unwrap());
        super::super::process::run_bounded_command(
            command,
            None,
            Duration::from_secs(seconds),
            MAX_OUTPUT,
        )
        .unwrap()
    }
    #[test]
    fn powershell_keeps_unicode_quotes_lines_and_exit_codes() {
        let output = execute(
            Shell::Powershell,
            "$wert = \"Grüße 'A' & B\"\nWrite-Output $wert # Kommentar",
            30,
        );
        assert!(output.success, "{}", output.stderr);
        assert_eq!(output.stdout.trim(), "Grüße 'A' & B");
        let failed = execute(Shell::Powershell, "cmd.exe /c exit 7", 30);
        assert_eq!(failed.code, 7);
        let missing = execute(Shell::Powershell, "Get-Item C:\\gibt-es-nicht-luczor", 30);
        assert!(!missing.success && !missing.stderr.is_empty());
        assert!(!missing.stderr.contains("CLIXML"), "{}", missing.stderr);
    }
    #[test]
    fn cmd_keeps_quotes_and_rejects_multiple_lines() {
        let output = execute(Shell::Cmd, "echo \"Größe & mehr\"&& exit 3", 30);
        assert_eq!(output.code, 3);
        assert!(
            output.stdout.contains("\"Größe & mehr\""),
            "{}",
            output.stdout
        );
        assert!(shell_command(Shell::Cmd, "echo a\necho b").is_err());
        // UTF-8 output must not depend on the PATH of the app.
        let mut command = shell_command(Shell::Cmd, "echo Größe").unwrap();
        command
            .current_dir(working_directory(None).unwrap())
            .env("PATH", "");
        let output = super::super::process::run_bounded_command(
            command,
            None,
            Duration::from_secs(30),
            MAX_OUTPUT,
        )
        .unwrap();
        assert!(output.stdout.contains("Größe"), "{}", output.stdout);
    }
    #[test]
    fn prompts_cannot_wait_and_timeouts_stop_the_command() {
        let started = std::time::Instant::now();
        let output = execute(Shell::Powershell, "Start-Sleep -Seconds 60", 2);
        assert!(output.timed_out && started.elapsed() < Duration::from_secs(10));
        let prompt = execute(Shell::Cmd, "set /p x=Eingabe:", 10);
        assert!(!prompt.timed_out);
    }
    #[test]
    fn directories_must_exist_and_be_absolute() {
        assert!(working_directory(Some("relativ")).is_err());
        assert!(working_directory(Some("C:\\gibt-es-nicht-luczor")).is_err());
        assert!(working_directory(Some("C:\\Windows")).is_ok());
    }
}
