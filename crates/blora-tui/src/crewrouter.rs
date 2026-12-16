// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Isolated TUI utilities for editing and persisting a CrewRouter connection.

use crate::view;
use std::sync::mpsc::{self, Receiver, Sender};
use std::thread::Scope;

type LibraryResult = (u64, blora_types::Result<blora_crewrouter::ModelLibrary>);
type ModelsResult = (
    u64,
    usize,
    usize,
    blora_types::Result<Vec<blora_crewrouter::CrewModel>>,
);

pub(super) struct ModelLoads {
    library: (Sender<LibraryResult>, Receiver<LibraryResult>),
    models: (Sender<ModelsResult>, Receiver<ModelsResult>),
    library_generation: u64,
    models_generation: u64,
    loading_library: bool,
    loading_models: bool,
}

impl Default for ModelLoads {
    fn default() -> Self {
        Self {
            library: mpsc::channel(),
            models: mpsc::channel(),
            library_generation: 0,
            models_generation: 0,
            loading_library: false,
            loading_models: false,
        }
    }
}

impl ModelLoads {
    pub(super) fn loading(&self) -> bool {
        self.loading_library || self.loading_models
    }

    pub(super) fn load_library<'scope>(
        &mut self,
        connection: blora_crewrouter::Connection,
        scope: &'scope Scope<'scope, '_>,
    ) {
        self.loading_library = true;
        start_model_library_load(
            connection,
            &mut self.library_generation,
            &self.library.0,
            scope,
        );
    }

    pub(super) fn ensure_library<'scope>(
        &mut self,
        dialog: &mut view::ProviderDialog,
        scope: &'scope Scope<'scope, '_>,
    ) {
        if !dialog.loading
            && dialog.crew_library.is_none()
            && let Ok(Some(connection)) = blora_crewrouter::load_connection()
        {
            dialog.loading = true;
            self.load_library(connection, scope);
        }
    }

    pub(super) fn load_models<'scope>(
        &mut self,
        dialog: &mut view::ProviderDialog,
        team: usize,
        provider: usize,
        scope: &'scope Scope<'scope, '_>,
    ) {
        if let Ok(Some(connection)) = blora_crewrouter::load_connection() {
            self.models_generation = self.models_generation.wrapping_add(1);
            self.loading_models = true;
            dialog.loading = true;
            dialog.error = None;
            start_provider_models_load(
                connection,
                dialog.crew_library.clone(),
                self.models_generation,
                team,
                provider,
                &self.models.0,
                scope,
            );
        }
    }

    pub(super) fn drain(&mut self, mut dialog: Option<&mut view::ProviderDialog>) -> usize {
        let mut applied = 0;
        while let Ok((generation, result)) = self.library.1.try_recv() {
            if generation != self.library_generation {
                continue;
            }
            self.loading_library = false;
            if let Some(dialog) = dialog.as_deref_mut() {
                apply_model_library(dialog, result);
                applied += 1;
            }
        }
        while let Ok((generation, team, provider, result)) = self.models.1.try_recv() {
            if generation != self.models_generation {
                continue;
            }
            self.loading_models = false;
            if let Some(dialog) = dialog.as_deref_mut() {
                apply_provider_models(dialog, team, provider, result);
                applied += 1;
            }
        }
        applied
    }
}

fn start_provider_models_load<'scope>(
    connection: blora_crewrouter::Connection,
    snapshot: Option<blora_crewrouter::ModelLibrary>,
    generation: u64,
    team_index: usize,
    provider_index: usize,
    sender: &Sender<ModelsResult>,
    scope: &'scope Scope<'scope, '_>,
) {
    let sender = sender.clone();
    scope.spawn(move || {
        let result = snapshot
            .ok_or_else(|| blora_types::BloraError::Other("Team directory missing".into()))
            .and_then(|library| {
                let team = library
                    .teams
                    .get(team_index)
                    .ok_or_else(|| blora_types::BloraError::Other("Team changed".into()))?;
                let provider = team
                    .providers
                    .get(provider_index)
                    .ok_or_else(|| blora_types::BloraError::Other("Provider changed".into()))?;
                blora_crewrouter::Client::new(connection)
                    .load_provider_models(team, provider)
                    .map_err(|error| blora_types::BloraError::provider(error.to_string()))
            });
        let _ = sender.send((generation, team_index, provider_index, result));
    });
}

fn start_model_library_load<'scope>(
    connection: blora_crewrouter::Connection,
    generation: &mut u64,
    sender: &Sender<LibraryResult>,
    scope: &'scope Scope<'scope, '_>,
) {
    *generation = generation.wrapping_add(1);
    let current = *generation;
    let sender = sender.clone();
    scope.spawn(move || {
        let result = blora_crewrouter::Client::new(connection)
            .model_library_tree()
            .map_err(|error| blora_types::BloraError::provider(error.to_string()));
        let _ = sender.send((current, result));
    });
}

fn apply_model_library(
    dialog: &mut view::ProviderDialog,
    result: Result<blora_crewrouter::ModelLibrary, blora_types::BloraError>,
) {
    match result {
        Ok(library) => {
            dialog.crew_library = Some(library);
            dialog.loading = false;
            dialog.error = None;
            dialog.crew_team_selected = 0;
            dialog.crew_provider_selected = 0;
            dialog.crew_model_selected = 0;
        }
        Err(error) => {
            dialog.loading = false;
            dialog.error = Some(format!("CrewRouter Team 目录载入失败：{error}"));
        }
    }
}

fn apply_provider_models(
    dialog: &mut view::ProviderDialog,
    team_index: usize,
    provider_index: usize,
    result: Result<Vec<blora_crewrouter::CrewModel>, blora_types::BloraError>,
) {
    match result {
        Ok(models) => {
            if let Some(provider) = dialog
                .crew_library
                .as_mut()
                .and_then(|library| library.teams.get_mut(team_index))
                .and_then(|team| team.providers.get_mut(provider_index))
            {
                provider.models = models;
                provider.models_loaded = true;
            }
            dialog.loading = false;
            dialog.error = None;
        }
        Err(error) => {
            dialog.loading = false;
            dialog.error = Some(error.to_string());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn provider_dialog() -> view::ProviderDialog {
        view::ProviderDialog {
            options: Vec::new(),
            crew_library: None,
            crew_team_selected: 3,
            crew_provider_selected: 4,
            crew_model_selected: 5,
            crew_nav: view::CrewNav::Models,
            crew_filter: String::new(),
            selected: 0,
            search: String::new(),
            search_cursor: 0,
            loading: true,
            error: None,
            pane: view::ProviderPane::Models,
            model_selected: 0,
            confirmation: None,
            fullscreen: false,
            minimized: false,
        }
    }

    #[test]
    fn model_library_result_resets_selection_and_reports_failures() {
        let mut dialog = provider_dialog();
        let library = serde_json::from_value(
            serde_json::json!({"teams":[],"starred_models":[],"total_models":0}),
        )
        .unwrap();
        apply_model_library(&mut dialog, Ok(library));
        assert!(dialog.crew_library.is_some());
        assert_eq!(dialog.crew_team_selected, 0);
        assert_eq!(dialog.crew_provider_selected, 0);
        assert_eq!(dialog.crew_model_selected, 0);
        assert!(!dialog.loading);
        assert!(dialog.error.is_none());

        dialog.loading = true;
        apply_model_library(
            &mut dialog,
            Err(blora_types::BloraError::Other("offline".to_owned())),
        );
        assert!(!dialog.loading);
        assert!(dialog.error.as_deref().unwrap().contains("offline"));
    }

    #[test]
    fn connection_dialog_skips_models_dev_and_starts_at_base_step() {
        let dialog = open_connection_dialog();
        assert_eq!(dialog.auth_mode, view::CrewAuthMode::Choose);
        assert_eq!(dialog.custom_id, "crewrouter");
        assert!(dialog.catalog.is_empty());
        assert!(dialog.api_key.is_empty());
        assert_eq!(dialog.step, view::AddProviderStep::CustomBase);
        assert!(!dialog.custom_base.is_empty());
        assert!(dialog.error.is_none());
    }

    #[test]
    fn model_result_drain_ignores_stale_generations_and_applies_current_tree() {
        let mut loads = ModelLoads {
            library_generation: 5,
            models_generation: 7,
            ..Default::default()
        };
        let mut dialog = provider_dialog();
        let library = serde_json::from_value(
            serde_json::json!({"teams":[],"starred_models":[],"total_models":0}),
        )
        .unwrap();
        loads.library.0.send((4, Ok(library))).unwrap();
        loads
            .models
            .0
            .send((6, 0, 0, Err(blora_types::BloraError::Other("stale".into()))))
            .unwrap();

        let applied = loads.drain(Some(&mut dialog));

        assert_eq!(applied, 0);
        assert!(dialog.crew_library.is_none());
        assert!(dialog.loading);

        let library = serde_json::from_value(
            serde_json::json!({"teams":[],"starred_models":[],"total_models":0}),
        )
        .unwrap();
        loads.library.0.send((5, Ok(library))).unwrap();
        let applied = loads.drain(Some(&mut dialog));
        assert_eq!(applied, 1);
        assert!(dialog.crew_library.is_some());
        assert!(!dialog.loading);
    }

    #[test]
    fn drain_without_dialog_clears_loading_and_consumes_results() {
        let mut loads = ModelLoads {
            library_generation: 2,
            models_generation: 3,
            loading_library: true,
            loading_models: true,
            ..Default::default()
        };
        let library = serde_json::from_value(
            serde_json::json!({"teams":[],"starred_models":[],"total_models":0}),
        )
        .unwrap();
        loads.library.0.send((2, Ok(library))).unwrap();
        loads.models.0.send((3, 0, 0, Ok(Vec::new()))).unwrap();

        assert_eq!(loads.drain(None), 0);
        assert!(!loads.loading());
    }

    #[test]
    fn stale_results_keep_loading_until_current_request_completes() {
        let mut loads = ModelLoads {
            library_generation: 2,
            loading_library: true,
            ..Default::default()
        };
        let library = serde_json::from_value(
            serde_json::json!({"teams":[],"starred_models":[],"total_models":0}),
        )
        .unwrap();
        loads.library.0.send((1, Ok(library))).unwrap();

        assert_eq!(loads.drain(None), 0);
        assert!(loads.loading_library);
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ConnectResult {
    Connected { model_count: usize },
    Failed(String),
}

pub fn normalize_base_input(raw: &str) -> String {
    let trimmed = raw.trim();
    let mut base = if trimmed.is_empty() {
        blora_crewrouter::load_connection()
            .ok()
            .flatten()
            .map(|connection| connection.base_url)
            .unwrap_or_else(|| "https://crewrouter.com".to_owned())
    } else if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
        trimmed.to_owned()
    } else if trimmed.starts_with("localhost")
        || trimmed.starts_with("127.0.0.1")
        || trimmed.starts_with("[::1]")
    {
        format!("http://{trimmed}")
    } else {
        format!("https://{trimmed}")
    };
    loop {
        let next = base
            .trim_end_matches('/')
            .trim_end_matches("/chat/completions")
            .trim_end_matches("/models")
            .trim_end_matches("/v1")
            .trim_end_matches('/');
        if next.len() == base.len() {
            break;
        }
        base = next.to_owned();
    }
    base
}

pub fn open_connection_dialog() -> view::AddProviderDialog {
    let default_base = blora_crewrouter::load_connection()
        .ok()
        .flatten()
        .map(|connection| connection.base_url)
        .unwrap_or_else(|| "https://crewrouter.com".to_owned());
    view::AddProviderDialog {
        step: view::AddProviderStep::CustomBase,
        catalog: Vec::new(),
        selected: 0,
        filter: String::new(),
        custom_id: "crewrouter".to_owned(),
        custom_base: default_base,
        api_key: String::new(),
        auth_mode: view::CrewAuthMode::Choose,
        cancel_token: None,
        device_code: None,
        oauth_waiting: false,
        format: blora_catalog::MessageFormat::Openai,
        preview_models: Vec::new(),
        resolved_base: String::new(),
        error: None,
        loading: false,
        fullscreen: false,
        minimized: false,
    }
}

pub fn connect(base: &str, api_key: &str) -> ConnectResult {
    let normalized_base = normalize_base_input(base);
    let mut connection = match blora_crewrouter::Connection::new(&normalized_base, api_key.trim()) {
        Ok(value) => value,
        Err(error) => return ConnectResult::Failed(error.to_string()),
    };
    let client = blora_crewrouter::Client::new(connection.clone());
    if let Err(error) = client.validate_instance() {
        return ConnectResult::Failed(format!("CrewRouter 实例验证失败：{error}"));
    }
    let models = match client.model_library() {
        Ok(value) => value,
        Err(error) => return ConnectResult::Failed(format!("无法读取 CrewRouter 模型库：{error}")),
    };
    match client.list_keys() {
        Ok(keys) => {
            let Some(key) = keys.iter().find(|key| {
                key.is_owner && key.key_value.as_deref() == Some(connection.api_key.as_str())
            }) else {
                return ConnectResult::Failed("无法将 API Key 安全关联到本人 Key；需要 keys.read、keys.secret 并使用本人 Key。DeepSeek Harness 专属 Key 可先在 CrewRouter 控制台配置 harness 绑定。".to_owned());
            };
            connection.key_id = Some(key.id.clone());
        }
        Err(error) => {
            return ConnectResult::Failed(format!(
                "连接成功但无法读取/关联本人 API Key（需 keys.read、keys.secret）：{error}"
            ));
        }
    }
    match blora_crewrouter::save_connection(&connection) {
        Ok(()) => ConnectResult::Connected {
            model_count: models.len(),
        },
        Err(error) => ConnectResult::Failed(format!("连接成功但无法安全保存凭据：{error}")),
    }
}
