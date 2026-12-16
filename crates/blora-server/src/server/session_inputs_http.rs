// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use super::*;

fn session(h: &OAuthHarness) -> SessionId {
    h.state
        .runtime
        .create_session(CreateSession {
            title: None,
            workspace_path: h.state.workspace.display().to_string(),
            mode: Mode::Code,
            parent_session_id: None,
        })
        .unwrap()
}

async fn wait_idle(h: &OAuthHarness, id: &SessionId) {
    tokio::time::timeout(Duration::from_secs(5), async {
        while h.state.cancels.lock().unwrap().contains_key(id.as_str()) {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    assert!(h.state.runtime.pending_inputs(id).unwrap().is_empty());
}

#[tokio::test]
async fn paused_queue_mutations_retries_legacy_and_resume() {
    let h = OAuthHarness::new(false).await;
    let id = session(&h);
    let path = format!("/api/sessions/{id}/inputs");
    h.state.runtime.update_input(&id, 0, "pause", None).unwrap();
    let body = json!({"mode":"follow_up", "text":"first", "client_message_id":"a"});
    let (first, retry) = tokio::join!(
        h.request(&path, "", Some(body.clone()), ""),
        h.request(&path, "", Some(body.clone()), "")
    );
    assert_eq!(first.0, 200, "{}", first.2);
    assert_eq!(first, retry);
    let row: Value = serde_json::from_str(&first.2).unwrap();
    let item = format!("{path}/{}", row["id"]);
    let mut conflict = body.clone();
    conflict["text"] = json!("other");
    assert_eq!(h.request(&path, "", Some(conflict), "").await.0, 409);
    let request = axum::http::Request::patch(&item)
        .header("host", "localhost")
        .header("content-type", "application/json")
        .body(axum::body::Body::from(r#"{"text":"edited"}"#))
        .unwrap();
    assert_eq!(
        app(h.state.clone())
            .oneshot(request)
            .await
            .unwrap()
            .status(),
        200
    );
    for status in [200, 409] {
        assert_eq!(
            h.request(&format!("{item}/promote"), "", Some(json!({})), "")
                .await
                .0,
            status
        );
    }
    let list: Value = serde_json::from_str(&h.request(&path, "", None, "").await.2).unwrap();
    assert_eq!(list["paused"], true);
    assert_eq!(list["inputs"].as_array().unwrap().len(), 1);
    assert_eq!(list["inputs"][0]["text"], "edited");
    assert_eq!(list["inputs"][0]["mode"], "steer");
    assert_eq!(h.delete(&item).await.0, 200);
    assert_eq!(h.delete(&item).await.0, 409);
    assert_eq!(
        h.request(
            &format!("/api/sessions/{id}/steer"),
            "",
            Some(json!({"message":"legacy"})),
            ""
        )
        .await
        .0,
        200
    );
    assert_eq!(
        h.state.runtime.pending_inputs(&id).unwrap()[0].text,
        "legacy"
    );
    assert_eq!(
        h.request(&format!("{path}/clear"), "", Some(json!({})), "")
            .await
            .0,
        200
    );
    let mut next = body;
    next["client_message_id"] = json!("next");
    assert_eq!(h.request(&path, "", Some(next), "").await.0, 200);
    assert!(h.state.cancels.lock().unwrap().is_empty());
    assert_eq!(
        h.request(&format!("{path}/resume"), "", Some(json!({})), "")
            .await
            .0,
        200
    );
    wait_idle(&h, &id).await;
    assert_eq!(h.state.runtime.show_session(&id).unwrap().runs.len(), 1);
}

#[tokio::test]
async fn idle_input_run_defaults_to_auto_and_keeps_bypass_confirmation_gate() {
    let h = OAuthHarness::new(false).await;
    let id = session(&h);
    let options = session_runs::input_options(&h.state, &HttpHeaderMap::new(), &id, false);
    let (_, options) = options.unwrap();
    assert_eq!(
        options.permission_mode(),
        blora_runtime::PermissionMode::Auto
    );

    h.state
        .runtime
        .set_permission_mode(&id, blora_runtime::PermissionMode::Yolo, "test")
        .unwrap();
    assert!(session_runs::input_options(&h.state, &HttpHeaderMap::new(), &id, false).is_err());
    let (_, options) =
        session_runs::input_options(&h.state, &HttpHeaderMap::new(), &id, true).unwrap();
    assert_eq!(
        options.permission_mode(),
        blora_runtime::PermissionMode::Yolo
    );
}

#[tokio::test]
async fn ownership_attachments_and_admission_precede_enqueue() {
    let h = OAuthHarness::new(true).await;
    let id = session(&h);
    let second = session(&h);
    let (owner, token) = h.state.runtime.create_user("input-owner").unwrap();
    let (_, other) = h.state.runtime.create_user("input-other").unwrap();
    h.state.runtime.set_session_user(&id, &owner.id).unwrap();
    let path = format!("/api/sessions/{id}/inputs");
    let store = blora_exec::AttachmentStore::new(&h.state.workspace);
    let file = |id: &SessionId| {
        store
            .save_bytes(id.as_str(), "file", "text/plain", Some("a.txt"), b"abc")
            .unwrap()
    };
    let mut body = json!({"mode":"steer", "text":"read it", "client_message_id":"file", "attachments":[file(&second)]});
    assert_eq!(h.request(&path, "", None, "").await.0, 401);
    assert_eq!(h.request(&path, "", None, &other).await.0, 403);
    assert_eq!(
        h.request(&path, "", Some(body.clone()), &token).await.0,
        403
    );
    body["attachments"] = json!([file(&id)]);
    assert_eq!(
        h.request(&path, "", Some(body.clone()), &other).await.0,
        403
    );
    h.state
        .runtime
        .set_permission_mode(&id, PermissionMode::Yolo, "test")
        .unwrap();
    assert_eq!(
        h.request(&path, "", Some(body.clone()), &token).await.0,
        400
    );
    h.state
        .runtime
        .set_permission_mode(&id, PermissionMode::Ask, "test")
        .unwrap();
    h.state
        .stopping
        .store(true, std::sync::atomic::Ordering::SeqCst);
    assert_eq!(
        h.request(&path, "", Some(body.clone()), &token).await.0,
        409
    );
    h.state
        .stopping
        .store(false, std::sync::atomic::Ordering::SeqCst);
    assert!(h.state.runtime.pending_inputs(&id).unwrap().is_empty());
    h.state.runtime.update_input(&id, 0, "pause", None).unwrap();
    let (status, _, value) = h.request(&path, "", Some(body.clone()), &token).await;
    assert_eq!(status, 200, "{value}");
    assert_eq!(
        serde_json::from_str::<Value>(&value).unwrap()["attachments"],
        body["attachments"]
    );
    for suffix in ["clear", "resume", "1/promote"] {
        assert_eq!(
            h.request(&format!("{path}/{suffix}"), "", Some(json!({})), &other)
                .await
                .0,
            403
        );
    }
}

#[tokio::test]
async fn final_recheck_and_idle_submit_do_not_lose_or_duplicate_inputs() {
    let h = OAuthHarness::new(false).await;
    let id = session(&h);
    let path = format!("/api/sessions/{id}/inputs");
    let options = RunOptions::default();
    let (cancel, cleanup) = session_runs::reserve_active(&h.state, &id, Some("local"), &options)
        .unwrap_or_else(|e| panic!("{}", e.0));
    let body = json!({"mode":"follow_up", "text":"late", "client_message_id":"a"});
    assert_eq!(h.request(&path, "", Some(body.clone()), "").await.0, 200);
    assert_eq!(h.state.runtime.pending_inputs(&id).unwrap().len(), 1);
    let state = h.state.clone();
    let worker_id = id.clone();
    tokio::task::spawn_blocking(move || {
        crate::session_inputs::finish_worker(&state, &worker_id, &cancel, &options, cleanup, true)
    })
    .await
    .unwrap();
    wait_idle(&h, &id).await;
    let next = json!({"mode":"follow_up", "text":"idle", "client_message_id":"b"});
    let (first, retry) = tokio::join!(
        h.request(&path, "", Some(next.clone()), ""),
        h.request(&path, "", Some(next.clone()), "")
    );
    assert_eq!(first.0, 200, "{}", first.2);
    assert_eq!(retry.0, 200, "{}", retry.2);
    wait_idle(&h, &id).await;
    assert_eq!(h.state.runtime.show_session(&id).unwrap().runs.len(), 2);
}

#[tokio::test]
async fn active_run_rejects_foreign_or_cancelled_submissions_and_pauses_late_work() {
    let h = OAuthHarness::new(false).await;
    let id = session(&h);
    let path = format!("/api/sessions/{id}/inputs");
    let options = RunOptions::default();
    let body = json!({"mode":"follow_up", "text":"late", "client_message_id":"a"});
    let (_, foreign) = session_runs::reserve_active(&h.state, &id, Some("connector"), &options)
        .unwrap_or_else(|e| panic!("{}", e.0));
    assert_eq!(h.request(&path, "", Some(body.clone()), "").await.0, 403);
    drop(foreign);
    let (cancel, cleanup) = session_runs::reserve_active(&h.state, &id, Some("local"), &options)
        .unwrap_or_else(|e| panic!("{}", e.0));
    assert_eq!(h.request(&path, "", Some(body.clone()), "").await.0, 200);
    cancel.cancel();
    assert_eq!(h.request(&path, "", Some(body), "").await.0, 409);
    crate::session_inputs::finish_worker(&h.state, &id, &cancel, &options, cleanup, false);
    assert!(h.state.runtime.inbox_paused(&id).unwrap());
    assert_eq!(h.state.runtime.pending_inputs(&id).unwrap().len(), 1);
    assert!(h.state.cancels.lock().unwrap().is_empty());
    assert!(h.state.runtime.show_session(&id).unwrap().runs.is_empty());
}
