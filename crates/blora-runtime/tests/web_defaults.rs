// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use blora_runtime::{Runtime, RuntimeConfig};
use blora_storage::{CreateSession, SqliteStore};
use blora_types::Mode;
use serde_json::json;

#[test]
fn local_web_defaults_preserve_workspace_overrides() {
    if std::env::var_os("BLORA_NETWORK").is_some() {
        let status = std::process::Command::new(std::env::current_exe().unwrap())
            .env_remove("BLORA_NETWORK")
            .status()
            .unwrap();
        assert!(status.success());
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
    let session = || CreateSession {
        title: None,
        workspace_path: dir.path().display().to_string(),
        mode: Mode::Code,
        parent_session_id: None,
    };
    let id = runtime.create_session(session()).unwrap();
    let status = runtime.web_access_status(&id).unwrap();
    assert_eq!(status["version"], 0);
    assert_eq!(status["search"], "ask");
    assert_eq!(status["fetch"], "ask");
    assert_eq!(status["backend"], "auto");
    assert_eq!(status["background"], false);
    assert_eq!(status["fallback"], false);
    runtime
        .set_web_access(
            &id,
            &json!({
                "version":0, "search":"deny", "fetch":"inherit", "backend":"auto",
                "background":false, "fallback":false
            }),
        )
        .unwrap();
    let next = runtime.create_session(session()).unwrap();
    let saved = runtime.web_access_status(&next).unwrap();
    assert_eq!(saved["search"], "deny");
    assert_eq!(saved["fetch"], "inherit");
    let mut config = RuntimeConfig::legacy();
    config.network = Some(false);
    let restricted = Runtime::with_config(SqliteStore::open_in_memory().unwrap(), config);
    let blocked = restricted.create_session(session()).unwrap();
    let status = restricted.web_access_status(&blocked).unwrap();
    assert_eq!(status["network"], "deny");
    assert_eq!(status["search"], "inherit");
    assert_eq!(status["fetch"], "inherit");
}
