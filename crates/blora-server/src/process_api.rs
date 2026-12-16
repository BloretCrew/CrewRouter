use super::*;

pub(super) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/sessions/{id}/processes", get(session_list))
        .route(
            "/api/sessions/{id}/processes/{process_id}/output",
            get(session_output),
        )
        .route(
            "/api/sessions/{id}/processes/{process_id}/kill",
            post(session_kill),
        )
        .route("/api/processes", get(list_processes))
        .route("/api/processes/{id}/kill", post(kill_process))
        .route("/api/processes/{id}/output", get(process_output))
}

// The legacy local UI has no session selector. Never expose its global
// registry in a multi-user gateway, even to an authenticated user.
fn require_local_ui(state: &AppState) -> Result<(), ApiError> {
    if state.require_auth || state.passport.is_some() {
        return Err(ApiError::forbidden());
    }
    Ok(())
}

async fn list_processes(
    State(state): State<AppState>,
    _headers: HttpHeaderMap,
) -> Result<Json<Value>, ApiError> {
    require_local_ui(&state)?;
    Ok(Json(json!({
        "processes": blora_exec::process_infos().iter().map(|process| json!({
            "id": process.id,
            "pid": process.pid,
            "command": process.command,
            "status": process.status,
            "log_path": process.log_path,
        })).collect::<Vec<_>>()
    })))
}

async fn kill_process(
    State(state): State<AppState>,
    _headers: HttpHeaderMap,
    Path(id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    require_local_ui(&state)?;
    let message = blora_exec::kill_process(&id).map_err(ApiError::from)?;
    Ok(Json(json!({ "message": message })))
}

async fn process_output(
    State(state): State<AppState>,
    _headers: HttpHeaderMap,
    Path(id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    require_local_ui(&state)?;
    let info = blora_exec::process_infos()
        .into_iter()
        .find(|process| process.id == id || process.pid.to_string() == id)
        .ok_or_else(|| ApiError("process not found".to_owned()))?;
    let mut value = read_log(&info)?;
    value["id"] = json!(info.id);
    Ok(Json(value))
}

fn read_log(info: &blora_exec::ProcessInfo) -> Result<Value, ApiError> {
    use std::io::Read;
    const LIMIT: usize = 64 * 1024;
    let mut bytes = Vec::new();
    std::fs::File::open(&info.log_path)
        .and_then(|file| file.take((LIMIT + 1) as u64).read_to_end(&mut bytes))
        .map_err(|_| ApiError("cannot read process output".into()))?;
    let truncated = bytes.len() > LIMIT;
    bytes.truncate(LIMIT);
    Ok(
        json!({"output": String::from_utf8_lossy(&bytes), "truncated": truncated, "status": info.status}),
    )
}

pub(crate) fn scoped_list(session: &SessionId) -> Value {
    let processes = blora_exec::session_process_infos(session)
        .into_iter()
        .map(|info| json!({"id": info.id, "command": info.command, "status": info.status}))
        .collect::<Vec<_>>();
    json!({"processes": processes})
}

pub(crate) fn scoped_output(
    session: &SessionId,
    workspace: &std::path::Path,
    id: &str,
) -> Result<Value, ApiError> {
    let info = blora_exec::session_process_info(session, id)
        .ok_or_else(|| ApiError::not_found("process not found"))?;
    let path = std::path::Path::new(&info.log_path);
    let relative = path
        .strip_prefix(workspace)
        .ok()
        .and_then(|path| path.to_str())
        .ok_or_else(ApiError::forbidden)?;
    let target = workbench::validate_write_target(workspace, relative)?;
    if !target.is_file() {
        return Err(ApiError::forbidden());
    }
    read_log(&info)
}

pub(crate) fn scoped_kill(session: &SessionId, id: &str) -> Result<Value, ApiError> {
    let message = blora_exec::kill_session_process(session, id)
        .ok_or_else(|| ApiError::not_found("process not found"))??;
    Ok(json!({"message": message}))
}

async fn session_list(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
    Path(id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let (session, _) = workbench::session(&state, &headers, &id)?;
    Ok(Json(scoped_list(&session)))
}

async fn session_output(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
    Path((id, key)): Path<(String, String)>,
) -> Result<Json<Value>, ApiError> {
    let (session, workspace) = workbench::session(&state, &headers, &id)?;
    workbench::blocking(move || scoped_output(&session, &workspace, &key).map(Json)).await
}

async fn session_kill(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
    Path((id, key)): Path<(String, String)>,
) -> Result<Json<Value>, ApiError> {
    let (session, _) = workbench::session(&state, &headers, &id)?;
    workbench::blocking(move || scoped_kill(&session, &key).map(Json)).await
}
