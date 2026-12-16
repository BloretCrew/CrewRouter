// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Session-authorized subagent control endpoints.

use super::*;

pub(super) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/sessions/{id}/agents", get(list_agents))
        .route("/api/sessions/{id}/agent-activity", get(agent_activity))
        .route("/api/agents/{id}/steer", post(steer_agent))
        .route(
            "/api/agents/{id}/messages",
            get(list_agent_messages).post(send_agent_message),
        )
        .route(
            "/api/agents/{id}/messages/{message_id}/read",
            post(mark_agent_message_read),
        )
        .route(
            "/api/agents/{id}/messages/{message_id}/respond",
            post(respond_to_agent_message),
        )
        .route("/api/teams/{id}/messages", post(broadcast_team_message))
        .route("/api/agents/{id}/cancel", post(cancel_agent))
        .route("/api/agents/{id}/resume", post(resume_agent))
        .route("/api/agents/{id}/follow-up", post(follow_up_agent))
}

#[derive(Deserialize)]
pub(super) struct AgentActivityQuery {
    #[serde(default)]
    after_session_id: Option<String>,
    #[serde(default)]
    after_sequence: u64,
    #[serde(default)]
    after_timestamp: Option<chrono::DateTime<chrono::Utc>>,
    #[serde(default = "default_activity_limit")]
    limit: usize,
}

fn default_activity_limit() -> usize {
    50
}

pub(super) async fn agent_activity(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
    Path(id): Path<String>,
    Query(query): Query<AgentActivityQuery>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let root = SessionId::parse(&id).map_err(ApiError::from)?;
    ensure_session(&state, &headers, &root)?;
    let mut parents = vec![root.clone()];
    let mut index = 0;
    while index < parents.len() && parents.len() < 256 {
        let parent = parents[index].clone();
        index += 1;
        for agent in state.runtime.list_subagents(&parent).map_err(agent_error)? {
            ensure_session(&state, &headers, &agent.child_session_id)?;
            if !parents.contains(&agent.child_session_id) {
                parents.push(agent.child_session_id);
            }
        }
    }
    let cursor_session = query
        .after_session_id
        .as_deref()
        .map(SessionId::parse)
        .transpose()
        .map_err(ApiError::from)?;
    let cursor_parts = [
        cursor_session.is_some(),
        query.after_sequence != 0,
        query.after_timestamp.is_some(),
    ];
    if cursor_parts.iter().any(|present| *present) && !cursor_parts.iter().all(|present| *present) {
        return Err(ApiError(
            "activity cursor requires session, sequence, and timestamp".to_owned(),
        ));
    }
    let (items, has_more) = state
        .runtime
        .agent_activity(
            &root,
            cursor_session.as_ref(),
            query.after_sequence,
            query.after_timestamp,
            query.limit,
        )
        .map_err(agent_error)?;
    let next = items.last().map(|item| {
        json!({
            "session_id": item.session_id, "sequence": item.sequence, "timestamp": item.timestamp,
        })
    });
    Ok(Json(json!({
        "session_id": root, "items": items.iter().map(|item| json!({
            "session_id": item.session_id, "sequence": item.sequence,
            "timestamp": item.timestamp, "type": item.event_type,
            "summary": item.summary, "actor": item.actor,
        })).collect::<Vec<_>>(),
        "next_after": next, "has_more": has_more,
    })))
}
use crate::run_controls::SteerBody;
use blora_runtime::RunOptions;
use blora_types::AgentId;

fn agent_error(error: blora_types::BloraError) -> ApiError {
    use blora_types::BloraError;
    match error {
        BloraError::AgentNotFound(_) | BloraError::SessionNotFound(_) => {
            ApiError::not_found(&error.to_string())
        }
        BloraError::IllegalTransition { .. } | BloraError::Policy(_) => {
            ApiError::conflict(error.to_string())
        }
        BloraError::AgentCapacity(message) => ApiError::too_many_requests(message),
        BloraError::Cancelled => ApiError::unavailable("subagent execution is shutting down"),
        BloraError::Storage(_) | BloraError::Event(_) => {
            ApiError::internal("subagent state could not be persisted or loaded")
        }
        _ => ApiError::from(error),
    }
}

#[cfg(test)]
mod tests {
    use super::agent_error;
    use crate::tests::{message_test_state, test_runtime};
    use axum::http::StatusCode;
    use axum::response::IntoResponse;
    use blora_runtime::RunOptions;
    use blora_types::BloraError;

    fn status(error: BloraError) -> StatusCode {
        agent_error(error).into_response().status()
    }

    #[test]
    fn resume_errors_map_to_actionable_http_statuses() {
        assert_eq!(
            status(BloraError::AgentNotFound("agent".to_owned())),
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            status(BloraError::IllegalTransition {
                from: "running".to_owned(),
                to: "resumed".to_owned(),
            }),
            StatusCode::CONFLICT
        );
        assert_eq!(
            status(BloraError::AgentCapacity("capacity exhausted".to_owned())),
            StatusCode::TOO_MANY_REQUESTS
        );
        assert_eq!(
            status(BloraError::Storage("write failed".to_owned())),
            StatusCode::INTERNAL_SERVER_ERROR
        );
    }

    #[tokio::test]
    async fn message_routes_enforce_session_access_and_preserve_idempotency() {
        use axum::{body::Body, http::Request};
        use tower::ServiceExt;

        let directory = tempfile::tempdir().unwrap();
        let store = blora_storage::SqliteStore::open_in_memory().unwrap();
        let runtime = std::sync::Arc::new(test_runtime(store));
        let workspace = directory.path().join("workspace");
        std::fs::create_dir_all(&workspace).unwrap();
        let make_session = || {
            runtime
                .create_session(blora_storage::CreateSession {
                    title: None,
                    workspace_path: workspace.to_string_lossy().into_owned(),
                    mode: blora_types::Mode::Code,
                    parent_session_id: None,
                })
                .unwrap()
        };
        let (owner, token) = runtime.create_user("message owner").unwrap();
        let (_reader, reader_token) = runtime.create_user("unrelated reader").unwrap();
        let parent = make_session();
        let other_parent = make_session();
        runtime.set_session_user(&parent, &owner.id).unwrap();
        runtime
            .set_session_user(
                &other_parent,
                &runtime.create_user("other user").unwrap().0.id,
            )
            .unwrap();
        runtime
            .spawn_subagent_background(
                &parent,
                "worker",
                "work until messaged",
                &RunOptions {
                    auto_approve: true,
                    ..RunOptions::default()
                },
            )
            .unwrap();
        let agent = runtime.list_subagents(&parent).unwrap().remove(0);
        let mut state = message_test_state(runtime.clone(), workspace);
        state.require_auth = true;
        runtime
            .set_session_user(&agent.child_session_id, &owner.id)
            .unwrap();
        let router = crate::app(state);
        let request = |sender: &blora_types::SessionId, key: &str| {
            Request::builder()
                .method("POST")
                .uri(format!("/api/agents/{}/messages", agent.id))
                .header("host", "127.0.0.1")
                .header("authorization", format!("Bearer {token}"))
                .header("content-type", "application/json")
                .body(Body::from(
                    serde_json::json!({
                        "sender_session_id": sender,
                        "message": "hello",
                        "message_id": key,
                        "delivery": "queue"
                    })
                    .to_string(),
                ))
                .unwrap()
        };
        let denied = router
            .clone()
            .oneshot(request(&other_parent, "unauthorized"))
            .await
            .unwrap();
        assert_eq!(denied.status(), axum::http::StatusCode::FORBIDDEN);
        let first = router
            .clone()
            .oneshot(request(&parent, "client-key"))
            .await
            .unwrap();
        assert_eq!(
            first.status(),
            axum::http::StatusCode::OK,
            "{}",
            String::from_utf8_lossy(
                &axum::body::to_bytes(first.into_body(), usize::MAX)
                    .await
                    .unwrap()
            )
        );
        let first: serde_json::Value = serde_json::from_slice(
            &axum::body::to_bytes(first.into_body(), usize::MAX)
                .await
                .unwrap(),
        )
        .unwrap();
        let retry = router
            .clone()
            .oneshot(request(&parent, "client-key"))
            .await
            .unwrap();
        assert_eq!(retry.status(), axum::http::StatusCode::OK);
        let retry: serde_json::Value = serde_json::from_slice(
            &axum::body::to_bytes(retry.into_body(), usize::MAX)
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(first["message"]["id"], retry["message"]["id"]);
        let queued_id = first["message"]["id"].as_i64().unwrap();
        runtime
            .record_agent_message_delivered(queued_id, &parent, &agent.id)
            .unwrap();
        let listed = router
            .clone()
            .oneshot(
                Request::builder()
                    .uri(format!(
                        "/api/agents/{}/messages?status=delivered&after=0&limit=10",
                        agent.id
                    ))
                    .header("host", "127.0.0.1")
                    .header("authorization", format!("Bearer {token}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(listed.status(), axum::http::StatusCode::OK);
        let listed: serde_json::Value = serde_json::from_slice(
            &axum::body::to_bytes(listed.into_body(), usize::MAX)
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(listed["messages"].as_array().unwrap().len(), 1);
        assert_eq!(listed["messages"][0]["id"], first["message"]["id"]);
        assert_eq!(listed["messages"][0]["status"], "delivered");
        assert_eq!(listed["has_more"], false);
        let message_id = first["message"]["id"].as_i64().unwrap();
        let read_response = router
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri(format!(
                        "/api/agents/{}/messages/{message_id}/read",
                        agent.id
                    ))
                    .header("host", "127.0.0.1")
                    .header("authorization", format!("Bearer {token}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(read_response.status(), axum::http::StatusCode::OK);
        let read_response: serde_json::Value = serde_json::from_slice(
            &axum::body::to_bytes(read_response.into_body(), usize::MAX)
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(read_response["read"], true);
        let read_retry = router
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri(format!(
                        "/api/agents/{}/messages/{message_id}/read",
                        agent.id
                    ))
                    .header("host", "127.0.0.1")
                    .header("authorization", format!("Bearer {token}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        let read_retry: serde_json::Value = serde_json::from_slice(
            &axum::body::to_bytes(read_retry.into_body(), usize::MAX)
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(read_retry["read"], false);
        let wrong_owner_child = router
            .clone()
            .oneshot(
                Request::builder()
                    .method("GET")
                    .uri(format!(
                        "/api/agents/{}/messages?after=0&limit=10",
                        agent.id
                    ))
                    .header("host", "127.0.0.1")
                    .header("authorization", format!("Bearer {reader_token}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(
            wrong_owner_child.status(),
            axum::http::StatusCode::FORBIDDEN
        );
        let outsider_send = router
            .clone()
            .oneshot({
                let mut request = request(&parent, "outsider-send");
                *request.headers_mut().get_mut("authorization").unwrap() =
                    format!("Bearer {reader_token}").parse().unwrap();
                request
            })
            .await
            .unwrap();
        assert_eq!(outsider_send.status(), axum::http::StatusCode::FORBIDDEN);
        let unrelated = router
            .clone()
            .oneshot(
                Request::builder()
                    .method("GET")
                    .uri(format!(
                        "/api/agents/{}/messages?after=0&limit=10",
                        agent.id
                    ))
                    .header("host", "127.0.0.1")
                    .header("authorization", format!("Bearer {reader_token}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(unrelated.status(), axum::http::StatusCode::FORBIDDEN);
        let all_messages = router
            .oneshot(
                Request::builder()
                    .uri(format!(
                        "/api/agents/{}/messages?after=0&limit=10",
                        agent.id
                    ))
                    .header("host", "127.0.0.1")
                    .header("authorization", format!("Bearer {token}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        let all_messages: serde_json::Value = serde_json::from_slice(
            &axum::body::to_bytes(all_messages.into_body(), usize::MAX)
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(all_messages["messages"].as_array().unwrap().len(), 1);
        assert_eq!(all_messages["messages"][0]["id"], first["message"]["id"]);
    }

    #[tokio::test]
    async fn agent_activity_rejects_a_different_session_owner() {
        use axum::{body::Body, http::Request};
        use tower::ServiceExt;

        let directory = tempfile::tempdir().unwrap();
        let runtime = std::sync::Arc::new(test_runtime(
            blora_storage::SqliteStore::open_in_memory().unwrap(),
        ));
        let session = runtime
            .create_session(blora_storage::CreateSession {
                title: None,
                workspace_path: directory.path().to_string_lossy().into_owned(),
                mode: blora_types::Mode::Code,
                parent_session_id: None,
            })
            .unwrap();
        let (owner, _) = runtime.create_user("activity owner").unwrap();
        let (_, outsider_token) = runtime.create_user("activity outsider").unwrap();
        runtime.set_session_user(&session, &owner.id).unwrap();
        let mut state = message_test_state(runtime, directory.path().to_path_buf());
        state.require_auth = true;
        let response = crate::app(state)
            .oneshot(
                Request::builder()
                    .uri(format!("/api/sessions/{session}/agent-activity"))
                    .header("host", "127.0.0.1")
                    .header("authorization", format!("Bearer {outsider_token}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
    }

    #[tokio::test]
    async fn metrics_require_an_owned_session_and_return_only_aggregates() {
        use axum::{body::Body, http::Request};
        use tower::ServiceExt;

        let directory = tempfile::tempdir().unwrap();
        let runtime = std::sync::Arc::new(test_runtime(
            blora_storage::SqliteStore::open_in_memory().unwrap(),
        ));
        let session = runtime
            .create_session(blora_storage::CreateSession {
                title: None,
                workspace_path: directory.path().to_string_lossy().into_owned(),
                mode: blora_types::Mode::Code,
                parent_session_id: None,
            })
            .unwrap();
        let (owner, owner_token) = runtime.create_user("metrics owner").unwrap();
        let (_, outsider_token) = runtime.create_user("metrics outsider").unwrap();
        runtime.set_session_user(&session, &owner.id).unwrap();
        let mut state = message_test_state(runtime, directory.path().to_path_buf());
        state.require_auth = true;
        let router = crate::app(state);
        let request = |token: &str| {
            Request::builder()
                .uri(format!("/api/mcp/metrics?session={session}"))
                .header("host", "127.0.0.1")
                .header("authorization", format!("Bearer {token}"))
                .body(Body::empty())
                .unwrap()
        };
        let denied = router
            .clone()
            .oneshot(request(&outsider_token))
            .await
            .unwrap();
        assert_eq!(denied.status(), StatusCode::FORBIDDEN);
        let allowed = router.clone().oneshot(request(&owner_token)).await.unwrap();
        if allowed.status() != StatusCode::OK {
            let status = allowed.status();
            let body = String::from_utf8_lossy(
                &axum::body::to_bytes(allowed.into_body(), usize::MAX)
                    .await
                    .unwrap(),
            )
            .into_owned();
            panic!("metrics request returned {status}: {body}");
        }
        let allowed = router.oneshot(request(&owner_token)).await.unwrap();
        let body: serde_json::Value = serde_json::from_slice(
            &axum::body::to_bytes(allowed.into_body(), usize::MAX)
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(body["mcp"]["calls"], 0);
        assert_eq!(body["mcp"]["sse_session_expirations"], 0);
        assert_eq!(body["mcp"]["sse_transport_failures"], 0);
        assert_eq!(body["agent_messages"]["queued"], 0);
        assert_eq!(body["agent_messages"]["delivery_retries"], 0);
        assert_eq!(body["agent_runs"]["duration_samples"], 0);
        assert!(body["agent_messages"].get("text").is_none());
    }

    #[tokio::test]
    async fn agent_activity_cursor_paginates_canonical_events() {
        use axum::{body::Body, http::Request};
        use blora_events::{KnownPayload, SubagentSpawned};
        use tower::ServiceExt;

        let directory = tempfile::tempdir().unwrap();
        let runtime = std::sync::Arc::new(test_runtime(
            blora_storage::SqliteStore::open_in_memory().unwrap(),
        ));
        let session = runtime
            .create_session(blora_storage::CreateSession {
                title: None,
                workspace_path: directory.path().to_string_lossy().into_owned(),
                mode: blora_types::Mode::Code,
                parent_session_id: None,
            })
            .unwrap();
        let (owner, token) = runtime.create_user("activity pager").unwrap();
        runtime.set_session_user(&session, &owner.id).unwrap();
        for role in ["worker", "reviewer"] {
            runtime
                .append_event(
                    &session,
                    None,
                    KnownPayload::SubagentSpawned(SubagentSpawned {
                        agent_id: blora_types::AgentId::generate(),
                        role: role.into(),
                        child_session_id: None,
                        prompt: None,
                        depth: 1,
                    }),
                )
                .unwrap();
        }
        let mut state = message_test_state(runtime, directory.path().to_path_buf());
        state.require_auth = true;
        let router = crate::app(state);
        let first = router
            .clone()
            .oneshot(
                Request::builder()
                    .uri(format!("/api/sessions/{session}/agent-activity?limit=1"))
                    .header("host", "127.0.0.1")
                    .header("authorization", format!("Bearer {token}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(first.status(), StatusCode::OK);
        let first: serde_json::Value = serde_json::from_slice(
            &axum::body::to_bytes(first.into_body(), usize::MAX)
                .await
                .unwrap(),
        )
        .unwrap();
        assert!(first["has_more"].as_bool().unwrap());
        let cursor = &first["next_after"];
        let uri = format!(
            "/api/sessions/{session}/agent-activity?limit=1&after_session_id={}&after_sequence={}&after_timestamp={}",
            cursor["session_id"].as_str().unwrap(),
            cursor["sequence"].as_u64().unwrap(),
            cursor["timestamp"]
                .as_str()
                .unwrap()
                .replace(':', "%3A")
                .replace('+', "%2B"),
        );
        let second = router
            .oneshot(
                Request::builder()
                    .uri(uri)
                    .header("host", "127.0.0.1")
                    .header("authorization", format!("Bearer {token}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(second.status(), StatusCode::OK);
        let second: serde_json::Value = serde_json::from_slice(
            &axum::body::to_bytes(second.into_body(), usize::MAX)
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(
            second["items"][0]["sequence"].as_u64().unwrap(),
            cursor["sequence"].as_u64().unwrap() + 1
        );
        assert!(!second["has_more"].as_bool().unwrap());
    }

    #[tokio::test]
    async fn follow_up_route_reuses_terminal_agent_session_and_checks_owner() {
        use axum::{body::Body, http::Request};
        use tower::ServiceExt;

        let directory = tempfile::tempdir().unwrap();
        let store = blora_storage::SqliteStore::open_in_memory().unwrap();
        let mut config = blora_runtime::RuntimeConfig::legacy();
        let provider = std::sync::Arc::new(blora_model_test::ScriptedProvider::new());
        provider.push(blora_model::Completion {
            text: "initial complete".to_owned(),
            ..blora_model::Completion::default()
        });
        provider.push(blora_model::Completion {
            text: "follow-up complete".to_owned(),
            ..blora_model::Completion::default()
        });
        config.provider = blora_runtime::ProviderSource::Explicit(provider);
        let runtime = std::sync::Arc::new(blora_runtime::Runtime::with_config(store, config));
        let workspace = directory.path().join("workspace");
        std::fs::create_dir_all(&workspace).unwrap();
        let parent = runtime
            .create_session(blora_storage::CreateSession {
                title: None,
                workspace_path: workspace.to_string_lossy().into_owned(),
                mode: blora_types::Mode::Code,
                parent_session_id: None,
            })
            .unwrap();
        let (owner, token) = runtime.create_user("follow-up owner").unwrap();
        let (_outsider, outsider_token) = runtime.create_user("follow-up outsider").unwrap();
        runtime.set_session_user(&parent, &owner.id).unwrap();
        runtime
            .spawn_subagent(
                &parent,
                "worker",
                "initial task",
                &RunOptions::default(),
                &blora_types::CancelToken::new(),
            )
            .unwrap();
        let agent = runtime.list_subagents(&parent).unwrap().remove(0);
        assert_eq!(agent.status, "completed");
        let mut state = message_test_state(runtime.clone(), workspace);
        state.require_auth = true;
        let router = crate::app(state);
        let request = |authorization: String| {
            Request::builder()
                .method("POST")
                .uri(format!("/api/agents/{}/follow-up", agent.id))
                .header("host", "127.0.0.1")
                .header("authorization", authorization)
                .header("content-type", "application/json")
                .body(Body::from(
                    serde_json::json!({"prompt": "continue work", "request_key": "follow-up-request-1"}).to_string(),
                ))
                .unwrap()
        };
        let denied = router
            .clone()
            .oneshot(request("Bearer outsider".to_owned()))
            .await
            .unwrap();
        assert_eq!(denied.status(), axum::http::StatusCode::UNAUTHORIZED);
        let forbidden = router
            .clone()
            .oneshot(request(format!("Bearer {outsider_token}")))
            .await
            .unwrap();
        assert_eq!(forbidden.status(), axum::http::StatusCode::FORBIDDEN);
        let response = router
            .clone()
            .oneshot(request(format!("Bearer {token}")))
            .await
            .unwrap();
        assert_eq!(response.status(), axum::http::StatusCode::OK);
        let response: serde_json::Value = serde_json::from_slice(
            &axum::body::to_bytes(response.into_body(), usize::MAX)
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(response["follow_up"], true);
        assert!(matches!(
            response["task_status"].as_str(),
            Some("running" | "completed")
        ));
        let task_id = response["task_id"].as_str().unwrap().to_owned();
        let run_id = response["run_id"].as_str().unwrap();
        blora_types::RunId::parse(run_id).unwrap();
        let repeated = router
            .clone()
            .oneshot(request(format!("Bearer {token}")))
            .await
            .unwrap();
        assert_eq!(repeated.status(), axum::http::StatusCode::OK);
        let repeated: serde_json::Value = serde_json::from_slice(
            &axum::body::to_bytes(repeated.into_body(), usize::MAX)
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(repeated["task_id"], task_id);
        assert_eq!(repeated["run_id"], run_id);
        assert!(matches!(
            repeated["task_status"].as_str(),
            Some("running" | "completed")
        ));
        let conflicting = router
            .clone()
            .oneshot({
                let mut req = request(format!("Bearer {token}"));
                *req.body_mut() = Body::from(serde_json::json!({"prompt": "different prompt", "request_key": "follow-up-request-1"}).to_string());
                req
            })
            .await
            .unwrap();
        assert_eq!(conflicting.status(), axum::http::StatusCode::CONFLICT);
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        while runtime.get_subagent(&agent.id).unwrap().status == "running"
            && std::time::Instant::now() < deadline
        {
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        let updated = runtime.get_subagent(&agent.id).unwrap();
        assert_eq!(updated.status, "completed");
        let durable_task = runtime
            .get_follow_up_task(&parent, "follow-up-request-1")
            .unwrap()
            .unwrap();
        assert_eq!(durable_task.id.as_str(), task_id);
        assert_eq!(durable_task.run_id.as_str(), run_id);
        assert_eq!(durable_task.status, "completed");
        assert_eq!(updated.child_session_id, agent.child_session_id);
        let child = runtime.show_session(&agent.child_session_id).unwrap();
        assert_eq!(child.runs.last().unwrap().id.as_str(), run_id);
        assert!(runtime.events(&parent).unwrap().iter().any(|event| {
            event.event_type == "subagent.resumed" && event.payload["child_run_id"] == run_id
        }));
    }

    #[tokio::test]
    async fn correlated_response_route_is_idempotent_and_returns_failure_reason() {
        use axum::{body::Body, http::Request};
        use tower::ServiceExt;

        let directory = tempfile::tempdir().unwrap();
        let store = std::sync::Arc::new(blora_storage::SqliteStore::open_in_memory().unwrap());
        let runtime_store: std::sync::Arc<dyn blora_storage::RuntimeStore> = store.clone();
        let runtime = std::sync::Arc::new(blora_runtime::Runtime::from_store(
            runtime_store,
            blora_runtime::RuntimeConfig::legacy(),
        ));
        let workspace = directory.path().join("workspace");
        std::fs::create_dir_all(&workspace).unwrap();
        let workspace_path = workspace.to_string_lossy().into_owned();
        let parent = runtime
            .create_session(blora_storage::CreateSession {
                title: None,
                workspace_path: workspace_path.clone(),
                mode: blora_types::Mode::Code,
                parent_session_id: None,
            })
            .unwrap();
        let child = runtime
            .create_session(blora_storage::CreateSession {
                title: None,
                workspace_path: workspace_path.clone(),
                mode: blora_types::Mode::Code,
                parent_session_id: Some(parent.clone()),
            })
            .unwrap();
        let sender_session = runtime
            .create_session(blora_storage::CreateSession {
                title: None,
                workspace_path: workspace_path.clone(),
                mode: blora_types::Mode::Code,
                parent_session_id: Some(parent.clone()),
            })
            .unwrap();
        let agent_id = blora_types::AgentId::generate();
        let sender_agent_id = blora_types::AgentId::generate();
        let now = chrono::Utc::now();
        store
            .insert_agent(&blora_storage::AgentRecord {
                id: agent_id.clone(),
                parent_session_id: parent.clone(),
                child_session_id: child.clone(),
                role: "worker".to_owned(),
                depth: 1,
                status: "running".to_owned(),
                budget_turns: 1,
                workspace_read_only: true,
                summary: None,
                summary_delivered: false,
                owner_pid: Some(std::process::id()),
                cancel_requested: false,
                created_at: now,
                updated_at: now,
            })
            .unwrap();
        store
            .insert_agent(&blora_storage::AgentRecord {
                id: sender_agent_id.clone(),
                parent_session_id: parent.clone(),
                child_session_id: sender_session.clone(),
                role: "worker".to_owned(),
                depth: 1,
                status: "running".to_owned(),
                budget_turns: 1,
                workspace_read_only: false,
                summary: None,
                summary_delivered: false,
                owner_pid: Some(std::process::id()),
                cancel_requested: false,
                created_at: now,
                updated_at: now,
            })
            .unwrap();
        let team_id = blora_types::TeamId::generate();
        store
            .insert_team(&blora_storage::TeamRecord {
                owner_session_id: Some(parent.clone()),
                id: team_id.clone(),
                workspace_path: workspace_path.clone(),
                name: "response test team".to_owned(),
                description: None,
                created_at: now,
                updated_at: now,
            })
            .unwrap();
        for agent in [&agent_id, &sender_agent_id] {
            let task_id = blora_types::TeamTaskId::generate();
            store
                .insert_team_task(&blora_storage::TeamTaskRecord {
                    dispatch_agent_id: None,
                    attempt: 0,
                    max_attempts: 3,
                    id: task_id.clone(),
                    team_id: team_id.clone(),
                    column_id: None,
                    title: "response test dispatch".to_owned(),
                    description: None,
                    status: "in_progress".to_owned(),
                    priority: 0,
                    assignee_agent_id: None,
                    depends_on_json: None,
                    blocked_reason: None,
                    review_state: None,
                    heartbeat_at: None,
                    created_at: now,
                    updated_at: now,
                    completed_at: None,
                })
                .unwrap();
            store.record_team_task_dispatch(&task_id, agent).unwrap();
        }
        let (owner, token) = runtime.create_user("response owner").unwrap();
        runtime.set_session_user(&parent, &owner.id).unwrap();
        runtime
            .set_session_user(&sender_session, &owner.id)
            .unwrap();
        runtime.set_session_user(&child, &owner.id).unwrap();
        let request_item = runtime
            .send_structured_agent_message(
                &sender_session,
                &agent_id,
                "request-key",
                "task",
                Some("corr-response-1"),
                "complete this task",
                "queue",
                &RunOptions::default(),
                &blora_types::CancelToken::new(),
            )
            .unwrap();
        runtime
            .record_agent_message_delivered(request_item.id, &sender_session, &agent_id)
            .unwrap();
        let mut state = message_test_state(runtime.clone(), workspace);
        state.require_auth = true;
        let router = crate::app(state);
        let response_request =
            |message_id: i64, key: &str, message: Option<&str>, reason: Option<&str>| {
                Request::builder()
                    .method("POST")
                    .uri(format!(
                        "/api/agents/{agent_id}/messages/{}/respond",
                        message_id
                    ))
                    .header("host", "127.0.0.1")
                    .header("authorization", format!("Bearer {token}"))
                    .header("content-type", "application/json")
                    .body(Body::from(
                        serde_json::json!({
                            "response_key": key,
                            "message": message,
                            "reason": reason
                        })
                        .to_string(),
                    ))
                    .unwrap()
            };
        let first = router
            .clone()
            .oneshot(response_request(
                request_item.id,
                "response-key",
                Some("completed"),
                None,
            ))
            .await
            .unwrap();
        if first.status() != axum::http::StatusCode::OK {
            let status = first.status();
            let body = axum::body::to_bytes(first.into_body(), usize::MAX)
                .await
                .unwrap();
            panic!(
                "response route failed with {status}: {}",
                String::from_utf8_lossy(&body)
            );
        }
        let replay = router
            .clone()
            .oneshot(response_request(
                request_item.id,
                "response-key",
                Some("completed"),
                None,
            ))
            .await
            .unwrap();
        assert_eq!(replay.status(), axum::http::StatusCode::OK);
        let request_after_response = runtime.get_agent_message(request_item.id).unwrap().unwrap();
        assert_eq!(request_after_response.status, "responded");
        let failed_request = runtime
            .send_structured_agent_message(
                &sender_session,
                &agent_id,
                "request-key-failure",
                "approval_request",
                Some("corr-response-failure"),
                "approve deployment",
                "queue",
                &RunOptions::default(),
                &blora_types::CancelToken::new(),
            )
            .unwrap();
        runtime
            .record_agent_message_delivered(failed_request.id, &sender_session, &agent_id)
            .unwrap();
        let failed = router
            .clone()
            .oneshot(response_request(
                failed_request.id,
                "failure-key",
                None,
                Some("approval denied"),
            ))
            .await
            .unwrap();
        assert_eq!(failed.status(), axum::http::StatusCode::OK);
        let failed_after_response = runtime
            .get_agent_message(failed_request.id)
            .unwrap()
            .unwrap();
        assert_eq!(failed_after_response.status, "failed");
        assert_eq!(
            failed_after_response.rejection_reason.as_deref(),
            Some("approval denied")
        );

        let reverse_request = router
            .clone()
            .oneshot({
                let target_session = child.to_string();
                Request::builder()
                    .method("POST")
                    .uri(format!("/api/agents/{sender_agent_id}/messages"))
                    .header("host", "127.0.0.1")
                    .header("authorization", format!("Bearer {token}"))
                    .header("content-type", "application/json")
                    .body(Body::from(
                        serde_json::json!({
                            "sender_session_id": target_session,
                            "message": "result ready",
                            "message_id": "reverse-request-key",
                            "kind": "task_result",
                            "correlation_id": "corr-reverse-1",
                            "delivery": "queue"
                        })
                        .to_string(),
                    ))
                    .unwrap()
            })
            .await
            .unwrap();
        assert_eq!(reverse_request.status(), axum::http::StatusCode::OK);
        let reverse_body: serde_json::Value = serde_json::from_slice(
            &axum::body::to_bytes(reverse_request.into_body(), usize::MAX)
                .await
                .unwrap(),
        )
        .unwrap();
        let reverse_message_id = reverse_body["message"]["id"].as_i64().unwrap();
        assert_eq!(
            runtime
                .get_agent_message(reverse_message_id)
                .unwrap()
                .unwrap()
                .target_agent_id
                .as_ref(),
            Some(&sender_agent_id)
        );
        assert_eq!(reverse_body["message"]["status"], "pending");
        assert_eq!(reverse_body["message"]["correlation_id"], "corr-reverse-1");
        runtime
            .record_agent_message_delivered(reverse_message_id, &sender_session, &sender_agent_id)
            .unwrap();
        let reverse_message = runtime
            .get_agent_message(reverse_message_id)
            .unwrap()
            .unwrap();
        assert_eq!(reverse_message.status, "delivered");
        assert_eq!(reverse_message.message_kind.as_deref(), Some("task_result"));
        assert_eq!(
            reverse_message.correlation_id.as_deref(),
            Some("corr-reverse-1")
        );
    }

    #[tokio::test]
    async fn team_broadcast_only_targets_active_roster_and_returns_each_outcome() {
        use axum::{body::Body, http::Request};
        use tower::ServiceExt;

        let directory = tempfile::tempdir().unwrap();
        let setup_store =
            std::sync::Arc::new(blora_storage::SqliteStore::open_in_memory().unwrap());
        let runtime = std::sync::Arc::new(blora_runtime::Runtime::from_store(
            setup_store.clone(),
            blora_runtime::RuntimeConfig::legacy(),
        ));
        let workspace = directory.path().join("workspace");
        std::fs::create_dir_all(&workspace).unwrap();
        let workspace_path = workspace.to_string_lossy().into_owned();
        let parent = runtime
            .create_session(blora_storage::CreateSession {
                title: None,
                workspace_path: workspace_path.clone(),
                mode: blora_types::Mode::Code,
                parent_session_id: None,
            })
            .unwrap();
        let (owner, token) = runtime.create_user("team owner").unwrap();
        runtime.set_session_user(&parent, &owner.id).unwrap();
        let options = RunOptions {
            auto_approve: true,
            ..RunOptions::default()
        };
        runtime
            .spawn_subagent_background(&parent, "worker", "stay available", &options)
            .unwrap();
        let mut agents = runtime.list_subagents(&parent).unwrap();
        assert_eq!(agents.len(), 1);
        let now = chrono::Utc::now();
        let team_id = blora_types::TeamId::generate();
        setup_store
            .insert_team(&blora_storage::TeamRecord {
                owner_session_id: None,
                id: team_id.clone(),
                workspace_path: workspace_path.clone(),
                name: "Active workers".to_owned(),
                description: None,
                created_at: now,
                updated_at: now,
            })
            .unwrap();
        let second_child = runtime
            .create_session(blora_storage::CreateSession {
                title: None,
                workspace_path: workspace_path.clone(),
                mode: blora_types::Mode::Code,
                parent_session_id: Some(parent.clone()),
            })
            .unwrap();
        let second_agent = blora_storage::AgentRecord {
            id: blora_types::AgentId::generate(),
            parent_session_id: parent.clone(),
            child_session_id: second_child,
            role: "worker".to_owned(),
            depth: 1,
            status: "running".to_owned(),
            budget_turns: 1,
            workspace_read_only: true,
            summary: None,
            summary_delivered: false,
            owner_pid: Some(std::process::id()),
            cancel_requested: false,
            created_at: now,
            updated_at: now,
        };
        setup_store.insert_agent(&second_agent).unwrap();
        runtime
            .set_session_user(&second_agent.child_session_id, &owner.id)
            .unwrap();
        agents.push(second_agent);
        let task_ids = agents
            .iter()
            .map(|agent| {
                let task_id = blora_types::TeamTaskId::generate();
                setup_store
                    .insert_team_task(&blora_storage::TeamTaskRecord {
                        attempt: 0,
                        max_attempts: 3,
                        id: task_id.clone(),
                        team_id: team_id.clone(),
                        column_id: None,
                        title: "Keep workers active".to_owned(),
                        description: None,
                        status: "ready".to_owned(),
                        priority: 1,
                        assignee_agent_id: None,
                        depends_on_json: None,
                        blocked_reason: None,
                        review_state: None,
                        heartbeat_at: None,
                        created_at: now,
                        updated_at: now,
                        completed_at: None,
                        dispatch_agent_id: None,
                    })
                    .unwrap();
                assert!(setup_store.claim_team_task(&task_id, None, None).unwrap());
                setup_store
                    .record_team_task_dispatch(&task_id, &agent.id)
                    .unwrap();
                task_id
            })
            .collect::<Vec<_>>();
        assert_eq!(
            setup_store.team_agent_ids(&workspace_path).unwrap().len(),
            2
        );

        let mut state = message_test_state(runtime.clone(), workspace);
        state.require_auth = true;
        let router = crate::app(state);
        let response = router
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri(format!("/api/teams/{team_id}/messages"))
                    .header("host", "127.0.0.1")
                    .header("authorization", format!("Bearer {token}"))
                    .header("content-type", "application/json")
                    .body(Body::from(
                        serde_json::json!({
                            "sender_session_id": parent,
                            "message": "team update",
                            "message_id": "broadcast-1",
                            "kind": "status",
                            "correlation_id": "release-42"
                        })
                        .to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), axum::http::StatusCode::OK);
        let response: serde_json::Value = serde_json::from_slice(
            &axum::body::to_bytes(response.into_body(), usize::MAX)
                .await
                .unwrap(),
        )
        .unwrap();
        let recipients = response["recipients"].as_array().unwrap();
        assert_eq!(recipients.len(), 2);
        for (recipient, agent) in recipients.iter().zip(&agents) {
            assert_eq!(recipient["agent_id"], agent.id.to_string());
            let messages = runtime.agent_messages(&agent.id, None, 0, 10).unwrap();
            if recipient["accepted"] == true {
                assert_eq!(messages.len(), 1, "{recipient}");
                assert_eq!(messages[0].text, "team update");
                assert_eq!(
                    messages[0].client_message_id,
                    format!("agent-message:{parent}:broadcast-1:{}", agent.id)
                );
            } else {
                assert!(recipient["error"].is_string(), "{recipient}");
                assert!(messages.is_empty(), "{recipient}");
            }
        }
        for task_id in &task_ids {
            setup_store
                .set_team_task_status(task_id, "done", None, None, None, None)
                .unwrap();
        }
        for agent in &agents {
            assert_eq!(
                runtime
                    .agent_messages_for_session(&agent.id, &parent, None, 0, 10)
                    .unwrap()
                    .len(),
                1,
                "parent-child relationship remains independently authorized"
            );
        }
        let revoked = router
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri(format!("/api/teams/{team_id}/messages"))
                    .header("host", "127.0.0.1")
                    .header("authorization", format!("Bearer {token}"))
                    .header("content-type", "application/json")
                    .body(Body::from(
                        serde_json::json!({
                            "sender_session_id": parent, "message": "must not arrive",
                            "message_id": "broadcast-after-revocation", "kind": "status"
                        })
                        .to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(revoked.status(), axum::http::StatusCode::OK);
        let revoked: serde_json::Value = serde_json::from_slice(
            &axum::body::to_bytes(revoked.into_body(), usize::MAX)
                .await
                .unwrap(),
        )
        .unwrap();
        assert!(revoked["recipients"].as_array().unwrap().is_empty());
    }
}

#[derive(Deserialize, Default)]
pub(super) struct AgentListQuery {
    status: Option<String>,
    #[serde(default)]
    include_descendants: bool,
}

#[derive(Serialize)]
pub(super) struct AgentJson {
    agent_id: String,
    parent_session_id: String,
    child_session_id: String,
    workspace_path: String,
    role: String,
    status: String,
    summary: Option<String>,
    depth: u32,
    duration_ms: u64,
    input_tokens: u64,
    output_tokens: u64,
    tokens: u64,
    turns: u32,
    progress: Option<String>,
    cancel_requested: bool,
    owner_online: bool,
    team_dispatches: Vec<AgentTeamDispatchJson>,
    available_operations: Vec<String>,
}

#[derive(Serialize)]
struct AgentTeamDispatchJson {
    team_id: String,
    task_id: String,
    status: String,
    attempt: u32,
    max_attempts: u32,
}

pub(super) async fn list_agents(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
    Path(id): Path<String>,
    Query(query): Query<AgentListQuery>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let session_id = SessionId::parse(&id).map_err(ApiError::from)?;
    ensure_session(&state, &headers, &session_id)?;
    let status = query.status.as_deref();
    if status.is_some_and(|status| {
        !matches!(
            status,
            "queued" | "running" | "completed" | "failed" | "cancelled" | "interrupted"
        )
    }) {
        return Err(ApiError("unsupported agent status filter".to_owned()));
    }
    let agents = state
        .runtime
        .list_subagent_details(&session_id, status, query.include_descendants)
        .map_err(agent_error)?
        .into_iter()
        .map(|agent| AgentJson {
            agent_id: agent.agent_id.to_string(),
            parent_session_id: agent.parent_session_id.to_string(),
            child_session_id: agent.child_session_id.to_string(),
            workspace_path: agent.workspace_path,
            role: agent.role,
            status: agent.status,
            summary: agent.summary,
            depth: agent.depth,
            duration_ms: agent.duration_ms,
            input_tokens: agent.input_tokens,
            output_tokens: agent.output_tokens,
            tokens: agent.input_tokens.saturating_add(agent.output_tokens),
            turns: agent.turns,
            progress: agent.progress,
            cancel_requested: agent.cancel_requested,
            owner_online: agent.owner_online,
            team_dispatches: agent
                .team_dispatches
                .into_iter()
                .map(|dispatch| AgentTeamDispatchJson {
                    team_id: dispatch.team_id.to_string(),
                    task_id: dispatch.task_id.to_string(),
                    status: dispatch.status,
                    attempt: dispatch.attempt,
                    max_attempts: dispatch.max_attempts,
                })
                .collect(),
            available_operations: agent.available_operations,
        })
        .collect::<Vec<_>>();
    Ok(Json(json!({
        "session_id": session_id,
        "include_descendants": query.include_descendants,
        "status": status,
        "agents": agents,
    })))
}

#[derive(Deserialize)]
pub(super) struct ResumeAgentBody {
    prompt: String,
    #[serde(default)]
    request_key: Option<String>,
    #[serde(default)]
    auto_approve: bool,
    #[serde(default)]
    confirmed: bool,
    #[serde(default)]
    provider: Option<String>,
    #[serde(default)]
    model: Option<String>,
}

fn ensure_agent(
    state: &AppState,
    headers: &HttpHeaderMap,
    agent_id: &AgentId,
) -> Result<blora_storage::AgentRecord, ApiError> {
    let agent = state.runtime.get_subagent(agent_id).map_err(agent_error)?;
    ensure_session(state, headers, &agent.parent_session_id)?;
    Ok(agent)
}

pub(super) async fn resume_agent(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
    Path(id): Path<String>,
    Json(body): Json<ResumeAgentBody>,
) -> Result<Json<serde_json::Value>, ApiError> {
    resume_agent_with_kind(state, headers, id, body, false).await
}

pub(super) async fn follow_up_agent(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
    Path(id): Path<String>,
    Json(body): Json<ResumeAgentBody>,
) -> Result<Json<serde_json::Value>, ApiError> {
    resume_agent_with_kind(state, headers, id, body, true).await
}

async fn resume_agent_with_kind(
    state: AppState,
    headers: HttpHeaderMap,
    id: String,
    body: ResumeAgentBody,
    follow_up: bool,
) -> Result<Json<serde_json::Value>, ApiError> {
    let agent_id = AgentId::parse(&id).map_err(ApiError::from)?;
    ensure_agent(&state, &headers, &agent_id)?;
    if body.auto_approve && !body.confirmed {
        return Err(ApiError(
            "confirmed: true is required for bypassPermissions".to_owned(),
        ));
    }
    let options = RunOptions {
        auto_approve: body.auto_approve,
        interactive: !body.auto_approve,
        provider: body.provider.unwrap_or_default(),
        model: body.model.unwrap_or_default(),
        ..RunOptions::default()
    };
    let _admission = state
        .run_admission
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    if state.stopping.load(std::sync::atomic::Ordering::SeqCst) {
        return Err(ApiError::unavailable("daemon is stopping"));
    }
    let (result, follow_up_status) = if follow_up {
        let request_key = body
            .request_key
            .unwrap_or_else(|| blora_types::TaskId::generate().to_string());
        let result = state
            .runtime
            .follow_up_subagent_with_task(&agent_id, &body.prompt, &request_key, &options)
            .map(|(task_id, run_id)| (Some(task_id), run_id));
        let status = if result.is_ok() {
            let owner_session = state
                .runtime
                .get_subagent(&agent_id)
                .map_err(agent_error)?
                .parent_session_id;
            state
                .runtime
                .get_follow_up_task(&owner_session, &request_key)
                .map_err(agent_error)?
                .map(|task| task.status)
        } else {
            None
        };
        (result, status)
    } else {
        (
            state
                .runtime
                .resume_subagent_with_run(&agent_id, &body.prompt, &options)
                .map(|run_id| (None, run_id)),
            None,
        )
    };
    let result = result.map_err(agent_error)?;
    let (task_id, run_id) = result;
    let mut response = serde_json::json!({
        "agent_id": agent_id,
        "resumed": true,
        "follow_up": follow_up,
        "task_id": task_id,
        "run_id": run_id
    });
    if let Some(status) = follow_up_status {
        response["task_status"] = serde_json::Value::String(status);
    }
    Ok(Json(response))
}

pub(super) async fn steer_agent(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
    Path(id): Path<String>,
    Json(body): Json<SteerBody>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let agent_id = AgentId::parse(&id).map_err(ApiError::from)?;
    ensure_agent(&state, &headers, &agent_id)?;
    let message_id = state
        .runtime
        .queue_subagent_steer(&agent_id, &body.message)
        .map_err(agent_error)?
        .ok_or_else(|| ApiError::conflict("subagent is not accepting messages"))?;
    Ok(Json(
        json!({"queued": true, "agent_id": id, "message_id": message_id.to_string()}),
    ))
}

#[derive(Deserialize)]
pub(super) struct AgentMessagesQuery {
    status: Option<String>,
    #[serde(default)]
    after: i64,
    #[serde(default = "default_message_limit")]
    limit: usize,
}

fn default_message_limit() -> usize {
    50
}

#[derive(Deserialize)]
pub(super) struct SendAgentMessageBody {
    sender_session_id: Option<String>,
    message: String,
    message_id: String,
    #[serde(default)]
    kind: Option<String>,
    #[serde(default)]
    correlation_id: Option<String>,
    #[serde(default)]
    delivery: Option<String>,
}

#[derive(Deserialize)]
pub(super) struct BroadcastTeamMessageBody {
    sender_session_id: String,
    message: String,
    message_id: String,
    #[serde(default)]
    kind: Option<String>,
    #[serde(default)]
    correlation_id: Option<String>,
    #[serde(default)]
    delivery: Option<String>,
}

pub(super) async fn list_agent_messages(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
    Path(id): Path<String>,
    Query(query): Query<AgentMessagesQuery>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let agent_id = AgentId::parse(&id).map_err(ApiError::from)?;
    let agent = ensure_agent(&state, &headers, &agent_id)?;
    if query.status.as_deref().is_some_and(|status| {
        !matches!(
            status,
            "pending" | "delivered" | "read" | "responded" | "rejected" | "failed"
        )
    }) {
        return Err(ApiError("unsupported agent message status".to_owned()));
    }
    let mut authorized_sessions = Vec::new();
    authorized_sessions.push(agent.parent_session_id.clone());
    authorized_sessions.extend(
        state
            .runtime
            .list_subagents(&agent.parent_session_id)
            .map_err(agent_error)?
            .into_iter()
            .map(|related| related.child_session_id),
    );
    authorized_sessions.sort_by(|left, right| left.as_str().cmp(right.as_str()));
    authorized_sessions.dedup();
    let limit = query.limit.clamp(1, 100);
    let mut owner_sessions = Vec::new();
    let mut has_accessible_session = false;
    for session in &authorized_sessions {
        if ensure_session(&state, &headers, session).is_err() {
            continue;
        }
        has_accessible_session = true;
        owner_sessions.push(session.clone());
    }
    if !has_accessible_session {
        return Err(ApiError::forbidden());
    }
    let (visible_sessions, team_ids) = state
        .runtime
        .agent_message_visibility_scope(&agent_id, &owner_sessions)
        .map_err(agent_error)?;
    let mut messages = state
        .runtime
        .visible_agent_messages(
            &agent_id,
            &visible_sessions,
            &team_ids,
            query.status.as_deref(),
            query.after,
            limit + 1,
        )
        .map_err(agent_error)?;
    let has_more = messages.len() > limit;
    messages.truncate(limit);
    let next_after = messages.last().map(|message| message.id);
    Ok(Json(
        json!({"agent_id":agent.id,"messages":messages,"next_after":next_after,"has_more":has_more}),
    ))
}

pub(super) async fn send_agent_message(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
    Path(id): Path<String>,
    Json(body): Json<SendAgentMessageBody>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let agent_id = AgentId::parse(&id).map_err(ApiError::from)?;
    let target = ensure_agent(&state, &headers, &agent_id)?;
    let sender = match body.sender_session_id.as_deref() {
        Some(value) => {
            let sender = SessionId::parse(value).map_err(ApiError::from)?;
            ensure_session(&state, &headers, &sender)?;
            sender
        }
        None => target.parent_session_id.clone(),
    };
    if body.message_id.trim().is_empty() || body.message_id.len() > 256 {
        return Err(ApiError(
            "message_id is required and must be at most 256 bytes".to_owned(),
        ));
    }
    let options = RunOptions::default();
    let _admission = state
        .run_admission
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    if state.stopping.load(std::sync::atomic::Ordering::SeqCst) {
        return Err(ApiError::unavailable("daemon is stopping"));
    }
    let item = state
        .runtime
        .send_structured_agent_message(
            &sender,
            &agent_id,
            &body.message_id,
            body.kind.as_deref().unwrap_or("text"),
            body.correlation_id.as_deref(),
            &body.message,
            body.delivery.as_deref().unwrap_or("queue"),
            &options,
            &blora_types::CancelToken::new(),
        )
        .map_err(agent_error)?;
    Ok(Json(json!({"agent_id":agent_id,"message":item})))
}

pub(super) async fn broadcast_team_message(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
    Path(id): Path<String>,
    Json(body): Json<BroadcastTeamMessageBody>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let team_id = blora_types::TeamId::parse(&id).map_err(ApiError::from)?;
    let sender_session = SessionId::parse(&body.sender_session_id).map_err(ApiError::from)?;
    ensure_session(&state, &headers, &sender_session)?;
    let sender_projection = state
        .runtime
        .show_session(&sender_session)
        .map_err(ApiError::from)?;
    let sender_workspace = sender_projection
        .session
        .as_ref()
        .ok_or_else(|| ApiError("session missing".to_owned()))?
        .workspace_path
        .clone();
    let team = state
        .runtime
        .list_teams(&sender_workspace)
        .map_err(agent_error)?
        .into_iter()
        .find(|team| team.id == team_id)
        .ok_or_else(|| ApiError::not_found("team not found"))?;
    if state
        .runtime
        .session_id_as_agent(&sender_session)
        .map_err(agent_error)?
        .is_some()
        || !same_workspace_path(&sender_workspace, &team.workspace_path)
    {
        return Err(ApiError::forbidden());
    }
    if body.message_id.trim().is_empty() || body.message_id.len() > 256 {
        return Err(ApiError(
            "message_id is required and must be at most 256 bytes".to_owned(),
        ));
    }
    let items = state
        .runtime
        .broadcast_team_message(
            &team_id,
            &sender_session,
            &body.message_id,
            body.kind.as_deref().unwrap_or("text"),
            body.correlation_id.as_deref(),
            &body.message,
            body.delivery.as_deref().unwrap_or("queue"),
            &RunOptions::default(),
        )
        .map_err(agent_error)?;
    Ok(Json(json!({"team_id":team_id,"recipients":items})))
}

fn same_workspace_path(left: &str, right: &str) -> bool {
    match (
        std::path::Path::new(left).canonicalize(),
        std::path::Path::new(right).canonicalize(),
    ) {
        (Ok(left), Ok(right)) => left == right,
        _ => left == right,
    }
}

pub(super) async fn mark_agent_message_read(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
    Path((id, message_id)): Path<(String, i64)>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let agent_id = AgentId::parse(&id).map_err(ApiError::from)?;
    ensure_agent(&state, &headers, &agent_id)?;
    let updated = state
        .runtime
        .mark_agent_message_read(&agent_id, message_id)
        .map_err(agent_error)?;
    Ok(Json(
        json!({"agent_id":agent_id,"message_id":message_id,"read":updated}),
    ))
}

#[derive(Deserialize)]
pub(super) struct AgentMessageResponseBody {
    response_key: String,
    message: Option<String>,
    reason: Option<String>,
}

pub(super) async fn respond_to_agent_message(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
    Path((id, message_id)): Path<(String, i64)>,
    Json(body): Json<AgentMessageResponseBody>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let agent_id = AgentId::parse(&id).map_err(ApiError::from)?;
    ensure_agent(&state, &headers, &agent_id)?;
    let item = state
        .runtime
        .get_agent_message(message_id)
        .map_err(agent_error)?
        .ok_or_else(|| ApiError::not_found("agent message not found"))?;
    if item.target_agent_id.as_ref() != Some(&agent_id) {
        return Err(ApiError::forbidden());
    }
    let succeeded = state
        .runtime
        .respond_to_agent_message(
            &agent_id,
            message_id,
            &body.response_key,
            body.message.as_deref(),
            body.reason.as_deref(),
        )
        .map_err(agent_error)?;
    Ok(Json(
        json!({"agent_id": agent_id, "message_id": message_id, "recorded": succeeded}),
    ))
}

pub(super) async fn cancel_agent(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
    Path(id): Path<String>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let agent_id = AgentId::parse(&id).map_err(ApiError::from)?;
    ensure_agent(&state, &headers, &agent_id)?;
    let (outcome, owner_online) = state
        .runtime
        .request_subagent_cancel_with_owner(&agent_id)
        .map_err(agent_error)?;
    let outcome = match outcome {
        blora_runtime::SubagentCancel::Requested => {
            json!({"status": "requested", "cancel_requested": true})
        }
        blora_runtime::SubagentCancel::AlreadyRequested => {
            json!({"status": "already_requested", "cancel_requested": true})
        }
        blora_runtime::SubagentCancel::AlreadyTerminal => {
            json!({"status": "already_terminal", "cancel_requested": false})
        }
    };
    Ok(Json(
        json!({"agent_id": id, "outcome": outcome, "owner_online": owner_online}),
    ))
}
