// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use super::{SqliteStore, schema};
use crate::preferences::migrate_shadow_evaluation_labels;
use blora_types::{BloraError, Result, SystemClock};
use rusqlite::Connection;
use std::path::Path;
use std::sync::Mutex;

pub(super) fn open(path: impl AsRef<Path>) -> Result<SqliteStore> {
    let path = path.as_ref();
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(BloraError::storage)?;
        restrict_home(parent);
    }
    let connection = Connection::open(path).map_err(BloraError::storage)?;
    from_connection(connection)
}

pub(super) fn open_shared(
    path: impl AsRef<Path>,
    owner_lock_path: impl AsRef<Path>,
) -> Result<SqliteStore> {
    let owner_lock_path = owner_lock_path.as_ref();
    if let Some(parent) = owner_lock_path.parent() {
        std::fs::create_dir_all(parent).map_err(BloraError::storage)?;
        restrict_home(parent);
    }
    match std::fs::symlink_metadata(owner_lock_path) {
        Ok(metadata) if metadata.file_type().is_symlink() || !metadata.is_file() => {
            return Err(BloraError::storage(std::io::Error::new(
                std::io::ErrorKind::PermissionDenied,
                "Runtime owner lock must be a regular non-symlink file",
            )));
        }
        Ok(_) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(BloraError::storage(error)),
    }
    let mut options = std::fs::OpenOptions::new();
    options.create(true).read(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o700);
    }
    let owner_lock = options.open(owner_lock_path).map_err(BloraError::storage)?;
    restrict_home(owner_lock_path);
    use fs4::FileExt;
    FileExt::try_lock_shared(&owner_lock).map_err(|error| {
        let error: std::io::Error = error.into();
        BloraError::storage(error)
    })?;
    let mut store = open(path)?;
    store._owner_lock = Some(owner_lock);
    Ok(store)
}

pub(super) fn open_in_memory() -> Result<SqliteStore> {
    let connection = Connection::open_in_memory().map_err(BloraError::storage)?;
    from_connection(connection)
}

fn from_connection(connection: Connection) -> Result<SqliteStore> {
    connection
        .execute_batch(
            "PRAGMA journal_mode=WAL;
             PRAGMA synchronous=FULL;
             PRAGMA foreign_keys=ON;
             PRAGMA busy_timeout=5000;",
        )
        .map_err(BloraError::storage)?;
    schema::initialize(&connection)?;
    migrate_shadow_evaluation_labels(&connection)?;
    Ok(SqliteStore {
        conn: Mutex::new(connection),
        clock: SystemClock,
        _owner_lock: None,
    })
}

fn restrict_home(path: &Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Ok(metadata) = std::fs::metadata(path) {
            let mut permissions = metadata.permissions();
            permissions.set_mode(0o700);
            let _ = std::fs::set_permissions(path, permissions);
        }
    }
    let _ = path;
}
