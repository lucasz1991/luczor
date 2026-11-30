//! Linux has no persistent WebKitGTK camera/microphone profile API. Keep only
//! explicit grants in the app's private local database, separated by origin.
use super::{DeviceKind, PermissionDecision, PermissionStatus};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use std::path::Path;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
struct Entry {
    granted: bool,
    generation: i64,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(super) struct Snapshot {
    camera: Entry,
    microphone: Entry,
}

impl Snapshot {
    fn entry(&self, kind: DeviceKind) -> Entry {
        match kind {
            DeviceKind::Camera => self.camera,
            DeviceKind::Microphone => self.microphone,
        }
    }

    pub(super) fn allows(&self, kinds: &[DeviceKind]) -> bool {
        !kinds.is_empty() && kinds.iter().all(|kind| self.entry(*kind).granted)
    }

    pub(super) fn status(self) -> PermissionStatus {
        let decision = |entry: Entry| {
            if entry.granted {
                PermissionDecision::Granted
            } else {
                PermissionDecision::Prompt
            }
        };
        PermissionStatus {
            camera: decision(self.camera),
            microphone: decision(self.microphone),
        }
    }
}

fn name(kind: DeviceKind) -> &'static str {
    match kind {
        DeviceKind::Camera => "camera",
        DeviceKind::Microphone => "microphone",
    }
}

fn db(path: &Path) -> rusqlite::Result<Connection> {
    let connection = Connection::open(path)?;
    connection.execute_batch("CREATE TABLE IF NOT EXISTS device_grants (
        origin TEXT NOT NULL, device TEXT NOT NULL, granted INTEGER NOT NULL, generation INTEGER NOT NULL,
        PRIMARY KEY(origin, device)
    )")?;
    Ok(connection)
}

fn read(connection: &Connection, origin: &str) -> rusqlite::Result<Snapshot> {
    let entry = |kind| {
        connection
            .query_row(
                "SELECT granted, generation FROM device_grants WHERE origin = ?1 AND device = ?2",
                params![origin, name(kind)],
                |row| {
                    Ok(Entry {
                        granted: row.get(0)?,
                        generation: row.get(1)?,
                    })
                },
            )
            .optional()
            .map(Option::unwrap_or_default)
    };
    Ok(Snapshot {
        camera: entry(DeviceKind::Camera)?,
        microphone: entry(DeviceKind::Microphone)?,
    })
}

pub(super) fn available(path: &Path, origin: &str) -> rusqlite::Result<Snapshot> {
    read(&db(path)?, origin)
}

/// Check only the requested kinds. Resetting a pending microphone dialog thus
/// invalidates that dialog without changing a camera-only decision elsewhere.
pub(super) fn confirm(
    path: &Path,
    origin: &str,
    kinds: &[DeviceKind],
    shown: Snapshot,
    remember: bool,
) -> rusqlite::Result<bool> {
    let mut connection = db(path)?;
    let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let now = read(&transaction, origin)?;
    if kinds.is_empty()
        || kinds
            .iter()
            .any(|kind| now.entry(*kind).generation != shown.entry(*kind).generation)
    {
        return Ok(false);
    }
    if remember {
        for kind in kinds {
            transaction.execute(
                "INSERT INTO device_grants(origin,device,granted,generation) VALUES(?1,?2,1,0)
                ON CONFLICT(origin,device) DO UPDATE SET granted = 1",
                params![origin, name(*kind)],
            )?;
        }
    }
    transaction.commit()?;
    Ok(true)
}

pub(super) fn forget(
    path: &Path,
    origin: &str,
    kind: DeviceKind,
) -> rusqlite::Result<PermissionStatus> {
    let mut connection = db(path)?;
    let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
    transaction.execute(
        "INSERT INTO device_grants(origin,device,granted,generation) VALUES(?1,?2,0,1)
        ON CONFLICT(origin,device) DO UPDATE SET granted = 0, generation = generation + 1",
        params![origin, name(kind)],
    )?;
    let status = read(&transaction, origin)?.status();
    transaction.commit()?;
    Ok(status)
}

#[cfg(test)]
mod tests {
    use super::*;
    use DeviceKind::{Camera, Microphone};

    #[test]
    fn explicit_grants_survive_reopening_and_are_device_and_origin_scoped() {
        let path =
            std::env::temp_dir().join(format!("luczor-media-{}.sqlite", uuid::Uuid::new_v4()));
        let origin = "tauri://localhost";
        let first = available(&path, origin).unwrap();
        assert_eq!(first.status(), PermissionStatus::default());
        assert!(confirm(&path, origin, &[Camera, Microphone], first, false).unwrap());
        assert_eq!(
            available(&path, origin).unwrap().status(),
            PermissionStatus::default()
        );
        assert!(confirm(&path, origin, &[Camera], first, true).unwrap());
        let next = available(&path, origin).unwrap();
        assert!(next.allows(&[Camera]));
        assert!(!next.allows(&[Camera, Microphone]));
        assert!(!available(&path, "http://127.0.0.1:1420")
            .unwrap()
            .allows(&[Camera]));
        assert!(confirm(&path, origin, &[Microphone], next, true).unwrap());
        assert!(available(&path, origin)
            .unwrap()
            .allows(&[Camera, Microphone]));
        let reset = forget(&path, origin, Camera).unwrap();
        assert_eq!(reset.camera, PermissionDecision::Prompt);
        assert_eq!(reset.microphone, PermissionDecision::Granted);
        assert!(!confirm(&path, origin, &[Camera, Microphone], next, true).unwrap());
        assert!(confirm(&path, origin, &[Microphone], next, false).unwrap());
        assert!(!available(&path, origin).unwrap().allows(&[Camera]));
        std::fs::remove_file(path).unwrap();
    }
}
