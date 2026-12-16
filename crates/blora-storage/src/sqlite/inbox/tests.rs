// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use super::*;
use crate::{InMemoryStore, RuntimeStore};
use blora_events::UserInput;
use serde_json::json;

fn session(store: &dyn RuntimeStore) -> SessionId {
    store
        .create_session(CreateSession {
            title: None,
            workspace_path: ".".into(),
            mode: Mode::Code,
            parent_session_id: None,
        })
        .unwrap()
}

#[test]
fn dual_queue_and_legacy_steers() {
    let memory = InMemoryStore::new().unwrap();
    let store: &dyn RuntimeStore = &memory;
    let sid = session(store);
    let other = session(store);
    let files = json!([{"name":"input.txt"}]);
    let push = || {
        store
            .inbox_push(&sid, "follow_up", "original", &files, "key")
            .unwrap()
    };
    let id = push().id;
    let update = |action, text| store.inbox_update(&sid, id, action, text).unwrap();
    store.queue_steer(&sid, "legacy").unwrap();
    store
        .inbox_push(&sid, "steer", "now", &json!([]), "")
        .unwrap();
    assert!(store.inbox_update(&sid, 0, "pause", None).unwrap());
    assert!(store.inbox_paused(&sid).unwrap());
    assert!(!update("claim", None));
    assert!(store.take_steers(&sid).unwrap().is_empty());
    assert!(store.inbox_update(&sid, 0, "resume", None).unwrap());
    assert_eq!(store.take_steers(&sid).unwrap(), ["legacy", "now"]);
    assert!(!store.inbox_update(&other, id, "cancel", None).unwrap());
    assert!(update("edit", Some("edited")));
    assert!(update("promote", None));
    let retry = push();
    assert_eq!(retry.id, id);
    assert_eq!(retry.text, "edited");
    assert_eq!(retry.mode, "steer");
    assert_eq!(retry.attachments, files);
    assert!(
        store
            .inbox_push(&sid, "follow_up", "different", &files, "key")
            .is_err()
    );
    assert!(update("claim", None));
    assert!(!update("claim", None));
    assert!(!update("edit", Some("blocked")));
    assert!(!update("cancel", None));
    assert!(store.take_steers(&sid).unwrap().is_empty());
    store.queue_steer(&sid, "clear me").unwrap();
    assert!(store.inbox_update(&sid, 0, "clear", None).unwrap());
    assert_eq!(store.inbox_list(&sid).unwrap().len(), 1);
    assert!(update("release", None));
    assert!(update("cancel", None));
    assert_eq!(push().status, "cancelled");
    assert!(store.inbox_list(&sid).unwrap().is_empty());
}

#[test]
fn input_and_delivery_commit_together() {
    let store = SqliteStore::open_in_memory().unwrap();
    let sid = session(&store);
    let other = session(&store);
    let push = || {
        store
            .inbox_push(&sid, "follow_up", "hello", &json!([]), "k")
            .unwrap()
    };
    let id = push().id;
    let mut input = NewEvent::new(
        sid.clone(),
        KnownPayload::UserInput(UserInput {
            text: "hello".into(),
            ..Default::default()
        }),
    );
    input.metadata.insert("inbox_id".into(), json!(id));
    assert!(store.append(input.clone()).is_err());
    assert!(store.inbox_update(&sid, id, "claim", None).unwrap());
    let mut invalid = input.clone();
    invalid.session_id = other;
    assert!(store.append(invalid).is_err());
    store.lock().execute_batch("CREATE TRIGGER refuse BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT, 'reject'); END;").unwrap();
    assert!(store.append(input.clone()).is_err());
    store.lock().execute_batch("DROP TRIGGER refuse").unwrap();
    assert_eq!(push().status, "claimed");
    store.append(input.clone()).unwrap();
    assert!(store.append(input).is_err());
    assert_eq!(store.load_events(&sid).unwrap().len(), 2);
    assert_eq!(push().status, "delivered");
    assert!(store.inbox_list(&sid).unwrap().is_empty());
}

#[test]
fn migrate_legacy_and_reopen_without_stealing_live_claims() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("inbox.sqlite");
    let sid = {
        let store = SqliteStore::open(&path).unwrap();
        session(&store)
    };
    {
        let db = Connection::open(&path).unwrap();
        db.execute_batch("DROP TABLE steers; CREATE TABLE steers (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, message TEXT NOT NULL, created_at TEXT NOT NULL, consumed_at TEXT);").unwrap();
        db.execute("INSERT INTO steers(session_id,message,created_at,consumed_at) VALUES (?1,'old','','done'),(?1,'live','',NULL), (?1,'orphan','',NULL)",[sid.as_str()]).unwrap();
    }
    let first = SqliteStore::open(&path).unwrap();
    let items = first.inbox_list(&sid).unwrap();
    assert_eq!(items.len(), 2);
    for item in &items {
        assert!(first.inbox_update(&sid, item.id, "claim", None).unwrap());
    }
    first
        .lock()
        .execute(
            "UPDATE steers SET owner_pid=99999999 WHERE message='orphan'",
            [],
        )
        .unwrap();
    first.inbox_update(&sid, 0, "pause", None).unwrap();
    let second = SqliteStore::open(&path).unwrap();
    assert!(second.inbox_paused(&sid).unwrap());
    let items = second.inbox_list(&sid).unwrap();
    assert_eq!(items[0].status, "claimed");
    #[cfg(target_os = "linux")]
    assert_eq!(items[1].status, "pending");
    assert!(
        first
            .inbox_update(&sid, items[0].id, "deliver", None)
            .unwrap()
    );
    assert!(
        !second
            .inbox_update(&sid, items[0].id, "deliver", None)
            .unwrap()
    );
}
