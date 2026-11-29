use keyring::{Entry, Error as KeyringError};
use serde::Deserialize;
use std::sync::{Mutex, PoisonError};
use tauri::Manager;
use uuid::Uuid;

use super::ensure_main_webview;
use super::memory_store::{self, MemoryStateFiles};

const KEYRING_ACCOUNT: &str = "luczor_device_key";
const MEMORY_KEYRING_ACCOUNT: &str = "luczor_memory_encryption_key_v1";
const MAX_DEVICE_KEY_BYTES: usize = 4_096;
/// Renderer contract: the credential store lost the seed of existing data.
const MEMORY_KEY_MISSING: &str = "memory_key_missing";

/// Concurrent first calls must agree on one seed instead of each creating one.
static MEMORY_KEY_LOCK: Mutex<()> = Mutex::new(());

#[derive(Debug, Eq, PartialEq)]
struct KeyringTarget<'a> {
    service: &'a str,
    account: &'static str,
}

#[derive(Deserialize)]
pub struct DeviceKeyPayload {
    pub value: String,
}

/// Read the Luczor device credential from the current user's OS credential
/// store (Windows Credential Manager, macOS Keychain, Linux Secret Service).
#[tauri::command]
pub async fn device_key_get(
    window: crate::commands::CallerWebview,
) -> Result<Option<String>, String> {
    ensure_main_webview(&window)?;
    let app_identifier = active_app_identifier(&window);
    tauri::async_runtime::spawn_blocking(move || read_device_key(&app_identifier))
        .await
        .map_err(|error| format!("OS credential task failed: {error}"))?
}

/// Store only the device credential. No generic secret-name parameter is
/// accepted, so a compromised frontend cannot turn this into a keychain API.
#[tauri::command]
pub async fn device_key_set(
    window: crate::commands::CallerWebview,
    payload: DeviceKeyPayload,
) -> Result<(), String> {
    ensure_main_webview(&window)?;
    validate_device_key(&payload.value)?;
    let app_identifier = active_app_identifier(&window);
    tauri::async_runtime::spawn_blocking(move || {
        entry(&app_identifier)?
            .set_password(&payload.value)
            .map_err(map_keyring_error)
    })
    .await
    .map_err(|error| format!("OS credential task failed: {error}"))?
}

#[tauri::command]
pub async fn device_key_delete(window: crate::commands::CallerWebview) -> Result<(), String> {
    ensure_main_webview(&window)?;
    let app_identifier = active_app_identifier(&window);
    tauri::async_runtime::spawn_blocking(move || {
        match entry(&app_identifier)?.delete_credential() {
            Ok(()) | Err(KeyringError::NoEntry) => Ok(()),
            Err(error) => Err(map_keyring_error(error)),
        }
    })
    .await
    .map_err(|error| format!("OS credential task failed: {error}"))?
}

/// Return a stable random key seed kept only in the operating-system
/// credential store. The renderer derives an AES-256 key from this seed and
/// never persists it alongside the encrypted memory file. A missing entry only
/// yields a new seed while no encrypted memory exists on disk; otherwise the
/// call fails with `memory_key_missing` instead of orphaning that data.
#[tauri::command]
pub async fn memory_key_get_or_create(
    window: crate::commands::CallerWebview,
) -> Result<String, String> {
    ensure_main_webview(&window)?;
    let app_identifier = active_app_identifier(&window);
    let memory_files = MemoryStateFiles::resolve(window.app_handle());
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = MEMORY_KEY_LOCK
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        let entry = memory_entry(&app_identifier)?;
        match entry.get_password() {
            Ok(value) => validate_memory_key(&value).map(|_| value),
            Err(KeyringError::NoEntry) => {
                if missing_memory_key_action(&memory_files?) == MissingMemoryKey::Refuse {
                    return Err(MEMORY_KEY_MISSING.into());
                }
                let value = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
                entry.set_password(&value).map_err(map_keyring_error)?;
                Ok(value)
            }
            Err(error) => Err(map_keyring_error(error)),
        }
    })
    .await
    .map_err(|error| format!("OS credential task failed: {error}"))?
}

/// What a missing memory-key entry may lead to.
#[derive(Debug, Eq, PartialEq)]
enum MissingMemoryKey {
    /// Fresh installation: nothing on disk depends on an earlier seed.
    CreateSeed,
    /// Encrypted memory exists. A new seed would silently make it, and every
    /// other store keyed by the same seed, unreadable.
    Refuse,
}

fn missing_memory_key_action(memory_files: &MemoryStateFiles) -> MissingMemoryKey {
    if memory_store::encrypted_state_on_disk(memory_files) {
        MissingMemoryKey::Refuse
    } else {
        MissingMemoryKey::CreateSeed
    }
}

fn active_app_identifier(window: &crate::commands::CallerWebview) -> String {
    window.app_handle().config().identifier.clone()
}

pub(super) fn read_device_key(app_identifier: &str) -> Result<Option<String>, String> {
    match entry(app_identifier)?.get_password() {
        Ok(value) => {
            validate_device_key(&value)?;
            Ok(Some(value))
        }
        Err(KeyringError::NoEntry) => Ok(None),
        Err(error) => Err(map_keyring_error(error)),
    }
}

fn entry(app_identifier: &str) -> Result<Entry, String> {
    let target = keyring_target(app_identifier, KEYRING_ACCOUNT);
    Entry::new(target.service, target.account).map_err(map_keyring_error)
}

fn memory_entry(app_identifier: &str) -> Result<Entry, String> {
    let target = keyring_target(app_identifier, MEMORY_KEYRING_ACCOUNT);
    Entry::new(target.service, target.account).map_err(map_keyring_error)
}

fn keyring_target<'a>(app_identifier: &'a str, account: &'static str) -> KeyringTarget<'a> {
    KeyringTarget {
        service: app_identifier,
        account,
    }
}

fn validate_device_key(value: &str) -> Result<(), String> {
    if value.is_empty() {
        return Err("Device key is empty.".into());
    }
    if value.len() > MAX_DEVICE_KEY_BYTES {
        return Err("Device key exceeds the 4096-byte limit.".into());
    }
    if value.chars().any(char::is_control) {
        return Err("Device key contains control characters.".into());
    }
    Ok(())
}

fn validate_memory_key(value: &str) -> Result<(), String> {
    if value.len() != 64 || !value.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err("The stored memory encryption key is invalid.".into());
    }
    Ok(())
}

fn map_keyring_error(error: KeyringError) -> String {
    match error {
        KeyringError::NoStorageAccess(_) => {
            "The operating-system credential store is locked or unavailable.".into()
        }
        KeyringError::NoDefaultStore | KeyringError::NotSupportedByStore(_) => {
            "No supported operating-system credential store is available.".into()
        }
        KeyringError::TooLong(_, _) => {
            "The device key exceeds the operating-system credential limit.".into()
        }
        _ => "The operating-system credential store operation failed.".into(),
    }
}

#[cfg(test)]
mod tests {
    use super::{
        keyring_target, missing_memory_key_action, validate_device_key, validate_memory_key,
        MissingMemoryKey, KEYRING_ACCOUNT, MAX_DEVICE_KEY_BYTES, MEMORY_KEYRING_ACCOUNT,
        MEMORY_KEY_MISSING,
    };
    use crate::commands::memory_store::{MemoryStateFiles, MEMORY_STATE_FILE};
    use std::{fs, path::PathBuf};

    const PRODUCTION_IDENTIFIER: &str = "de.luczor.desktop";
    const LOCAL_TEST_IDENTIFIER: &str = "de.luczor.desktop.local-test";
    const ENCRYPTED_STATE: &str = r#"{"state_v3_encrypted":"{\"v\":3,\"iv\":\"aa\"}"}"#;

    /// A unique memory directory per test, removed even when the test fails.
    struct MemoryDirectory(PathBuf);

    impl MemoryDirectory {
        fn new() -> Self {
            let path =
                std::env::temp_dir().join(format!("luczor-memory-key-{}", uuid::Uuid::new_v4()));
            fs::create_dir_all(&path).expect("temporary memory directory");
            Self(path)
        }

        fn main(&self) -> PathBuf {
            self.0.join(MEMORY_STATE_FILE)
        }

        fn backup(&self) -> PathBuf {
            self.0.join(format!("{MEMORY_STATE_FILE}.bak"))
        }

        fn action(&self) -> MissingMemoryKey {
            missing_memory_key_action(&MemoryStateFiles::in_directory(&self.0))
        }
    }

    impl Drop for MemoryDirectory {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn missing_memory_key_creates_a_seed_only_without_encrypted_memory_on_disk() {
        let directory = MemoryDirectory::new();
        assert_eq!(directory.action(), MissingMemoryKey::CreateSeed);
        // Plugin-store's empty map, legacy plaintext and torn files hold
        // nothing a lost seed could still decrypt.
        for harmless in [
            "{}",
            r#"{"state_v2":{"version":2,"records":[]}}"#,
            r#"{"state_v3_encrypted":""}"#,
            r#"{"state_v3_encrypted":"{\"v\":3,\"iv"#,
        ] {
            fs::write(directory.main(), harmless).expect("seed memory file");
            assert_eq!(
                directory.action(),
                MissingMemoryKey::CreateSeed,
                "{harmless:?}"
            );
        }

        fs::write(directory.main(), ENCRYPTED_STATE).expect("seed encrypted memory");
        assert_eq!(directory.action(), MissingMemoryKey::Refuse);

        fs::remove_file(directory.main()).expect("remove memory file");
        fs::write(directory.backup(), ENCRYPTED_STATE).expect("seed encrypted backup");
        assert_eq!(directory.action(), MissingMemoryKey::Refuse);

        fs::write(directory.main(), "torn").expect("seed damaged memory file");
        assert_eq!(directory.action(), MissingMemoryKey::Refuse);
    }

    #[test]
    fn an_unreadable_memory_file_never_gets_a_new_seed() {
        let directory = MemoryDirectory::new();
        fs::create_dir(directory.main()).expect("directory in place of the memory file");
        assert_eq!(directory.action(), MissingMemoryKey::Refuse);
    }

    #[test]
    fn missing_memory_key_error_is_a_stable_renderer_contract() {
        assert_eq!(MEMORY_KEY_MISSING, "memory_key_missing");
    }

    #[test]
    fn app_identifier_is_the_keyring_service_boundary() {
        let production = keyring_target(PRODUCTION_IDENTIFIER, KEYRING_ACCOUNT);
        let local_test = keyring_target(LOCAL_TEST_IDENTIFIER, KEYRING_ACCOUNT);

        assert_eq!(production.service, PRODUCTION_IDENTIFIER);
        assert_eq!(local_test.service, LOCAL_TEST_IDENTIFIER);
        assert_ne!(production, local_test);
    }

    #[test]
    fn device_and_memory_keys_keep_distinct_accounts_per_app_identifier() {
        for identifier in [PRODUCTION_IDENTIFIER, LOCAL_TEST_IDENTIFIER] {
            let device = keyring_target(identifier, KEYRING_ACCOUNT);
            let memory = keyring_target(identifier, MEMORY_KEYRING_ACCOUNT);

            assert_eq!(device.service, memory.service);
            assert_ne!(device.account, memory.account);
            assert_ne!(device, memory);
        }
    }

    #[test]
    fn device_key_validation_has_explicit_empty_control_and_size_boundaries() {
        assert!(validate_device_key("valid-device-token").is_ok());
        assert!(validate_device_key("").is_err());
        assert!(validate_device_key("line\nbreak").is_err());
        assert!(validate_device_key(&"x".repeat(MAX_DEVICE_KEY_BYTES)).is_ok());
        assert!(validate_device_key(&"x".repeat(MAX_DEVICE_KEY_BYTES + 1)).is_err());
    }

    #[test]
    fn memory_key_requires_exactly_256_bits_of_hex_key_material() {
        assert!(validate_memory_key(&"a".repeat(64)).is_ok());
        assert!(validate_memory_key(&"a".repeat(63)).is_err());
        assert!(validate_memory_key(&"z".repeat(64)).is_err());
    }
}
