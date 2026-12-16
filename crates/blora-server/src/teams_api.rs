use crate::{ApiError, AppState};
use axum::extract::{Path, State};
use axum::http::HeaderMap;
use axum::routing::{get, post};
use axum::{Json, Router};
use blora_types::{SessionId, TeamId, TeamTaskId};
use serde::Deserialize;
use serde_json::{Value, json};

pub(super) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/sessions/{id}/teams", get(session_teams))
        .route("/api/teams/{id}/board", get(team_board))
        .route("/api/teams/{id}/tasks/{task}/move", post(move_team_task))
        .route(
            "/api/teams/{id}/tasks/{task}/cancel",
            post(cancel_team_task),
        )
        .route("/api/teams/{id}/tasks/{task}/retry", post(retry_team_task))
}

#[cfg(test)]
mod tests {
    use crate::tests::{message_test_state, test_runtime};
    use axum::{body::Body, http::Request};
    use tower::ServiceExt;

    #[tokio::test]
    async fn team_board_and_task_mutations_reject_a_different_session_owner() {
        let directory = tempfile::tempdir().unwrap();
        let database = directory.path().join("teams.db");
        let store = blora_storage::SqliteStore::open(&database).unwrap();
        let runtime_store = blora_storage::SqliteStore::open(&database).unwrap();
        let runtime = std::sync::Arc::new(test_runtime(runtime_store));
        let workspace = directory.path().join("shared-workspace");
        std::fs::create_dir_all(&workspace).unwrap();
        let workspace_path = workspace.to_string_lossy().into_owned();
        let (owner, owner_token) = runtime.create_user("team workspace user").unwrap();
        let (other, other_token) = runtime.create_user("other workspace user").unwrap();
        let owner_session = runtime
            .create_session(blora_storage::CreateSession {
                title: None,
                workspace_path: workspace_path.clone(),
                mode: blora_types::Mode::Code,
                parent_session_id: None,
            })
            .unwrap();
        runtime.set_session_user(&owner_session, &owner.id).unwrap();
        let other_session = runtime
            .create_session(blora_storage::CreateSession {
                title: None,
                workspace_path: workspace_path.clone(),
                mode: blora_types::Mode::Code,
                parent_session_id: None,
            })
            .unwrap();
        runtime.set_session_user(&other_session, &other.id).unwrap();
        let now = chrono::Utc::now();
        let team = blora_types::TeamId::generate();
        store
            .insert_team(&blora_storage::TeamRecord {
                owner_session_id: Some(owner_session.clone()),
                id: team.clone(),
                workspace_path: workspace_path.clone(),
                name: "private board".to_owned(),
                description: None,
                created_at: now,
                updated_at: now,
            })
            .unwrap();
        assert_eq!(
            store.get_team(&team).unwrap().unwrap().owner_session_id,
            Some(owner_session.clone())
        );
        assert_eq!(
            runtime.get_team(&team).unwrap().unwrap().owner_session_id,
            Some(owner_session.clone())
        );
        let column_id = "ready".to_owned();
        store
            .insert_team_column(&blora_storage::TeamColumnRecord {
                id: column_id.clone(),
                team_id: team.clone(),
                name: "Ready".to_owned(),
                position: 0,
                wip_limit: None,
            })
            .unwrap();
        let task = blora_types::TeamTaskId::generate();
        store
            .insert_team_task(&blora_storage::TeamTaskRecord {
                id: task.clone(),
                team_id: team.clone(),
                column_id: None,
                title: "restricted task".to_owned(),
                description: None,
                status: "failed".to_owned(),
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
                attempt: 0,
                max_attempts: 3,
            })
            .unwrap();
        let mut state = message_test_state(runtime, workspace);
        state.require_auth = true;
        let mut headers = axum::http::HeaderMap::new();
        headers.insert(
            "authorization",
            format!("Bearer {other_token}").parse().unwrap(),
        );
        let router = crate::app(state);
        let owned_board = router
            .clone()
            .oneshot(
                Request::builder()
                    .uri(format!("/api/teams/{team}/board"))
                    .header("host", "127.0.0.1")
                    .header("authorization", format!("Bearer {owner_token}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(owned_board.status(), axum::http::StatusCode::OK);
        let board: serde_json::Value = serde_json::from_slice(
            &axum::body::to_bytes(owned_board.into_body(), usize::MAX)
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(board["tasks"][0]["attempt"], 0);
        assert_eq!(board["tasks"][0]["max_attempts"], 3);
        for (method, uri, body) in [
            ("GET", format!("/api/teams/{team}/board"), String::new()),
            (
                "POST",
                format!("/api/teams/{team}/tasks/{task}/move"),
                r#"{"column_id":"ready"}"#.to_owned(),
            ),
            (
                "POST",
                format!("/api/teams/{team}/tasks/{task}/cancel"),
                String::new(),
            ),
            (
                "POST",
                format!("/api/teams/{team}/tasks/{task}/retry"),
                String::new(),
            ),
        ] {
            let response = router
                .clone()
                .oneshot(
                    Request::builder()
                        .method(method)
                        .uri(&uri)
                        .header("host", "127.0.0.1")
                        .header("authorization", format!("Bearer {other_token}"))
                        .header("content-type", "application/json")
                        .body(Body::from(body))
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(
                response.status(),
                axum::http::StatusCode::FORBIDDEN,
                "{method} {uri}"
            );
        }
        let owner_board = router
            .clone()
            .oneshot(
                Request::builder()
                    .uri(format!("/api/teams/{team}/board"))
                    .header("host", "127.0.0.1")
                    .header("authorization", format!("Bearer {owner_token}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(owner_board.status(), axum::http::StatusCode::OK);
        let owner_move = router
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri(format!("/api/teams/{team}/tasks/{task}/move"))
                    .header("host", "127.0.0.1")
                    .header("authorization", format!("Bearer {owner_token}"))
                    .header("content-type", "application/json")
                    .body(Body::from(
                        serde_json::json!({"column_id": column_id}).to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(owner_move.status(), axum::http::StatusCode::OK);
        let events = store.load_events(&owner_session).unwrap();
        let task_event = events
            .iter()
            .find(|event| event.event_type == "team.task.updated")
            .unwrap();
        assert_eq!(task_event.payload["task_id"], task.as_str());
        assert_eq!(task_event.payload["action"], "move");
        assert_eq!(store.get_team_task(&task).unwrap().unwrap().status, "ready");
        let response = router
            .oneshot(
                Request::builder()
                    .uri(format!("/api/sessions/{other_session}/teams"))
                    .header("host", "127.0.0.1")
                    .header("authorization", format!("Bearer {other_token}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), axum::http::StatusCode::OK);
        assert_ne!(owner_session, other_session);
    }

    #[tokio::test]
    async fn team_task_cancel_and_retry_api_matches_storage_state_matrix() {
        let directory = tempfile::tempdir().unwrap();
        let database = directory.path().join("team-task-matrix.db");
        let store = blora_storage::SqliteStore::open(&database).unwrap();
        let runtime_store = blora_storage::SqliteStore::open(&database).unwrap();
        let runtime = std::sync::Arc::new(test_runtime(runtime_store));
        let workspace = directory.path().join("matrix-workspace");
        std::fs::create_dir_all(&workspace).unwrap();
        let workspace_path = workspace.to_string_lossy().into_owned();
        let (owner, token) = runtime.create_user("team task matrix owner").unwrap();
        let session = runtime
            .create_session(blora_storage::CreateSession {
                title: None,
                workspace_path: workspace_path.clone(),
                mode: blora_types::Mode::Code,
                parent_session_id: None,
            })
            .unwrap();
        runtime.set_session_user(&session, &owner.id).unwrap();
        let now = chrono::Utc::now();
        let team = blora_types::TeamId::generate();
        store
            .insert_team(&blora_storage::TeamRecord {
                owner_session_id: Some(session.clone()),
                id: team.clone(),
                workspace_path,
                name: "task matrix".to_owned(),
                description: None,
                created_at: now,
                updated_at: now,
            })
            .unwrap();

        let cases = [
            ("in_progress", 0, 3, "cancel", true, Some("cancelled")),
            ("interrupted", 0, 3, "cancel", true, Some("cancelled")),
            ("interrupted", 0, 3, "retry", true, Some("ready")),
            ("failed", 0, 3, "retry", true, Some("ready")),
            ("cancelled", 0, 3, "retry", true, Some("ready")),
            ("done", 0, 3, "cancel", false, None),
            ("done", 0, 3, "retry", false, None),
            ("failed", 3, 3, "retry", false, None),
        ];
        let task_ids = cases
            .iter()
            .map(|(status, attempt, max_attempts, _, _, _)| {
                let id = blora_types::TeamTaskId::generate();
                store
                    .insert_team_task(&blora_storage::TeamTaskRecord {
                        id: id.clone(),
                        team_id: team.clone(),
                        column_id: None,
                        title: format!("{status} task"),
                        description: None,
                        status: (*status).to_owned(),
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
                        attempt: *attempt,
                        max_attempts: *max_attempts,
                    })
                    .unwrap();
                id
            })
            .collect::<Vec<_>>();

        let mut state = message_test_state(runtime, workspace);
        state.require_auth = true;
        let router = crate::app(state);
        for ((status, _, _, action, expected_result, expected_status), task_id) in
            cases.iter().zip(task_ids.iter())
        {
            let result_field = if *action == "cancel" {
                "cancelled"
            } else {
                "queued"
            };
            let response = router
                .clone()
                .oneshot(
                    Request::builder()
                        .method("POST")
                        .uri(format!("/api/teams/{team}/tasks/{task_id}/{action}"))
                        .header("host", "127.0.0.1")
                        .header("authorization", format!("Bearer {token}"))
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(response.status(), axum::http::StatusCode::OK);
            let body: serde_json::Value = serde_json::from_slice(
                &axum::body::to_bytes(response.into_body(), usize::MAX)
                    .await
                    .unwrap(),
            )
            .unwrap();
            assert_eq!(body[result_field], *expected_result, "{status} {action}");
            let task = store.get_team_task(task_id).unwrap().unwrap();
            assert_eq!(task.status.as_str(), expected_status.unwrap_or(status));
        }
    }
}

async fn cancel_team_task(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((team, task)): Path<(String, String)>,
) -> Result<Json<Value>, ApiError> {
    let team_id = TeamId::parse(&team).map_err(ApiError::from)?;
    ensure_team_access(&state, &headers, &team_id)?;
    let task_id = TeamTaskId::parse(&task).map_err(ApiError::from)?;
    let updated = state
        .runtime
        .cancel_team_task(&team_id, &task_id)
        .map_err(ApiError::from)?;
    Ok(Json(json!({"task_id": task_id, "cancelled": updated})))
}

async fn retry_team_task(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((team, task)): Path<(String, String)>,
) -> Result<Json<Value>, ApiError> {
    let team_id = TeamId::parse(&team).map_err(ApiError::from)?;
    ensure_team_access(&state, &headers, &team_id)?;
    let task_id = TeamTaskId::parse(&task).map_err(ApiError::from)?;
    let updated = state
        .runtime
        .retry_team_task(&team_id, &task_id)
        .map_err(ApiError::from)?;
    Ok(Json(json!({"task_id": task_id, "queued": updated})))
}

async fn session_teams(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let session_id = SessionId::parse(&id).map_err(ApiError::from)?;
    crate::ensure_session(&state, &headers, &session_id)?;
    let workspace = state
        .runtime
        .show_session(&session_id)
        .map_err(ApiError::from)?
        .session
        .ok_or_else(|| ApiError("session missing".to_owned()))?
        .workspace_path;
    let caller = crate::current_user(&state, &headers)?;
    let teams = state
        .runtime
        .list_teams(&workspace)
        .map_err(ApiError::from)?
        .into_iter()
        .filter(|team| match team.owner_session_id.as_ref() {
            Some(owner_session) => owner_session == &session_id,
            None => caller.is_none(),
        })
        .collect::<Vec<_>>();
    Ok(Json(json!({
        "teams": teams.iter().map(|team| json!({
            "id": team.id,
            "name": team.name,
            "description": team.description,
        })).collect::<Vec<_>>()
    })))
}

async fn team_board(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let team_id = TeamId::parse(&id).map_err(ApiError::from)?;
    ensure_team_access(&state, &headers, &team_id)?;
    let (columns, tasks) = state.runtime.team_board(&team_id).map_err(ApiError::from)?;
    Ok(Json(json!({
        "columns": columns.iter().map(|column| json!({
            "id": column.id,
            "name": column.name,
            "position": column.position,
            "wip_limit": column.wip_limit,
        })).collect::<Vec<_>>(),
        "tasks": tasks.iter().map(|task| json!({
            "id": task.id,
            "column_id": task.column_id,
            "title": task.title,
            "status": task.status,
            "priority": task.priority,
            "assignee": task.assignee_agent_id,
            "attempt": task.attempt,
            "max_attempts": task.max_attempts,
        })).collect::<Vec<_>>()
    })))
}

#[derive(Deserialize)]
struct MoveTeamTaskRequest {
    column_id: String,
}

async fn move_team_task(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((id, task)): Path<(String, String)>,
    Json(body): Json<MoveTeamTaskRequest>,
) -> Result<Json<Value>, ApiError> {
    let team_id = TeamId::parse(&id).map_err(ApiError::from)?;
    ensure_team_access(&state, &headers, &team_id)?;
    let task_id = TeamTaskId::parse(&task).map_err(ApiError::from)?;
    let task = state
        .runtime
        .move_team_task(&team_id, &task_id, &body.column_id)
        .map_err(ApiError::from)?;
    Ok(Json(json!({
        "task": {
            "id": task.id,
            "column_id": task.column_id,
            "title": task.title,
            "status": task.status,
            "priority": task.priority,
        }
    })))
}

fn ensure_team_access(
    state: &AppState,
    headers: &HeaderMap,
    team_id: &TeamId,
) -> Result<(), ApiError> {
    let team = state
        .runtime
        .get_team(team_id)
        .map_err(ApiError::from)?
        .ok_or_else(|| ApiError("team not found".to_owned()))?;
    let caller = crate::current_user(state, headers)?;
    if state.require_auth && caller.is_none() {
        return Err(ApiError::unauthorized());
    }
    if let Some(owner_session_id) = team.owner_session_id.as_ref() {
        crate::ensure_session(state, headers, owner_session_id)?;
        let caller = caller.as_ref().ok_or_else(ApiError::forbidden)?;
        if state
            .runtime
            .session_user_id(owner_session_id)
            .map_err(ApiError::from)?
            .as_deref()
            != Some(caller.id.as_str())
        {
            return Err(ApiError::forbidden());
        }
        return Ok(());
    }
    if caller.is_some() {
        return Err(ApiError::forbidden());
    }
    let sessions = state
        .runtime
        .list_sessions_for_user(None)
        .map_err(ApiError::from)?;
    let mut session = None;
    for candidate in sessions {
        let workspace_matches = candidate.parent_session_id.is_none()
            && std::path::Path::new(&candidate.workspace_path)
                .canonicalize()
                .unwrap_or_else(|_| std::path::Path::new(&candidate.workspace_path).to_path_buf())
                == std::path::Path::new(&team.workspace_path)
                    .canonicalize()
                    .unwrap_or_else(|_| std::path::Path::new(&team.workspace_path).to_path_buf());
        if workspace_matches {
            session = Some(candidate.id);
            break;
        }
    }
    let session = session.ok_or_else(ApiError::forbidden)?;
    crate::ensure_session(state, headers, &session)
}
