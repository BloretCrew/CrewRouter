// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use super::*;
use crate::coordinator_helpers::{artifact_ext, artifact_mime};
use blora_events::{ArtifactCreated, ArtifactDeleted, ArtifactPresented, ArtifactUpdated};
use blora_storage::ArtifactRecord;
use blora_types::ArtifactId;

impl Runtime {
    pub(super) fn artifact_tool(
        &self,
        session_id: &SessionId,
        run_id: &RunId,
        turn_id: &TurnId,
        arguments: &Value,
        backend: &LocalBackend,
    ) -> Result<String> {
        let action = arguments
            .get("action")
            .and_then(Value::as_str)
            .ok_or_else(|| BloraError::Other("artifact needs action".to_owned()))?;
        let id = arguments
            .get("id")
            .and_then(Value::as_str)
            .map(ArtifactId::parse)
            .transpose()?;
        match action {
            "create" => {
                let kind = arguments
                    .get("kind")
                    .and_then(Value::as_str)
                    .unwrap_or("text");
                let content = match arguments.get("content").and_then(Value::as_str) {
                    Some(content) => content.to_owned(),
                    None => {
                        let path =
                            arguments
                                .get("path")
                                .and_then(Value::as_str)
                                .ok_or_else(|| {
                                    BloraError::Other(
                                        "artifact create needs content or path".to_owned(),
                                    )
                                })?;
                        backend.read_file(path)?
                    }
                };
                let artifact_id = ArtifactId::generate();
                let relative = format!(
                    ".blora/artifacts/{}/{}.{}",
                    session_id.as_str(),
                    artifact_id.as_str(),
                    artifact_ext(kind)
                );
                backend.write_file(&relative, &content)?;
                let now = chrono::Utc::now();
                let record = ArtifactRecord {
                    id: artifact_id.clone(),
                    session_id: session_id.clone(),
                    kind: kind.to_owned(),
                    path: Some(relative.clone()),
                    content: (content.len() <= 1_048_576).then_some(content.clone()),
                    title: arguments
                        .get("title")
                        .and_then(Value::as_str)
                        .map(str::to_owned),
                    mime: arguments
                        .get("mime")
                        .and_then(Value::as_str)
                        .map(str::to_owned)
                        .or_else(|| Some(artifact_mime(kind).to_owned())),
                    size: Some(content.len() as u64),
                    sha256: None,
                    updated_at: now,
                    deleted_at: None,
                    version: 1,
                    metadata: arguments.get("metadata").map(Value::to_string),
                    created_at: now,
                };
                self.store.insert_artifact_record(&record)?;
                self.emit(
                    session_id,
                    Some(run_id),
                    Some(turn_id),
                    KnownPayload::ArtifactCreated(ArtifactCreated {
                        artifact_id: artifact_id.clone(),
                        kind: kind.to_owned(),
                        path: relative.clone(),
                    }),
                )?;
                Ok(format!("created artifact {artifact_id} at {relative}"))
            }
            "read" => {
                let id =
                    id.ok_or_else(|| BloraError::Other("artifact read needs id".to_owned()))?;
                let record = self
                    .store
                    .get_artifact(&id)?
                    .filter(|record| record.deleted_at.is_none())
                    .ok_or_else(|| BloraError::Other("artifact not found".to_owned()))?;
                if let Some(content) = record.content {
                    Ok(content)
                } else if let Some(path) = record.path {
                    backend.read_file(&path)
                } else {
                    Err(BloraError::Other("artifact has no content".to_owned()))
                }
            }
            "update" => {
                let id =
                    id.ok_or_else(|| BloraError::Other("artifact update needs id".to_owned()))?;
                let record = self
                    .store
                    .get_artifact(&id)?
                    .filter(|record| record.deleted_at.is_none())
                    .ok_or_else(|| BloraError::Other("artifact not found".to_owned()))?;
                let content = arguments.get("content").and_then(Value::as_str);
                if let Some(content) = content {
                    let path = record.path.clone().unwrap_or_else(|| {
                        format!(
                            ".blora/artifacts/{}/{}.txt",
                            session_id.as_str(),
                            id.as_str()
                        )
                    });
                    backend.write_file(&path, content)?;
                }
                let title = arguments.get("title").and_then(Value::as_str);
                let mime = arguments.get("mime").and_then(Value::as_str);
                let metadata = arguments.get("metadata").map(Value::to_string);
                if !self.store.update_artifact(
                    &id,
                    title,
                    content,
                    None,
                    mime,
                    content.map(|content| content.len() as u64),
                    None,
                    metadata.as_deref(),
                )? {
                    return Err(BloraError::Other("artifact not found".to_owned()));
                }
                self.emit(
                    session_id,
                    Some(run_id),
                    Some(turn_id),
                    KnownPayload::ArtifactUpdated(ArtifactUpdated {
                        artifact_id: id,
                        version: record.version + 1,
                    }),
                )?;
                Ok("artifact updated".to_owned())
            }
            "delete" => {
                let id =
                    id.ok_or_else(|| BloraError::Other("artifact delete needs id".to_owned()))?;
                if !self.store.delete_artifact(&id)? {
                    return Err(BloraError::Other("artifact not found".to_owned()));
                }
                self.emit(
                    session_id,
                    Some(run_id),
                    Some(turn_id),
                    KnownPayload::ArtifactDeleted(ArtifactDeleted { artifact_id: id }),
                )?;
                Ok("artifact deleted".to_owned())
            }
            "present" => {
                let id =
                    id.ok_or_else(|| BloraError::Other("artifact present needs id".to_owned()))?;
                let record = self
                    .store
                    .get_artifact(&id)?
                    .filter(|record| record.deleted_at.is_none())
                    .ok_or_else(|| BloraError::Other("artifact not found".to_owned()))?;
                self.emit(
                    session_id,
                    Some(run_id),
                    Some(turn_id),
                    KnownPayload::ArtifactPresented(ArtifactPresented { artifact_id: id }),
                )?;
                Ok(record.path.map_or_else(
                    || "artifact presented".to_owned(),
                    |path| format!("artifact at {path}"),
                ))
            }
            "list" => {
                let artifacts = self.store.list_artifacts(Some(session_id))?;
                if artifacts.is_empty() {
                    return Ok("(no artifacts)".to_owned());
                }
                Ok(artifacts
                    .iter()
                    .map(|record| {
                        format!(
                            "{}  {}  v{}  {}  {}",
                            record.id,
                            record.kind,
                            record.version,
                            record.title.as_deref().unwrap_or(""),
                            record.path.as_deref().unwrap_or("")
                        )
                    })
                    .collect::<Vec<_>>()
                    .join("\n"))
            }
            other => Err(BloraError::Other(format!(
                "unknown artifact action: {other}"
            ))),
        }
    }
}
