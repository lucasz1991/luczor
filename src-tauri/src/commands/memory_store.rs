//! Crash-safe persistence for the encrypted memory file `luczor.memory.json`.
//!
//! The renderer encrypts before IPC; this module never sees plaintext memory.
//! A save writes a temporary file, makes it durable and atomically renames it
//! over the previous file, so a crash leaves either the old or the new state.
//! One backup generation is kept next to it. A missing, empty or damaged main
//! file is never reported as an empty memory: the backup is offered instead,
//! and a damaged file is renamed aside, never deleted. Without a usable backup
//! the damaged file stays in place until the user explicitly starts over.

use serde::Serialize;
use std::{
    fs,
    io::{self, Read, Seek, Write},
    path::{Path, PathBuf},
    sync::{Mutex, MutexGuard, PoisonError},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tauri::{path::BaseDirectory, AppHandle, Manager, Runtime};

use super::ensure_main_webview;

/// Same name and base directory as the former tauri-plugin-store file, so
/// existing installations keep their data.
pub(super) const MEMORY_STATE_FILE: &str = "luczor.memory.json";
const ENCRYPTED_STATE_KEY: &str = "state_v3_encrypted";
const MAX_MEMORY_STATE_BYTES: usize = 64 * 1024 * 1024;
const BACKUP_MAX_AGE: Duration = Duration::from_secs(10 * 60);
const REPLACE_ATTEMPTS: u32 = 6;
const REPLACE_FIRST_BACKOFF: Duration = Duration::from_millis(20);
const MAX_PRESERVE_CANDIDATES: u32 = 100;

/// Saves and recovery renames share the temporary files: one at a time.
static MEMORY_STATE_LOCK: Mutex<()> = Mutex::new(());

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum MemoryStateStatus {
    /// Neither a memory file nor a usable backup exists: a fresh installation.
    Missing,
    /// The main file holds a non-empty JSON object.
    Ok,
    /// The main file was missing, empty or damaged; the backup is returned.
    Restored,
    /// The main file was damaged and no usable backup exists.
    Corrupt,
}

#[derive(Debug, Eq, PartialEq, Serialize)]
pub struct MemoryStateRead {
    pub status: MemoryStateStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content: Option<String>,
    /// File name (without directory) under which a damaged main file was kept.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preserved: Option<String>,
}

/// Read the memory file, falling back to the backup generation when the main
/// file is missing, empty or damaged. When the backup replaces a damaged main
/// file, the damaged file is renamed to `luczor.memory.json.corrupt-<unix-seconds>`
/// and reported in `preserved`. Without a usable backup the damaged file stays
/// in place and every read reports `corrupt`, so a restart can never turn it
/// into a silently empty memory; only an explicitly confirmed write moves it aside.
#[tauri::command]
pub async fn memory_state_read(window: super::CallerWebview) -> Result<MemoryStateRead, String> {
    ensure_main_webview(&window)?;
    let files = MemoryStateFiles::resolve(window.app_handle())?;
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = lock_memory_state();
        read_state(&files, unix_seconds(SystemTime::now()))
    })
    .await
    .map_err(|_| "memory_state_worker_failed".to_string())?
}

/// Atomically replace the memory file with `content` (a non-empty JSON object)
/// and keep one backup generation. Callers pass `refresh_backup` after
/// deletions so forgotten data does not survive in the backup, and
/// `preserve_damaged` for the first write after the user chose to start over
/// from a damaged file: a damaged main file is then renamed aside, never
/// overwritten. Without it, a damaged main file refuses the write.
#[tauri::command]
pub async fn memory_state_write(
    window: super::CallerWebview,
    content: String,
    refresh_backup: bool,
    preserve_damaged: Option<bool>,
) -> Result<(), String> {
    ensure_main_webview(&window)?;
    let files = MemoryStateFiles::resolve(window.app_handle())?;
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = lock_memory_state();
        write_state(
            &files,
            &content,
            refresh_backup,
            preserve_damaged.unwrap_or(false),
            SystemTime::now(),
        )
    })
    .await
    .map_err(|_| "memory_state_worker_failed".to_string())?
}

/// The memory file and its siblings. All live in one directory, so every
/// rename stays on one volume and is therefore atomic.
#[derive(Clone, Debug)]
pub(super) struct MemoryStateFiles {
    directory: PathBuf,
    main: PathBuf,
    temp: PathBuf,
    backup: PathBuf,
    backup_temp: PathBuf,
}

impl MemoryStateFiles {
    /// Resolve exactly like tauri-plugin-store resolves a relative store path.
    pub(super) fn resolve<R: Runtime>(app: &AppHandle<R>) -> Result<Self, String> {
        let main = app
            .path()
            .resolve(MEMORY_STATE_FILE, BaseDirectory::AppData)
            .map_err(|_| "memory_state_path_unavailable".to_string())?;
        let directory = main
            .parent()
            .ok_or_else(|| "memory_state_path_unavailable".to_string())?;
        Ok(Self::in_directory(directory))
    }

    pub(super) fn in_directory(directory: &Path) -> Self {
        let sibling = |suffix: &str| directory.join(format!("{MEMORY_STATE_FILE}{suffix}"));
        Self {
            directory: directory.to_path_buf(),
            main: directory.join(MEMORY_STATE_FILE),
            temp: sibling(".tmp"),
            backup: sibling(".bak"),
            backup_temp: sibling(".bak.tmp"),
        }
    }
}

/// Whether the main file or its backup holds an encrypted memory state. A file
/// that exists but cannot be read counts as holding one: a wrong "no" would
/// cost the data. A damaged file does not count, since no key decrypts it.
pub(super) fn encrypted_state_on_disk(files: &MemoryStateFiles) -> bool {
    [&files.main, &files.backup]
        .into_iter()
        .any(|path| match inspect(path) {
            Ok(FileState::Valid(text)) => {
                json_object(&text).is_some_and(|object| match object.get(ENCRYPTED_STATE_KEY) {
                    None | Some(serde_json::Value::Null) => false,
                    Some(serde_json::Value::String(envelope)) => !envelope.is_empty(),
                    Some(_) => true,
                })
            }
            Ok(FileState::Missing | FileState::EmptyObject | FileState::Damaged) => false,
            Err(_) => true,
        })
}

/// What a memory file holds, judged without trusting whoever wrote it.
#[derive(Debug, Eq, PartialEq)]
enum FileState {
    Missing,
    /// A non-empty JSON object, returned verbatim.
    Valid(String),
    /// `{}` holds no data. tauri-plugin-store writes it on exit for a store
    /// that was loaded but never filled, so it is no sign of damage.
    EmptyObject,
    /// Empty file, torn write, invalid UTF-8 or JSON, or a non-object value.
    Damaged,
}

/// Errors other than absence are returned, never guessed: a file that cannot
/// be read right now must not be mistaken for a missing one.
fn inspect(path: &Path) -> Result<FileState, String> {
    let file = match fs::File::open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(FileState::Missing),
        Err(_) => return Err("memory_state_read_failed".into()),
    };
    let mut bytes = Vec::new();
    file.take(MAX_MEMORY_STATE_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "memory_state_read_failed".to_string())?;
    if bytes.len() > MAX_MEMORY_STATE_BYTES {
        return Err("memory_state_too_large".into());
    }
    let Ok(text) = String::from_utf8(bytes) else {
        return Ok(FileState::Damaged);
    };
    Ok(match json_object(&text) {
        Some(object) if object.is_empty() => FileState::EmptyObject,
        Some(_) => FileState::Valid(text),
        None => FileState::Damaged,
    })
}

fn json_object(text: &str) -> Option<serde_json::Map<String, serde_json::Value>> {
    match serde_json::from_str(text) {
        Ok(serde_json::Value::Object(object)) => Some(object),
        _ => None,
    }
}

fn read_state(files: &MemoryStateFiles, now_seconds: u64) -> Result<MemoryStateRead, String> {
    let main = match inspect(&files.main)? {
        FileState::Valid(content) => {
            return Ok(MemoryStateRead {
                status: MemoryStateStatus::Ok,
                content: Some(content),
                preserved: None,
            })
        }
        other => other,
    };
    // Judge the backup before touching the main file, so an unreadable backup
    // aborts without side effects.
    let backup = match inspect(&files.backup)? {
        FileState::Valid(content) => Some(content),
        FileState::Missing | FileState::EmptyObject | FileState::Damaged => None,
    };
    let damaged = matches!(main, FileState::Damaged);
    // Only a usable backup may take the damaged file's place. Without one the
    // damaged file stays where it is, so every later read keeps reporting it.
    let preserved = match (&backup, damaged) {
        (Some(_), true) => Some(preserve_damaged(files, now_seconds)?),
        _ => None,
    };
    let status = match (&backup, damaged) {
        (Some(_), _) => MemoryStateStatus::Restored,
        (None, true) => MemoryStateStatus::Corrupt,
        (None, false) => MemoryStateStatus::Missing,
    };
    Ok(MemoryStateRead {
        status,
        content: backup,
        preserved,
    })
}

/// Rename a damaged main file aside, or copy it when the rename is refused.
/// It is never deleted and never overwrites an earlier preserved file.
fn preserve_damaged(files: &MemoryStateFiles, now_seconds: u64) -> Result<String, String> {
    for attempt in 0..MAX_PRESERVE_CANDIDATES {
        let name = match attempt {
            0 => format!("{MEMORY_STATE_FILE}.corrupt-{now_seconds}"),
            _ => format!("{MEMORY_STATE_FILE}.corrupt-{now_seconds}-{attempt}"),
        };
        let target = files.directory.join(&name);
        if !matches!(target.try_exists(), Ok(false)) {
            continue;
        }
        return match replace_with_retry(&files.main, &target) {
            Ok(()) => Ok(name),
            Err(_) => fs::copy(&files.main, &target)
                .map(|_| name)
                .map_err(|_| "memory_state_preserve_failed".to_string()),
        };
    }
    Err("memory_state_preserve_failed".into())
}

fn write_state(
    files: &MemoryStateFiles,
    content: &str,
    refresh_backup: bool,
    preserve_damaged_main: bool,
    now: SystemTime,
) -> Result<(), String> {
    validate_content(content)?;
    fs::create_dir_all(&files.directory).map_err(|_| "memory_state_write_failed".to_string())?;
    // A damaged main file is never overwritten: it is moved aside after the
    // user explicitly chose to start over, and refuses the write otherwise.
    // Ordinary writes only re-check a file that fails the cheap shape test; a
    // file that is briefly locked is left to the retrying atomic replace (the
    // renderer read and validated it right before this write).
    let state = if preserve_damaged_main {
        Some(inspect(&files.main)?)
    } else if main_may_be_damaged(&files.main) {
        inspect(&files.main).ok()
    } else {
        None
    };
    if matches!(state, Some(FileState::Damaged)) {
        if !preserve_damaged_main {
            return Err("memory_state_damaged".into());
        }
        preserve_damaged(files, unix_seconds(now))?;
    }
    replace_atomically(&files.temp, &files.main, content.as_bytes())?;
    if !backup_due(&files.backup, refresh_backup, now) {
        return Ok(());
    }
    match replace_atomically(&files.backup_temp, &files.backup, content.as_bytes()) {
        Ok(()) => Ok(()),
        // After a deletion the old generation must not keep forgotten data.
        Err(_) if refresh_backup => {
            remove_if_present(&files.backup).map_err(|_| "memory_state_backup_failed".to_string())
        }
        // A routine refresh may fail; the previous generation stays usable.
        Err(_) => {
            eprintln!("[luczor] Gedächtnis-Sicherung konnte nicht erneuert werden.");
            Ok(())
        }
    }
}

/// Cheap pre-check before every write: a file this module wrote is a JSON
/// object, so it starts with `{` and ends with `}`. Only a file that fails this
/// (empty, torn, garbage) or cannot be checked gets the full inspection.
fn main_may_be_damaged(path: &Path) -> bool {
    let Ok(mut file) = fs::File::open(path) else {
        // Missing or briefly locked: nothing to check right now.
        return false;
    };
    let Ok(length) = file.metadata().map(|metadata| metadata.len()) else {
        return true;
    };
    if length == 0 {
        return true;
    }
    let edge = length.min(64);
    let mut head = vec![0u8; edge as usize];
    let mut tail = vec![0u8; edge as usize];
    if file.read_exact(&mut head).is_err()
        || file.seek(io::SeekFrom::End(-(edge as i64))).is_err()
        || file.read_exact(&mut tail).is_err()
    {
        return true;
    }
    let first = head.iter().find(|byte| !byte.is_ascii_whitespace());
    let last = tail.iter().rev().find(|byte| !byte.is_ascii_whitespace());
    !(first == Some(&b'{') && last == Some(&b'}'))
}

/// Only what a later read accepts as `ok` may be written: `{}` would read back
/// as "no data" and could let an older backup reappear.
fn validate_content(content: &str) -> Result<(), String> {
    if content.len() > MAX_MEMORY_STATE_BYTES {
        return Err("memory_state_too_large".into());
    }
    match json_object(content) {
        Some(object) if !object.is_empty() => Ok(()),
        _ => Err("memory_state_invalid".into()),
    }
}

fn backup_due(backup: &Path, requested: bool, now: SystemTime) -> bool {
    if requested {
        return true;
    }
    match fs::metadata(backup).and_then(|metadata| metadata.modified()) {
        // A timestamp in the future (clock change) counts as stale as well.
        Ok(modified) => now
            .duration_since(modified)
            .map_or(true, |age| age > BACKUP_MAX_AGE),
        Err(_) => true,
    }
}

/// Write `bytes` to `temp`, make them durable, then atomically rename the
/// temporary file over `target`. A crash leaves the old or the new file.
fn replace_atomically(temp: &Path, target: &Path, bytes: &[u8]) -> Result<(), String> {
    if write_durably(temp, bytes).is_err() {
        let _ = fs::remove_file(temp);
        return Err("memory_state_write_failed".into());
    }
    if replace_with_retry(temp, target).is_err() {
        let _ = fs::remove_file(temp);
        return Err("memory_state_replace_failed".into());
    }
    sync_parent_directory(target);
    Ok(())
}

/// The handle is closed before returning, so the rename never races it.
fn write_durably(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .open(path)?;
    file.write_all(bytes)?;
    file.flush()?;
    file.sync_all()
}

fn replace_with_retry(from: &Path, to: &Path) -> io::Result<()> {
    let mut attempt = 0;
    loop {
        match fs::rename(from, to) {
            Err(error) if attempt + 1 < REPLACE_ATTEMPTS && is_transient_lock(&error) => {
                std::thread::sleep(REPLACE_FIRST_BACKOFF * 2_u32.pow(attempt));
                attempt += 1;
            }
            result => return result,
        }
    }
}

/// Virus scanners and indexers briefly hold files open on Windows.
#[cfg(windows)]
fn is_transient_lock(error: &io::Error) -> bool {
    const ERROR_ACCESS_DENIED: i32 = 5;
    const ERROR_SHARING_VIOLATION: i32 = 32;
    const ERROR_LOCK_VIOLATION: i32 = 33;
    matches!(
        error.raw_os_error(),
        Some(ERROR_ACCESS_DENIED | ERROR_SHARING_VIOLATION | ERROR_LOCK_VIOLATION)
    )
}

#[cfg(not(windows))]
fn is_transient_lock(_error: &io::Error) -> bool {
    false
}

/// Persist the rename itself. Windows offers no portable directory handle for
/// this; NTFS journals the rename.
#[cfg(unix)]
fn sync_parent_directory(target: &Path) {
    if let Some(directory) = target.parent() {
        if let Ok(handle) = fs::File::open(directory) {
            let _ = handle.sync_all();
        }
    }
}

#[cfg(not(unix))]
fn sync_parent_directory(_target: &Path) {}

fn remove_if_present(path: &Path) -> io::Result<()> {
    match fs::remove_file(path) {
        Err(error) if error.kind() != io::ErrorKind::NotFound => Err(error),
        _ => Ok(()),
    }
}

fn lock_memory_state() -> MutexGuard<'static, ()> {
    MEMORY_STATE_LOCK
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
}

fn unix_seconds(now: SystemTime) -> u64 {
    now.duration_since(UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_secs())
}

#[cfg(test)]
mod tests {
    use super::*;

    const STATE: &str = r#"{"state_v3_encrypted":"{\"v\":3,\"iv\":\"aa\",\"data\":\"bb\"}"}"#;
    const NEWER_STATE: &str = r#"{"state_v3_encrypted":"{\"v\":3,\"iv\":\"cc\",\"data\":\"dd\"}"}"#;
    const NOW_SECONDS: u64 = 1_764_400_000;

    /// A unique directory per test, removed even when the test fails.
    struct TempDirectory(PathBuf);

    impl TempDirectory {
        fn new() -> Self {
            let path =
                std::env::temp_dir().join(format!("luczor-memory-store-{}", uuid::Uuid::new_v4()));
            fs::create_dir_all(&path).expect("temporary test directory");
            Self(path)
        }

        fn files(&self) -> MemoryStateFiles {
            MemoryStateFiles::in_directory(&self.0)
        }

        fn names(&self) -> Vec<String> {
            let mut names: Vec<String> = fs::read_dir(&self.0)
                .expect("list test directory")
                .map(|entry| {
                    entry
                        .expect("directory entry")
                        .file_name()
                        .to_string_lossy()
                        .into_owned()
                })
                .collect();
            names.sort();
            names
        }
    }

    impl Drop for TempDirectory {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn read(path: &Path) -> String {
        fs::read_to_string(path).expect("read test file")
    }

    fn corrupt_name(suffix: &str) -> String {
        format!("{MEMORY_STATE_FILE}.corrupt-{NOW_SECONDS}{suffix}")
    }

    #[test]
    fn missing_files_report_a_fresh_installation_without_side_effects() {
        let temp = TempDirectory::new();
        let result = read_state(&temp.files(), NOW_SECONDS).expect("read");
        assert_eq!(
            result,
            MemoryStateRead {
                status: MemoryStateStatus::Missing,
                content: None,
                preserved: None,
            }
        );
        assert!(temp.names().is_empty());
    }

    #[test]
    fn a_valid_main_file_is_returned_verbatim() {
        let temp = TempDirectory::new();
        let files = temp.files();
        fs::write(&files.main, STATE).expect("seed main");
        fs::write(&files.backup, "garbage").expect("seed backup");
        let result = read_state(&files, NOW_SECONDS).expect("read");
        assert_eq!(result.status, MemoryStateStatus::Ok);
        assert_eq!(result.content.as_deref(), Some(STATE));
        assert_eq!(result.preserved, None);
        assert_eq!(read(&files.main), STATE);
    }

    #[test]
    fn a_missing_main_file_falls_back_to_a_valid_backup() {
        let temp = TempDirectory::new();
        let files = temp.files();
        fs::write(&files.backup, STATE).expect("seed backup");
        let result = read_state(&files, NOW_SECONDS).expect("read");
        assert_eq!(result.status, MemoryStateStatus::Restored);
        assert_eq!(result.content.as_deref(), Some(STATE));
        assert_eq!(result.preserved, None);
    }

    #[test]
    fn an_empty_main_file_is_restored_from_the_backup_and_kept_aside() {
        let temp = TempDirectory::new();
        let files = temp.files();
        fs::write(&files.main, "").expect("seed empty main");
        fs::write(&files.backup, STATE).expect("seed backup");
        let result = read_state(&files, NOW_SECONDS).expect("read");
        assert_eq!(result.status, MemoryStateStatus::Restored);
        assert_eq!(result.content.as_deref(), Some(STATE));
        assert_eq!(result.preserved, Some(corrupt_name("")));
        assert!(!files.main.exists());
        assert_eq!(read(&temp.0.join(corrupt_name(""))), "");
        assert_eq!(read(&files.backup), STATE);
    }

    #[test]
    fn garbage_without_backup_stays_corrupt_until_an_explicit_fresh_start() {
        let temp = TempDirectory::new();
        let files = temp.files();
        let torn = r#"{"state_v3_encrypted":"{\"v\":3,\"iv\":"#;
        fs::write(&files.main, torn).expect("seed torn main");
        let expected = MemoryStateRead {
            status: MemoryStateStatus::Corrupt,
            content: None,
            preserved: None,
        };
        // Reads never move the damaged file, so a restart reports it again.
        assert_eq!(read_state(&files, NOW_SECONDS).expect("read"), expected);
        assert_eq!(
            read_state(&files, NOW_SECONDS).expect("read again"),
            expected
        );
        assert_eq!(temp.names(), vec![MEMORY_STATE_FILE.to_string()]);
        assert_eq!(read(&files.main), torn);

        // A write without the user's decision is refused and changes nothing.
        assert_eq!(
            write_state(&files, STATE, false, false, SystemTime::now()),
            Err("memory_state_damaged".into())
        );
        assert_eq!(read(&files.main), torn);

        // Starting over moves the damaged file aside instead of overwriting it.
        let now = UNIX_EPOCH + Duration::from_secs(NOW_SECONDS);
        write_state(&files, STATE, false, true, now).expect("fresh start");
        assert_eq!(read(&files.main), STATE);
        assert_eq!(read(&temp.0.join(corrupt_name(""))), torn);
    }

    #[test]
    fn non_object_json_and_invalid_utf8_count_as_damaged() {
        for damaged in [
            b"[]".as_slice(),
            b"null",
            b"\"text\"",
            b"42",
            b"\0\0\0\0",
            &[0xff, 0xfe, 0x7b, 0x7d],
        ] {
            let temp = TempDirectory::new();
            let files = temp.files();
            fs::write(&files.main, damaged).expect("seed damaged main");
            let result = read_state(&files, NOW_SECONDS).expect("read");
            assert_eq!(result.status, MemoryStateStatus::Corrupt, "{damaged:?}");
            assert_eq!(fs::read(&files.main).expect("kept in place"), damaged);
        }
    }

    #[test]
    fn an_empty_object_holds_no_data_and_is_never_reported_as_corrupt() {
        let temp = TempDirectory::new();
        let files = temp.files();
        fs::write(&files.main, "{}").expect("seed empty object");
        let fresh = read_state(&files, NOW_SECONDS).expect("read");
        assert_eq!(fresh.status, MemoryStateStatus::Missing);
        assert_eq!(fresh.preserved, None);
        assert_eq!(read(&files.main), "{}");

        fs::write(&files.backup, STATE).expect("seed backup");
        let restored = read_state(&files, NOW_SECONDS).expect("read");
        assert_eq!(restored.status, MemoryStateStatus::Restored);
        assert_eq!(restored.content.as_deref(), Some(STATE));
        assert_eq!(restored.preserved, None);
    }

    #[test]
    fn a_damaged_backup_is_not_offered() {
        let temp = TempDirectory::new();
        let files = temp.files();
        fs::write(&files.backup, "{").expect("seed damaged backup");
        assert_eq!(
            read_state(&files, NOW_SECONDS).expect("read").status,
            MemoryStateStatus::Missing
        );
        fs::write(&files.main, "garbage").expect("seed damaged main");
        let result = read_state(&files, NOW_SECONDS).expect("read");
        assert_eq!(result.status, MemoryStateStatus::Corrupt);
        assert_eq!(result.content, None);
    }

    #[test]
    fn preserved_files_never_overwrite_an_earlier_one() {
        let temp = TempDirectory::new();
        let files = temp.files();
        fs::write(temp.0.join(corrupt_name("")), "first").expect("seed earlier copy");
        fs::write(&files.main, "second").expect("seed damaged main");
        fs::write(&files.backup, STATE).expect("seed backup");
        let result = read_state(&files, NOW_SECONDS).expect("read");
        assert_eq!(result.preserved, Some(corrupt_name("-1")));
        assert_eq!(read(&temp.0.join(corrupt_name(""))), "first");
        assert_eq!(read(&temp.0.join(corrupt_name("-1"))), "second");
    }

    #[test]
    fn unreadable_or_oversized_files_fail_closed_without_renaming() {
        let temp = TempDirectory::new();
        let files = temp.files();
        fs::create_dir(&files.main).expect("directory in place of the main file");
        assert_eq!(
            read_state(&files, NOW_SECONDS),
            Err("memory_state_read_failed".into())
        );
        fs::remove_dir(&files.main).expect("remove directory");

        let oversized = fs::File::create(&files.main).expect("create main");
        oversized
            .set_len(MAX_MEMORY_STATE_BYTES as u64 + 1)
            .expect("sparse oversized main");
        drop(oversized);
        assert_eq!(
            read_state(&files, NOW_SECONDS),
            Err("memory_state_too_large".into())
        );
        assert_eq!(temp.names(), vec![MEMORY_STATE_FILE.to_string()]);
    }

    #[test]
    fn writes_replace_the_main_file_atomically_and_leave_no_temporary_files() {
        let temp = TempDirectory::new();
        let files = temp.files();
        // A crashed earlier save may have left a torn temporary file behind.
        fs::write(&files.temp, "torn").expect("seed stale temp");
        write_state(&files, STATE, false, false, SystemTime::now()).expect("first write");
        assert_eq!(read(&files.main), STATE);
        write_state(&files, NEWER_STATE, false, false, SystemTime::now()).expect("second write");
        assert_eq!(read(&files.main), NEWER_STATE);
        assert_eq!(
            temp.names(),
            vec![
                MEMORY_STATE_FILE.to_string(),
                format!("{MEMORY_STATE_FILE}.bak")
            ]
        );
        let result = read_state(&files, NOW_SECONDS).expect("read");
        assert_eq!(result.status, MemoryStateStatus::Ok);
        assert_eq!(result.content.as_deref(), Some(NEWER_STATE));
    }

    #[test]
    fn backup_is_created_when_missing_and_refreshed_only_when_due() {
        let temp = TempDirectory::new();
        let files = temp.files();
        write_state(&files, STATE, false, false, SystemTime::now()).expect("first write");
        assert_eq!(read(&files.backup), STATE, "a missing backup is created");

        write_state(&files, NEWER_STATE, false, false, SystemTime::now()).expect("fresh write");
        assert_eq!(read(&files.main), NEWER_STATE);
        assert_eq!(read(&files.backup), STATE, "a fresh backup is kept");

        let later = SystemTime::now() + BACKUP_MAX_AGE + Duration::from_secs(60);
        write_state(&files, NEWER_STATE, false, false, later).expect("later write");
        assert_eq!(
            read(&files.backup),
            NEWER_STATE,
            "a stale backup is refreshed"
        );

        write_state(&files, STATE, true, false, SystemTime::now()).expect("deletion write");
        assert_eq!(read(&files.backup), STATE, "deletions refresh at once");
    }

    #[test]
    fn a_failed_backup_refresh_never_keeps_forgotten_data() {
        let temp = TempDirectory::new();
        let files = temp.files();
        write_state(&files, STATE, false, false, SystemTime::now()).expect("first write");
        // A directory in place of the backup's temporary file makes it unwritable.
        fs::create_dir(&files.backup_temp).expect("block backup temp");

        let later = SystemTime::now() + BACKUP_MAX_AGE + Duration::from_secs(60);
        write_state(&files, NEWER_STATE, false, false, later).expect("routine write");
        assert_eq!(read(&files.main), NEWER_STATE);
        assert_eq!(
            read(&files.backup),
            STATE,
            "routine failure keeps the generation"
        );

        write_state(&files, NEWER_STATE, true, false, SystemTime::now()).expect("deletion write");
        assert_eq!(read(&files.main), NEWER_STATE);
        assert!(
            !files.backup.exists(),
            "stale backup is removed after a deletion"
        );
    }

    #[test]
    fn invalid_content_is_rejected_without_touching_files() {
        let temp = TempDirectory::new();
        let files = temp.files();
        write_state(&files, STATE, false, false, SystemTime::now()).expect("first write");
        for invalid in [
            "",
            "   ",
            "{",
            "[]",
            "null",
            "\"text\"",
            "{}",
            "{\"a\":1} trailing",
        ] {
            assert_eq!(
                write_state(&files, invalid, true, false, SystemTime::now()),
                Err("memory_state_invalid".into()),
                "{invalid:?}"
            );
        }
        // The size cap is checked before any parsing.
        let oversized = "x".repeat(MAX_MEMORY_STATE_BYTES + 1);
        assert_eq!(
            write_state(&files, &oversized, true, false, SystemTime::now()),
            Err("memory_state_too_large".into())
        );
        assert_eq!(read(&files.main), STATE);
        assert_eq!(read(&files.backup), STATE);
        assert_eq!(
            temp.names(),
            vec![
                MEMORY_STATE_FILE.to_string(),
                format!("{MEMORY_STATE_FILE}.bak")
            ]
        );
    }

    #[cfg(windows)]
    #[test]
    fn replacement_waits_for_a_briefly_locked_target() {
        use std::os::windows::fs::OpenOptionsExt;

        let temp = TempDirectory::new();
        let files = temp.files();
        fs::write(&files.main, STATE).expect("seed main");
        let held = fs::OpenOptions::new()
            .read(true)
            .share_mode(0)
            .open(&files.main)
            .expect("exclusive handle");
        let release = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(50));
            drop(held);
        });
        write_state(&files, NEWER_STATE, false, false, SystemTime::now())
            .expect("write after lock");
        release.join().expect("release thread");
        assert_eq!(read(&files.main), NEWER_STATE);
    }

    #[test]
    fn encrypted_state_detection_counts_only_readable_envelopes() {
        let temp = TempDirectory::new();
        let files = temp.files();
        assert!(!encrypted_state_on_disk(&files));
        for harmless in [
            "{}",
            "",
            r#"{"state_v2":{"version":2}}"#,
            r#"{"state_v3_encrypted":""}"#,
            r#"{"state_v3_encrypted":null}"#,
            r#"{"state_v3_encrypted":"{\"v\":3"#,
        ] {
            fs::write(&files.main, harmless).expect("seed main");
            assert!(!encrypted_state_on_disk(&files), "{harmless:?}");
        }
        fs::write(&files.main, STATE).expect("seed encrypted main");
        assert!(encrypted_state_on_disk(&files));
        fs::remove_file(&files.main).expect("remove main");
        fs::write(&files.backup, STATE).expect("seed encrypted backup");
        assert!(encrypted_state_on_disk(&files));
        fs::remove_file(&files.backup).expect("remove backup");
        fs::create_dir(&files.main).expect("unreadable main");
        assert!(encrypted_state_on_disk(&files));
    }

    #[test]
    fn read_results_serialize_to_the_renderer_contract() {
        let restored = MemoryStateRead {
            status: MemoryStateStatus::Restored,
            content: Some(STATE.into()),
            preserved: Some(corrupt_name("")),
        };
        assert_eq!(
            serde_json::to_value(&restored).expect("serialize"),
            serde_json::json!({
                "status": "restored",
                "content": STATE,
                "preserved": corrupt_name(""),
            })
        );
        for (status, wire) in [
            (MemoryStateStatus::Missing, "missing"),
            (MemoryStateStatus::Ok, "ok"),
            (MemoryStateStatus::Corrupt, "corrupt"),
        ] {
            let result = MemoryStateRead {
                status,
                content: None,
                preserved: None,
            };
            assert_eq!(
                serde_json::to_value(&result).expect("serialize"),
                serde_json::json!({ "status": wire })
            );
        }
    }
}
