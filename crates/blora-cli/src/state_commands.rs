// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use crate::daemon;
use blora_storage::SqliteStore;
use std::path::{Path, PathBuf};

pub(crate) fn resolve_home(home: Option<&Path>) -> Result<PathBuf, Box<dyn std::error::Error>> {
    Ok(match home {
        Some(path) => path.to_path_buf(),
        None => match std::env::var_os("BLORA_HOME") {
            Some(value) => PathBuf::from(value),
            None => dirs::home_dir()
                .ok_or("cannot determine home directory")?
                .join(".blora"),
        },
    })
}

/// Interactive installations review tool work by default. SDK hosts retain their own policy.
pub(crate) fn agent_runtime(store: SqliteStore) -> blora_runtime::Runtime {
    let mut config = blora_runtime::RuntimeConfig::legacy();
    if std::env::var_os("BLORA_RECAP").is_none() {
        config.features.recap = blora_runtime::RecapMode::Work;
    }
    blora_runtime::Runtime::with_config(store, config)
}

pub(crate) fn open_store(home: Option<&Path>) -> Result<SqliteStore, Box<dyn std::error::Error>> {
    let home = resolve_home(home)?;
    daemon::ensure_home_unlocked(&home)?;
    Ok(SqliteStore::open_shared(
        home.join("state.sqlite"),
        home.join("daemon.lock"),
    )?)
}

pub(super) fn backup(
    home: Option<&Path>,
    dest: Option<PathBuf>,
) -> Result<(), Box<dyn std::error::Error>> {
    let home = resolve_home(home)?;
    let _owner = daemon::acquire_exclusive_home(&home)?;
    let src = home.join("state.sqlite");
    if !src.exists() {
        return Err("no state.sqlite to back up".into());
    }
    let dest = dest.unwrap_or_else(|| {
        home.join("backups").join(format!(
            "state-{}.sqlite",
            chrono::Utc::now().format("%Y%m%dT%H%M%SZ")
        ))
    });
    if let Some(parent) = dest.parent() {
        std::fs::create_dir_all(parent)?;
    }
    copy_sqlite(&src, &dest)?;
    println!("{}", dest.display());
    Ok(())
}

pub(super) fn restore(home: Option<&Path>, src: &Path) -> Result<(), Box<dyn std::error::Error>> {
    let resolved_home = resolve_home(home)?;
    let _owner = daemon::acquire_exclusive_home(&resolved_home)?;
    let dest = resolved_home.join("state.sqlite");
    if let Some(parent) = dest.parent() {
        std::fs::create_dir_all(parent)?;
    }
    copy_sqlite(src, &dest)?;
    println!("restored {}", dest.display());
    Ok(())
}

fn copy_sqlite(src: &Path, dest: &Path) -> Result<(), Box<dyn std::error::Error>> {
    std::fs::copy(src, dest)?;
    for suffix in ["-wal", "-shm"] {
        let extra = PathBuf::from(format!("{}{suffix}", src.display()));
        if extra.exists() {
            let target = PathBuf::from(format!("{}{suffix}", dest.display()));
            std::fs::copy(extra, target)?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recap_defaults_to_work_only_for_interactive_runtime() {
        use blora_runtime::RecapMode;
        let runtime = agent_runtime(SqliteStore::open_in_memory().unwrap());
        let expected = if std::env::var_os("BLORA_RECAP").is_some() {
            RecapMode::from_env()
        } else {
            RecapMode::Work
        };
        assert_eq!(runtime.config().features.recap, expected);
        assert_eq!(
            blora_runtime::RuntimeConfig::sdk_default().features.recap,
            RecapMode::Off
        );
    }

    #[test]
    fn copy_sqlite_preserves_database_and_sidecars() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("source.sqlite");
        let destination = dir.path().join("nested/destination.sqlite");
        std::fs::write(&source, b"database").unwrap();
        std::fs::write(format!("{}-wal", source.display()), b"wal").unwrap();
        std::fs::write(format!("{}-shm", source.display()), b"shm").unwrap();

        std::fs::create_dir_all(destination.parent().unwrap()).unwrap();
        copy_sqlite(&source, &destination).unwrap();

        assert_eq!(std::fs::read(&destination).unwrap(), b"database");
        assert_eq!(
            std::fs::read(format!("{}-wal", destination.display())).unwrap(),
            b"wal"
        );
        assert_eq!(
            std::fs::read(format!("{}-shm", destination.display())).unwrap(),
            b"shm"
        );
    }
}
