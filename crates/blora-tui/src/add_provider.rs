// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Provider setup wizard state transitions, validation, and persistence.

use crate::crewrouter;
use crate::provider_dialog::open_provider_dialog;
use crate::view;
use blora_runtime::Runtime;
use blora_types::SessionId;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};

pub(super) fn open_crewrouter_setup_dialog() -> view::AddProviderDialog {
    crewrouter::open_connection_dialog()
}

fn open_add_provider_dialog() -> view::AddProviderDialog {
    // The dialog is displayed before fetching the remote provider catalog.
    let catalog = blora_catalog::cached_catalog();
    view::AddProviderDialog {
        step: view::AddProviderStep::Catalog,
        catalog,
        selected: 0,
        filter: String::new(),
        custom_id: String::new(),
        custom_base: String::new(),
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

fn apply_catalog_result(
    dialog: Option<&mut view::AddProviderDialog>,
    catalog: Vec<blora_catalog::CatalogEntry>,
    error: Option<String>,
) {
    if let Some(dialog) = dialog {
        dialog.catalog = catalog;
        dialog.error = error;
        dialog.loading = false;
        dialog.clamp_catalog_selected();
    }
}

type CatalogResult = (Vec<blora_catalog::CatalogEntry>, Option<String>);

pub(super) struct CatalogLoad {
    sender: Sender<CatalogResult>,
    receiver: Receiver<CatalogResult>,
    loading: bool,
}

impl Default for CatalogLoad {
    fn default() -> Self {
        let (sender, receiver) = mpsc::channel();
        Self {
            sender,
            receiver,
            loading: false,
        }
    }
}

impl CatalogLoad {
    pub(super) fn open<'scope>(
        &mut self,
        scope: &'scope std::thread::Scope<'scope, '_>,
    ) -> view::AddProviderDialog {
        let mut dialog = open_add_provider_dialog();
        dialog.loading = true;
        if !self.loading {
            self.loading = true;
            let sender = self.sender.clone();
            scope.spawn(move || {
                let (catalog, error) = match blora_catalog::fetch_catalog() {
                    Ok(catalog) => (catalog, None),
                    Err(error) => (Vec::new(), Some(error.to_string())),
                };
                let _ = sender.send((catalog, error));
            });
        }
        dialog
    }

    pub(super) fn loading(&self) -> bool {
        self.loading
    }

    pub(super) fn drain(&mut self, dialog: Option<&mut view::AddProviderDialog>) -> bool {
        let Ok((catalog, error)) = self.receiver.try_recv() else {
            return false;
        };
        self.loading = false;
        apply_catalog_result(dialog, catalog, error);
        true
    }
}

enum OAuthUpdate {
    DeviceCode(blora_crewrouter::DeviceCode),
    DeviceCodeFailed(String),
    Authorized {
        credential: blora_crewrouter::OAuthCredential,
        connector: Option<Result<blora_crewrouter::ConnectorEnrollment, String>>,
    },
    Failed(String),
}

/// After a login that granted `connector:manage`, register this machine as a
/// connector. Model login itself must still succeed if this fails.
fn enroll_after_authorization(
    base: &str,
    credential: &blora_crewrouter::OAuthCredential,
) -> Option<Result<blora_crewrouter::ConnectorEnrollment, String>> {
    if !credential
        .scope
        .split_whitespace()
        .any(|scope| scope == "connector:manage")
    {
        return None;
    }
    Some(
        blora_crewrouter::enroll_connector(
            base,
            &credential.access_token,
            &crate::connect_wizard::local_hostname(),
            std::env::consts::OS,
            env!("CARGO_PKG_VERSION"),
            crate::connect_wizard::existing_connector_id().as_deref(),
        )
        .map_err(|error| error.to_string()),
    )
}

type OAuthResult = (usize, OAuthUpdate);

pub(super) struct OAuthPoll {
    sender: Sender<OAuthResult>,
    receiver: Receiver<OAuthResult>,
    generation: usize,
    active: bool,
}

impl Default for OAuthPoll {
    fn default() -> Self {
        let (sender, receiver) = mpsc::channel();
        Self {
            sender,
            receiver,
            generation: 0,
            active: false,
        }
    }
}

impl OAuthPoll {
    pub(super) fn loading(&self) -> bool {
        self.active
    }

    pub(super) fn cancel(&mut self, dialog: &mut view::AddProviderDialog) -> bool {
        let Some(token) = dialog.cancel_token.take() else {
            self.active = false;
            return false;
        };
        token.store(true, Ordering::Relaxed);
        self.generation = self.generation.wrapping_add(1);
        self.active = false;
        dialog.loading = false;
        true
    }

    pub(super) fn start<'scope>(
        &mut self,
        dialog: &mut view::AddProviderDialog,
        scope: &'scope std::thread::Scope<'scope, '_>,
    ) {
        let base = crewrouter::normalize_base_input(&dialog.custom_base);
        dialog.custom_base = base.clone();
        dialog.device_code = None;
        dialog.oauth_waiting = true;
        dialog.loading = true;
        dialog.error = None;
        let cancel = std::sync::Arc::new(AtomicBool::new(false));
        dialog.cancel_token = Some(cancel.clone());
        self.generation = self.generation.wrapping_add(1);
        self.active = true;
        let current = self.generation;
        let sender = self.sender.clone();
        scope.spawn(move || {
            let device = match blora_crewrouter::request_device_code(&base) {
                Ok(device) => device,
                Err(error) => {
                    let _ =
                        sender.send((current, OAuthUpdate::DeviceCodeFailed(error.to_string())));
                    return;
                }
            };
            if cancel.load(Ordering::Relaxed) {
                return;
            }
            let _ = sender.send((current, OAuthUpdate::DeviceCode(device.clone())));
            let update = match blora_crewrouter::poll_until_authorized(&base, &device, &cancel) {
                Ok(credential) => {
                    let connector = enroll_after_authorization(&base, &credential);
                    OAuthUpdate::Authorized {
                        credential,
                        connector,
                    }
                }
                Err(error) => OAuthUpdate::Failed(error.to_string()),
            };
            let _ = sender.send((current, update));
        });
    }

    pub(super) fn drain(
        &mut self,
        mut dialog: Option<&mut view::AddProviderDialog>,
        daemon: Option<&crate::daemon_client::DaemonClient>,
    ) -> OAuthDrain {
        let mut connected = None;
        let mut changed = false;
        let mut notice = None;
        while let Ok((generation, update)) = self.receiver.try_recv() {
            if generation != self.generation {
                continue;
            }
            changed = true;
            let Some(dialog) = dialog.as_deref_mut() else {
                self.active = false;
                continue;
            };
            match update {
                OAuthUpdate::DeviceCode(device) => {
                    dialog.loading = false;
                    let url = device.verification_uri_complete.clone();
                    dialog.device_code = Some(device);
                    blora_runtime::open_url(&url);
                }
                OAuthUpdate::DeviceCodeFailed(error) => {
                    self.active = false;
                    dialog.loading = false;
                    dialog.oauth_waiting = false;
                    dialog.auth_mode = view::CrewAuthMode::Choose;
                    dialog.cancel_token = None;
                    let lower = error.to_ascii_lowercase();
                    dialog.error = Some(
                        if error.contains("请先登录")
                            || lower.contains("401")
                            || lower.contains("unauthorized")
                        {
                            format!(
                                "OAuth 设备码授权不可用（{} 返回 {error}），请点击下方「改用本人 API Key 连接」或按 Tab 输入 API Key。",
                                dialog.custom_base
                            )
                        } else {
                            format!("CrewRouter OAuth failed: {error}")
                        },
                    );
                }
                OAuthUpdate::Authorized {
                    credential,
                    connector,
                } => {
                    self.active = false;
                    dialog.loading = false;
                    if let Some(cancel) = dialog.cancel_token.take() {
                        cancel.store(true, Ordering::Relaxed);
                    }
                    let connection = blora_crewrouter::Connection {
                        base_url: dialog.custom_base.clone(),
                        api_key: String::new(),
                        key_id: None,
                        oauth: Some(credential),
                    };
                    match blora_crewrouter::save_connection(&connection) {
                        Ok(()) => {
                            let mut message = "CrewRouter 登录成功，模型调用已启用。".to_owned();
                            match connector {
                                Some(Ok(enrollment)) => {
                                    match crate::connect_wizard::import_enrollment(
                                        daemon,
                                        &connection.base_url,
                                        &enrollment,
                                    ) {
                                        Ok(detail) => {
                                            message.push(' ');
                                            message.push_str(&detail);
                                        }
                                        Err(error) => {
                                            message = format!(
                                                "模型登录已保存，但远程连接未能建立：{error}"
                                            );
                                        }
                                    }
                                }
                                Some(Err(error)) => {
                                    message =
                                        format!("模型登录已保存，但远程连接注册失败：{error}");
                                }
                                None => {}
                            }
                            dialog.oauth_waiting = false;
                            dialog.auth_mode = view::CrewAuthMode::Choose;
                            dialog.error = Some(message.clone());
                            dialog.device_code = None;
                            connected = Some(connection);
                            notice = Some(message);
                        }
                        Err(error) => {
                            dialog.error = Some(error.to_string());
                        }
                    }
                }
                OAuthUpdate::Failed(error) => {
                    self.active = false;
                    dialog.loading = false;
                    dialog.oauth_waiting = false;
                    dialog.error = Some(format!("OAuth 轮询失败：{error}"));
                }
            }
        }
        OAuthDrain {
            connection: connected,
            changed,
            notice,
        }
    }
}

pub(super) struct OAuthDrain {
    pub connection: Option<blora_crewrouter::Connection>,
    pub changed: bool,
    /// User-facing summary of the login plus connector setup.
    pub notice: Option<String>,
}

type ConnectJobResult = (usize, String, crewrouter::ConnectResult);

pub(super) struct ConnectPoll {
    sender: Sender<ConnectJobResult>,
    receiver: Receiver<ConnectJobResult>,
    generation: usize,
    active: bool,
}

impl Default for ConnectPoll {
    fn default() -> Self {
        let (sender, receiver) = mpsc::channel();
        Self {
            sender,
            receiver,
            generation: 0,
            active: false,
        }
    }
}

impl ConnectPoll {
    pub(super) fn loading(&self) -> bool {
        self.active
    }

    pub(super) fn cancel(&mut self, dialog: &mut view::AddProviderDialog) {
        if self.active {
            self.generation = self.generation.wrapping_add(1);
            self.active = false;
            dialog.loading = false;
        }
    }

    pub(super) fn start<'scope>(
        &mut self,
        dialog: &mut view::AddProviderDialog,
        scope: &'scope std::thread::Scope<'scope, '_>,
    ) {
        let base = crewrouter::normalize_base_input(&dialog.custom_base);
        let api_key = dialog.api_key.clone();
        dialog.custom_base = base.clone();
        dialog.loading = true;
        dialog.error = None;
        self.generation = self.generation.wrapping_add(1);
        self.active = true;
        let current = self.generation;
        let sender = self.sender.clone();
        scope.spawn(move || {
            let result = crewrouter::connect(&base, &api_key);
            let _ = sender.send((current, base, result));
        });
    }

    pub(super) fn drain(&mut self, dialog: Option<&mut view::AddProviderDialog>) -> ConnectDrain {
        let Ok((generation, base, result)) = self.receiver.try_recv() else {
            return ConnectDrain::default();
        };
        if generation != self.generation {
            return ConnectDrain::default();
        }
        self.active = false;
        let Some(dialog) = dialog else {
            return ConnectDrain::default();
        };
        dialog.loading = false;
        match result {
            crewrouter::ConnectResult::Connected { model_count } => {
                let resolved_base = blora_crewrouter::load_connection()
                    .ok()
                    .flatten()
                    .map(|c| c.base_url)
                    .unwrap_or(base);
                ConnectDrain {
                    saved: Some(blora_catalog::SavedProvider {
                        id: "crewrouter".into(),
                        name: "CrewRouter".into(),
                        api_key: String::new(),
                        base_url: resolved_base,
                        format: blora_catalog::MessageFormat::Openai,
                        models: vec![blora_catalog::CatalogModel {
                            id: "auto".into(),
                            name: format!("已连接 · {model_count} 个可用模型"),
                            context: None,
                        }],
                    }),
                    changed: true,
                }
            }
            crewrouter::ConnectResult::Failed(error) => {
                dialog.error = Some(error);
                ConnectDrain {
                    saved: None,
                    changed: true,
                }
            }
        }
    }
}

#[derive(Default)]
pub(super) struct ConnectDrain {
    pub saved: Option<blora_catalog::SavedProvider>,
    pub changed: bool,
}

pub(super) fn poll_device_code(
    dialog: &mut view::AddProviderDialog,
    localized: bool,
    daemon: Option<&crate::daemon_client::DaemonClient>,
) {
    let Some(device) = dialog.device_code.clone() else {
        return;
    };
    match blora_crewrouter::poll_device_code(&dialog.custom_base, &device) {
        Ok(blora_crewrouter::DevicePoll::Pending) => {
            dialog.error = Some(if localized {
                "等待浏览器授权…".into()
            } else {
                "Authorization pending…".into()
            });
        }
        Ok(blora_crewrouter::DevicePoll::SlowDown) => {
            dialog.error = Some(if localized {
                "请求过快，请稍候再按 Enter。".into()
            } else {
                "Please wait before polling again.".into()
            });
        }
        Ok(blora_crewrouter::DevicePoll::Authorized(credential)) => {
            let connection = blora_crewrouter::Connection {
                base_url: dialog.custom_base.clone(),
                api_key: String::new(),
                key_id: None,
                oauth: Some(credential),
            };
            let connector =
                enroll_after_authorization(&dialog.custom_base, connection.oauth.as_ref().unwrap());
            match blora_crewrouter::save_connection(&connection) {
                Ok(()) => {
                    let mut message = if localized {
                        "CrewRouter 登录成功，模型调用已启用。".to_owned()
                    } else {
                        "OAuth authorization saved.".to_owned()
                    };
                    match connector {
                        Some(Ok(enrollment)) => {
                            match crate::connect_wizard::import_enrollment(
                                daemon,
                                &connection.base_url,
                                &enrollment,
                            ) {
                                Ok(detail) => {
                                    message.push(' ');
                                    message.push_str(&detail);
                                }
                                Err(error) => {
                                    message =
                                        format!("模型登录已保存，但远程连接未能建立：{error}");
                                }
                            }
                        }
                        Some(Err(error)) => {
                            message = format!("模型登录已保存，但远程连接注册失败：{error}");
                        }
                        None => {}
                    }
                    dialog.oauth_waiting = false;
                    dialog.device_code = None;
                    dialog.auth_mode = view::CrewAuthMode::Choose;
                    dialog.error = Some(message);
                }
                Err(error) => dialog.error = Some(error.to_string()),
            }
        }
        Err(error) => {
            dialog.error = Some(if localized {
                format!("OAuth 轮询失败：{error}")
            } else {
                error.to_string()
            });
        }
    }
}

pub(super) enum AddAdvance {
    Stay,
    Saved(blora_catalog::SavedProvider),
    Fail(String),
}

pub(super) struct PointerContext<'a> {
    pub dialog: &'a mut Option<view::AddProviderDialog>,
    pub provider_override: &'a mut String,
    pub model_override: &'a mut String,
    pub provider_dialog: &'a mut Option<view::ProviderDialog>,
    pub logged_in: bool,
    pub runtime: Option<&'a Runtime>,
    pub session_id: Option<&'a SessionId>,
    pub workspace: Option<&'a str>,
    pub status: &'a mut String,
}

pub(super) fn dispatch_pointer(hit: Option<&view::Hit>, context: PointerContext<'_>) -> bool {
    match hit {
        Some(view::Hit::AddProviderRow(index)) => {
            if let Some(dialog) = context.dialog.as_mut()
                && let Some(result) = submit_catalog_row(dialog, *index)
            {
                match result {
                    AddAdvance::Stay => {}
                    AddAdvance::Saved(saved) => {
                        *context.status = accept_saved_provider(
                            saved,
                            context.provider_override,
                            context.model_override,
                            context.provider_dialog,
                            context.logged_in,
                            context.runtime,
                            context.session_id,
                            context.workspace,
                        );
                        *context.dialog = None;
                    }
                    AddAdvance::Fail(error) => dialog.error = Some(error),
                }
            }
            true
        }
        Some(view::Hit::AddProviderFormat(delta)) => {
            if let Some(dialog) = context.dialog.as_mut()
                && cycle_review_format(dialog, *delta)
            {
                refresh_add_preview(dialog);
            }
            true
        }
        _ => false,
    }
}

pub(super) enum KeyOutcome {
    Stay,
    Close,
    OpenBrowser(String),
    Saved(blora_catalog::SavedProvider),
}

pub(super) fn handle_action<'scope>(
    dialog: &mut view::AddProviderDialog,
    oauth: &mut OAuthPoll,
    connect: &mut ConnectPoll,
    daemon: Option<&crate::daemon_client::DaemonClient>,
    action: view::AddProviderAction,
    scope: &'scope std::thread::Scope<'scope, '_>,
) -> KeyOutcome {
    use crossterm::event::KeyCode;
    use view::{AddProviderAction, AddProviderStep, CrewAuthMode};

    let crew_auth = dialog.custom_id == "crewrouter" && dialog.step == AddProviderStep::ApiKey;
    match action {
        AddProviderAction::Next => {
            handle_key(dialog, oauth, connect, daemon, KeyCode::Enter, scope)
        }
        AddProviderAction::Back => handle_key(dialog, oauth, connect, daemon, KeyCode::Esc, scope),
        AddProviderAction::ChooseApiKey => {
            if crew_auth {
                oauth.cancel(dialog);
                connect.cancel(dialog);
                dialog.oauth_waiting = false;
                dialog.device_code = None;
                select_api_key_auth(dialog);
            }
            KeyOutcome::Stay
        }
        AddProviderAction::ChooseOAuth => {
            if crew_auth {
                oauth.cancel(dialog);
                connect.cancel(dialog);
                dialog.auth_mode = CrewAuthMode::Choose;
                return handle_key(dialog, oauth, connect, daemon, KeyCode::Enter, scope);
            }
            KeyOutcome::Stay
        }
    }
}

pub(super) fn handle_key<'scope>(
    dialog: &mut view::AddProviderDialog,
    oauth: &mut OAuthPoll,
    connect: &mut ConnectPoll,
    daemon: Option<&crate::daemon_client::DaemonClient>,
    key: crossterm::event::KeyCode,
    scope: &'scope std::thread::Scope<'scope, '_>,
) -> KeyOutcome {
    use crossterm::event::KeyCode;
    use view::{AddProviderStep, CrewAuthMode};

    let crew = dialog.custom_id == "crewrouter";
    let crew_auth = crew && dialog.step == AddProviderStep::ApiKey;
    match key {
        KeyCode::Esc => {
            oauth.cancel(dialog);
            connect.cancel(dialog);
            if crew && dialog.auth_mode == CrewAuthMode::OAuthDevice && dialog.oauth_waiting {
                dialog.oauth_waiting = false;
                dialog.device_code = None;
                dialog.auth_mode = CrewAuthMode::Choose;
                dialog.error = Some("OAuth device authorization cancelled.".into());
            } else if back_action(dialog) == AddProviderBackAction::Close {
                return KeyOutcome::Close;
            }
        }
        KeyCode::Up | KeyCode::Down if dialog.step == AddProviderStep::Catalog => {
            dialog.move_catalog_selection(key == KeyCode::Down);
        }
        KeyCode::Left | KeyCode::Right => {
            if cycle_review_format(dialog, if key == KeyCode::Right { 1 } else { -1 }) {
                refresh_add_preview(dialog);
            }
        }
        KeyCode::Tab if crew_auth => {
            oauth.cancel(dialog);
            connect.cancel(dialog);
            if dialog.auth_mode == CrewAuthMode::ApiKey {
                dialog.auth_mode = CrewAuthMode::Choose;
                dialog.error = None;
            } else {
                select_api_key_auth(dialog);
            }
        }
        KeyCode::Enter if crew_auth && dialog.auth_mode == CrewAuthMode::ApiKey => {
            if dialog.loading {
                return KeyOutcome::Stay;
            }
            if dialog.api_key.trim().is_empty() {
                dialog.error = Some("API Key 不能为空。".into());
            } else {
                connect.start(dialog, scope);
            }
        }
        KeyCode::Enter
            if crew_auth
                && dialog.auth_mode == CrewAuthMode::OAuthDevice
                && dialog.device_code.is_some()
                && !dialog.oauth_waiting =>
        {
            poll_device_code(dialog, false, daemon);
        }
        KeyCode::Enter if crew_auth && dialog.auth_mode == CrewAuthMode::Choose => {
            if dialog.loading {
                return KeyOutcome::Stay;
            }
            dialog.auth_mode = CrewAuthMode::OAuthDevice;
            oauth.start(dialog, scope);
        }
        KeyCode::Enter => match advance_add_provider(dialog) {
            AddAdvance::Stay => {}
            AddAdvance::Saved(saved) => return KeyOutcome::Saved(saved),
            AddAdvance::Fail(error) => dialog.error = Some(error),
        },
        KeyCode::Backspace => {
            if !edit_crewrouter_api_key(dialog, None) {
                backspace_text(dialog);
            }
        }
        KeyCode::Char(character) => {
            if !edit_crewrouter_api_key(dialog, Some(character)) {
                edit_text(dialog, character);
            }
        }
        _ => {}
    }
    KeyOutcome::Stay
}

pub(super) fn submit_catalog_row(
    dialog: &mut view::AddProviderDialog,
    row: usize,
) -> Option<AddAdvance> {
    if dialog.step != view::AddProviderStep::Catalog {
        return None;
    }
    dialog.select_catalog_row(row);
    Some(advance_add_provider(dialog))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum AddProviderBackAction {
    Close,
    Stay,
}

pub(super) fn back_action(dialog: &mut view::AddProviderDialog) -> AddProviderBackAction {
    dialog.oauth_waiting = false;
    dialog.device_code = None;
    dialog.auth_mode = view::CrewAuthMode::Choose;
    dialog.error = None;
    match dialog.step {
        view::AddProviderStep::Catalog => AddProviderBackAction::Close,
        view::AddProviderStep::CustomId if dialog.custom_id == "crewrouter" => {
            AddProviderBackAction::Close
        }
        view::AddProviderStep::CustomId => {
            dialog.step = view::AddProviderStep::Catalog;
            AddProviderBackAction::Stay
        }
        view::AddProviderStep::CustomBase => {
            dialog.step = if dialog.custom_id == "crewrouter" {
                return AddProviderBackAction::Close;
            } else if dialog.is_custom() {
                view::AddProviderStep::CustomId
            } else {
                view::AddProviderStep::Catalog
            };
            AddProviderBackAction::Stay
        }
        view::AddProviderStep::ApiKey if dialog.custom_id == "crewrouter" => {
            dialog.api_key.clear();
            dialog.step = view::AddProviderStep::CustomBase;
            AddProviderBackAction::Stay
        }
        view::AddProviderStep::ApiKey => {
            dialog.step = if dialog.needs_base_step() {
                view::AddProviderStep::CustomBase
            } else {
                view::AddProviderStep::Catalog
            };
            AddProviderBackAction::Stay
        }
        view::AddProviderStep::Review => {
            dialog.step = view::AddProviderStep::ApiKey;
            AddProviderBackAction::Stay
        }
    }
}

pub(super) fn add_step_buffer(dialog: &mut view::AddProviderDialog) -> &mut String {
    match dialog.step {
        view::AddProviderStep::Catalog => &mut dialog.filter,
        view::AddProviderStep::CustomId => &mut dialog.custom_id,
        view::AddProviderStep::CustomBase => &mut dialog.custom_base,
        view::AddProviderStep::ApiKey => &mut dialog.api_key,
        view::AddProviderStep::Review => &mut dialog.custom_id,
    }
}

pub(super) fn edit_text(dialog: &mut view::AddProviderDialog, character: char) -> bool {
    match dialog.step {
        view::AddProviderStep::Catalog => dialog.append_catalog_filter(character),
        view::AddProviderStep::CustomId
        | view::AddProviderStep::CustomBase
        | view::AddProviderStep::ApiKey => add_step_buffer(dialog).push(character),
        view::AddProviderStep::Review => return false,
    }
    true
}

pub(super) fn backspace_text(dialog: &mut view::AddProviderDialog) -> bool {
    match dialog.step {
        view::AddProviderStep::Catalog => dialog.backspace_catalog_filter(),
        view::AddProviderStep::CustomId
        | view::AddProviderStep::CustomBase
        | view::AddProviderStep::ApiKey => {
            add_step_buffer(dialog).pop();
        }
        view::AddProviderStep::Review => return false,
    }
    true
}

pub(super) fn paste_text(dialog: &mut view::AddProviderDialog, text: &str) -> bool {
    if dialog.minimized || dialog.step == view::AddProviderStep::Review {
        return false;
    }
    let cleaned = if dialog.step == view::AddProviderStep::Catalog {
        text.trim_end_matches(['\r', '\n'])
    } else {
        text.trim()
    };
    add_step_buffer(dialog).push_str(cleaned);
    if dialog.step == view::AddProviderStep::Catalog {
        dialog.clamp_catalog_selected();
    }
    true
}

pub(super) fn edit_crewrouter_api_key(
    dialog: &mut view::AddProviderDialog,
    character: Option<char>,
) -> bool {
    if dialog.custom_id != "crewrouter"
        || dialog.step != view::AddProviderStep::ApiKey
        || dialog.auth_mode != view::CrewAuthMode::ApiKey
    {
        return false;
    }
    if let Some(character) = character {
        dialog.api_key.push(character);
    } else {
        dialog.api_key.pop();
    }
    true
}

pub(super) fn select_api_key_auth(dialog: &mut view::AddProviderDialog) -> bool {
    if dialog.custom_id != "crewrouter" || dialog.step != view::AddProviderStep::ApiKey {
        return false;
    }
    dialog.auth_mode = view::CrewAuthMode::ApiKey;
    dialog.device_code = None;
    dialog.oauth_waiting = false;
    dialog.api_key.clear();
    dialog.error = Some("API Key 方式已选。输入完整 Key 后按 Enter 验证并保存。".into());
    true
}

pub(super) fn cycle_format(
    current: blora_catalog::MessageFormat,
    delta: i8,
) -> blora_catalog::MessageFormat {
    let all = blora_catalog::MessageFormat::ALL;
    let idx = all.iter().position(|item| *item == current).unwrap_or(0) as i8;
    let next = (idx + delta).rem_euclid(all.len() as i8) as usize;
    all[next]
}

pub(super) fn cycle_review_format(dialog: &mut view::AddProviderDialog, delta: i8) -> bool {
    if dialog.step != view::AddProviderStep::Review {
        return false;
    }
    dialog.format = cycle_format(dialog.format, delta);
    true
}

pub(super) fn accept_saved_provider(
    saved: blora_catalog::SavedProvider,
    provider_override: &mut String,
    model_override: &mut String,
    provider_dialog: &mut Option<view::ProviderDialog>,
    logged_in: bool,
    runtime: Option<&Runtime>,
    session_id: Option<&SessionId>,
    workspace: Option<&str>,
) -> String {
    *provider_override = saved.id.clone();
    if let Some(model) = saved.models.first() {
        *model_override = if saved.id == "crewrouter" {
            "auto".to_owned()
        } else {
            model.id.clone()
        };
    }
    if let (Some(runtime), Some(session_id)) = (runtime, session_id) {
        let _ = runtime.set_session_routing(
            session_id,
            provider_override.clone(),
            model_override.clone(),
        );
    }
    if let (Some(runtime), Some(workspace)) = (runtime, workspace)
        && !provider_override.trim().is_empty()
        && !model_override.trim().is_empty()
    {
        let _ = runtime.set_tui_workspace_default(
            workspace,
            provider_override.trim(),
            model_override.trim(),
        );
    }
    let chrome = provider_dialog
        .as_ref()
        .map(|dialog| (dialog.fullscreen, dialog.minimized));
    let mut updated = open_provider_dialog(provider_override, model_override, logged_in);
    if let Some((fullscreen, minimized)) = chrome {
        updated.fullscreen = fullscreen;
        updated.minimized = minimized;
    }
    *provider_dialog = Some(updated);
    format!(
        "已添加供应商 {}（{} 个模型）",
        saved.name,
        saved.models.len()
    )
}

fn advance_add_provider(dialog: &mut view::AddProviderDialog) -> AddAdvance {
    dialog.error = None;
    match dialog.step {
        view::AddProviderStep::Catalog if dialog.custom_id.eq_ignore_ascii_case("crewrouter") => {
            dialog.step = view::AddProviderStep::CustomId;
            AddAdvance::Stay
        }
        view::AddProviderStep::Catalog => {
            if dialog.is_custom() {
                dialog.step = view::AddProviderStep::CustomId;
                AddAdvance::Stay
            } else if let Some(entry) = dialog.catalog_entry().cloned() {
                dialog.format = entry.format();
                dialog.custom_id = entry.id.clone();
                if let Some(api) = entry.api.clone().filter(|api| !api.trim().is_empty()) {
                    dialog.custom_base = api;
                } else {
                    dialog.custom_base.clear();
                }
                dialog.step = if dialog.needs_base_step() {
                    view::AddProviderStep::CustomBase
                } else {
                    view::AddProviderStep::ApiKey
                };
                AddAdvance::Stay
            } else {
                AddAdvance::Fail("目录为空，可选手动添加".to_owned())
            }
        }
        view::AddProviderStep::CustomId if dialog.custom_id.eq_ignore_ascii_case("crewrouter") => {
            dialog.step = view::AddProviderStep::CustomBase;
            AddAdvance::Stay
        }
        view::AddProviderStep::CustomId => {
            let id = dialog.custom_id.trim().to_ascii_lowercase();
            if !id
                .chars()
                .all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '_')
                || id.is_empty()
            {
                return AddAdvance::Fail("id 只能用小写字母、数字、连字符或下划线".to_owned());
            }
            dialog.custom_id = id;
            dialog.step = view::AddProviderStep::CustomBase;
            AddAdvance::Stay
        }
        view::AddProviderStep::CustomBase => {
            let base = dialog.custom_base.trim();
            if dialog.custom_id.eq_ignore_ascii_case("crewrouter") {
                let normalized = crewrouter::normalize_base_input(base);
                match blora_crewrouter::normalize_base_url(&normalized) {
                    Ok(value) => dialog.custom_base = value,
                    Err(error) => return AddAdvance::Fail(error.to_string()),
                }
                dialog.step = view::AddProviderStep::ApiKey;
                return AddAdvance::Stay;
            }
            if base.is_empty() {
                return AddAdvance::Fail("需要 API 基址".to_owned());
            }
            if !(base.starts_with("https://") || base.starts_with("http://")) {
                return AddAdvance::Fail("基址需要以 http:// 或 https:// 开头".to_owned());
            }
            dialog.custom_base = base.trim_end_matches('/').to_owned();
            dialog.step = view::AddProviderStep::ApiKey;
            AddAdvance::Stay
        }
        view::AddProviderStep::ApiKey => {
            if dialog.api_key.trim().is_empty() {
                return AddAdvance::Fail("需要 API key".to_owned());
            }
            dialog.step = view::AddProviderStep::Review;
            refresh_add_preview(dialog);
            AddAdvance::Stay
        }
        view::AddProviderStep::Review => finish_add_provider(dialog),
    }
}

pub(super) fn add_provider_draft(
    dialog: &view::AddProviderDialog,
) -> std::result::Result<(String, String, blora_catalog::CatalogEntry, String), String> {
    let (id, name, entry) = if dialog.is_custom() {
        let id = dialog.custom_id.trim().to_owned();
        if id.is_empty() {
            return Err("未填写供应商 id".to_owned());
        }
        (
            id.clone(),
            id.clone(),
            blora_catalog::CatalogEntry {
                id: id.clone(),
                name: id,
                api: Some(dialog.custom_base.clone()),
                env: Vec::new(),
                npm: None,
                models: Vec::new(),
            },
        )
    } else if let Some(entry) = dialog.catalog_entry().cloned() {
        (entry.id.clone(), entry.name.clone(), entry)
    } else {
        return Err("未选择供应商".to_owned());
    };
    let mut base = dialog.custom_base.trim().trim_end_matches('/').to_owned();
    if matches!(
        dialog.format,
        blora_catalog::MessageFormat::Openai | blora_catalog::MessageFormat::Responses
    ) {
        if let Some(with_v1) = blora_catalog::openai_base_candidates(&base)
            .into_iter()
            .find(|candidate| candidate.ends_with("/v1"))
        {
            if !base.ends_with("/v1") {
                base = with_v1;
            }
        }
    }
    Ok((id, name, entry, base))
}

pub(super) fn refresh_add_preview(dialog: &mut view::AddProviderDialog) {
    match add_provider_draft(dialog) {
        Ok((_, _, entry, base)) => {
            dialog.resolved_base = base.clone();
            match blora_catalog::resolve_models(&entry, dialog.format, &dialog.api_key, &base) {
                Ok(models) => {
                    dialog.preview_models = models;
                    if dialog.preview_models.is_empty() {
                        dialog.error =
                            Some("没有列出模型。可按 ←→ 切换格式，或返回修改基址。".to_owned());
                    } else {
                        dialog.error = None;
                    }
                }
                Err(err) => {
                    dialog.preview_models.clear();
                    dialog.error = Some(format!("拉取模型失败：{err}"));
                }
            }
        }
        Err(err) => {
            dialog.preview_models.clear();
            dialog.error = Some(err);
        }
    }
}

pub(super) fn finish_add_provider(dialog: &view::AddProviderDialog) -> AddAdvance {
    if dialog.custom_id.eq_ignore_ascii_case("crewrouter") {
        let existing = blora_crewrouter::load_connection().ok().flatten();
        if dialog.api_key.trim().is_empty()
            && existing.is_some()
            && (dialog.custom_base.trim().is_empty()
                || existing.as_ref().is_some_and(|connection| {
                    connection.base_url == dialog.custom_base.trim().trim_end_matches('/')
                }))
        {
            let connection = existing.unwrap();
            let _ = crewrouter::connect(&connection.base_url, "");
            let models = blora_crewrouter::Client::new(connection.clone())
                .model_library()
                .unwrap_or_default();
            return AddAdvance::Saved(blora_catalog::SavedProvider {
                id: "crewrouter".into(),
                name: "CrewRouter".into(),
                api_key: String::new(),
                base_url: connection.base_url,
                format: blora_catalog::MessageFormat::Openai,
                models: vec![blora_catalog::CatalogModel {
                    id: "auto".into(),
                    name: format!("已连接 · {} 个可用模型", models.len()),
                    context: None,
                }],
            });
        }
        return match crewrouter::connect(&dialog.custom_base, &dialog.api_key) {
            crewrouter::ConnectResult::Connected { model_count } => {
                AddAdvance::Saved(blora_catalog::SavedProvider {
                    id: "crewrouter".into(),
                    name: "CrewRouter".into(),
                    api_key: String::new(),
                    base_url: dialog.custom_base.clone(),
                    format: blora_catalog::MessageFormat::Openai,
                    models: vec![blora_catalog::CatalogModel {
                        id: "auto".into(),
                        name: format!("已连接 · {model_count} 个可用模型"),
                        context: None,
                    }],
                })
            }
            crewrouter::ConnectResult::Failed(error) => AddAdvance::Fail(error),
        };
    }
    let (id, name, mut entry, base) = match add_provider_draft(dialog) {
        Ok(draft) => draft,
        Err(err) => return AddAdvance::Fail(err),
    };
    let models = if dialog.preview_models.is_empty() {
        match blora_catalog::resolve_models(&entry, dialog.format, &dialog.api_key, &base) {
            Ok(models) => models,
            Err(err) => return AddAdvance::Fail(format!("拉取模型失败：{err}")),
        }
    } else {
        dialog.preview_models.clone()
    };
    if models.is_empty()
        && matches!(
            dialog.format,
            blora_catalog::MessageFormat::Openai | blora_catalog::MessageFormat::Responses
        )
    {
        return AddAdvance::Fail(
            "没有可保存的模型。请确认基址（通常以 /v1 结尾）和密钥。".to_owned(),
        );
    }
    entry.models = models.clone();
    let saved = blora_catalog::SavedProvider {
        id,
        name,
        api_key: dialog.api_key.clone(),
        base_url: base,
        format: dialog.format,
        models,
    };
    if let Err(err) = blora_catalog::save_provider(saved.clone()) {
        return AddAdvance::Fail(err.to_string());
    }
    AddAdvance::Saved(saved)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wizard_key_keeps_pending_oauth_cancellation_in_the_auth_step() {
        use crossterm::event::KeyCode;
        let mut dialog = open_crewrouter_setup_dialog();
        dialog.step = view::AddProviderStep::ApiKey;
        dialog.auth_mode = view::CrewAuthMode::OAuthDevice;
        dialog.oauth_waiting = true;
        let token = std::sync::Arc::new(AtomicBool::new(false));
        dialog.cancel_token = Some(token.clone());
        let mut oauth = OAuthPoll::default();
        let mut connect = ConnectPoll::default();
        std::thread::scope(|scope| {
            assert!(matches!(
                handle_key(
                    &mut dialog,
                    &mut oauth,
                    &mut connect,
                    None,
                    KeyCode::Esc,
                    scope
                ),
                KeyOutcome::Stay
            ));
            assert!(token.load(Ordering::Relaxed));
            assert_eq!(dialog.step, view::AddProviderStep::ApiKey);
            assert_eq!(dialog.auth_mode, view::CrewAuthMode::Choose);
            assert!(!dialog.oauth_waiting);
            assert!(matches!(
                handle_key(
                    &mut dialog,
                    &mut oauth,
                    &mut connect,
                    None,
                    KeyCode::Tab,
                    scope
                ),
                KeyOutcome::Stay
            ));
            assert_eq!(dialog.auth_mode, view::CrewAuthMode::ApiKey);
            assert!(matches!(
                handle_key(
                    &mut dialog,
                    &mut oauth,
                    &mut connect,
                    None,
                    KeyCode::Enter,
                    scope
                ),
                KeyOutcome::Stay
            ));
            assert_eq!(dialog.error.as_deref(), Some("API Key 不能为空。"));
        });
    }

    #[test]
    fn oauth_cancel_invalidates_only_an_active_worker() {
        let mut dialog = open_add_provider_dialog();
        let token = std::sync::Arc::new(AtomicBool::new(false));
        dialog.cancel_token = Some(token.clone());
        let mut poll = OAuthPoll::default();

        assert!(poll.cancel(&mut dialog));
        assert!(token.load(Ordering::Relaxed));
        assert!(dialog.cancel_token.is_none());
        assert_eq!(poll.generation, 1);
        assert!(!poll.cancel(&mut dialog));
        assert_eq!(poll.generation, 1);
    }

    #[test]
    fn stale_oauth_result_does_not_mutate_the_current_dialog() {
        let mut poll = OAuthPoll {
            generation: 2,
            ..Default::default()
        };
        let mut dialog = open_add_provider_dialog();
        dialog.oauth_waiting = true;
        dialog.error = Some("current request".to_owned());
        poll.sender
            .send((1, OAuthUpdate::Failed("stale".into())))
            .unwrap();

        assert!(poll.drain(Some(&mut dialog), None).connection.is_none());
        assert!(dialog.oauth_waiting);
        assert_eq!(dialog.error.as_deref(), Some("current request"));
    }

    fn catalog_entry(id: &str) -> blora_catalog::CatalogEntry {
        blora_catalog::CatalogEntry {
            id: id.to_owned(),
            name: id.to_owned(),
            api: None,
            env: Vec::new(),
            npm: None,
            models: Vec::new(),
        }
    }

    #[test]
    fn catalog_result_updates_loading_error_and_selection() {
        let mut dialog = open_add_provider_dialog();
        dialog.selected = 10;
        dialog.loading = true;
        apply_catalog_result(
            Some(&mut dialog),
            vec![catalog_entry("provider")],
            Some("offline".to_owned()),
        );
        assert_eq!(dialog.catalog.len(), 1);
        assert_eq!(dialog.selected, 1);
        assert_eq!(dialog.error.as_deref(), Some("offline"));
        assert!(!dialog.loading);

        dialog.loading = true;
        apply_catalog_result(Some(&mut dialog), vec![catalog_entry("fresh")], None);
        assert_eq!(dialog.catalog[0].id, "fresh");
        assert_eq!(dialog.error, None);
        assert!(!dialog.loading);

        apply_catalog_result(None, vec![catalog_entry("ignored")], None);
        assert_eq!(dialog.catalog.len(), 1);
    }

    #[test]
    fn catalog_row_submit_selects_and_advances_only_from_catalog_step() {
        let mut dialog = open_add_provider_dialog();
        dialog.catalog = vec![catalog_entry("provider")];
        dialog.selected = 0;
        assert!(matches!(
            submit_catalog_row(&mut dialog, 1),
            Some(AddAdvance::Stay)
        ));
        assert_eq!(dialog.selected, 1);
        assert_eq!(dialog.step, view::AddProviderStep::CustomBase);

        assert!(submit_catalog_row(&mut dialog, 0).is_none());
        assert_eq!(dialog.selected, 1);
        assert_eq!(dialog.step, view::AddProviderStep::CustomBase);
    }

    #[test]
    fn pointer_dispatch_consumes_add_provider_hits_and_preserves_other_hits() {
        let runtime = Runtime::new(blora_storage::SqliteStore::open_in_memory().unwrap());
        let mut dialog = Some(open_add_provider_dialog());
        dialog.as_mut().unwrap().step = view::AddProviderStep::Review;
        let mut provider_override = String::new();
        let mut model_override = String::new();
        let mut provider_dialog = None;
        let mut status = String::new();
        macro_rules! context {
            () => {
                PointerContext {
                    dialog: &mut dialog,
                    provider_override: &mut provider_override,
                    model_override: &mut model_override,
                    provider_dialog: &mut provider_dialog,
                    logged_in: false,
                    runtime: Some(&runtime),
                    session_id: None,
                    workspace: None,
                    status: &mut status,
                }
            };
        }
        assert!(!dispatch_pointer(Some(&view::Hit::Notice), context!()));
        assert!(dispatch_pointer(
            Some(&view::Hit::AddProviderFormat(1)),
            context!()
        ));
        assert_eq!(
            dialog.as_ref().unwrap().format,
            blora_catalog::MessageFormat::Anthropic
        );
        assert!(dispatch_pointer(
            Some(&view::Hit::AddProviderRow(0)),
            context!()
        ));
        assert_eq!(dialog.as_ref().unwrap().step, view::AddProviderStep::Review);
    }

    #[test]
    fn review_format_cycle_is_gated_and_wraps_in_both_directions() {
        let mut dialog = open_add_provider_dialog();
        let initial = dialog.format;
        assert!(!cycle_review_format(&mut dialog, 1));
        assert_eq!(dialog.format, initial);

        dialog.step = view::AddProviderStep::Review;
        assert!(cycle_review_format(&mut dialog, -1));
        assert_eq!(dialog.format, cycle_format(initial, -1));
        assert!(cycle_review_format(&mut dialog, 1));
        assert_eq!(dialog.format, initial);
    }

    #[test]
    fn text_editing_routes_to_the_active_field_and_respects_api_key_gate() {
        let mut dialog = open_add_provider_dialog();
        assert!(edit_text(&mut dialog, 'x'));
        assert_eq!(dialog.filter, "x");
        assert!(backspace_text(&mut dialog));
        assert!(dialog.filter.is_empty());

        for step in [
            view::AddProviderStep::CustomId,
            view::AddProviderStep::CustomBase,
            view::AddProviderStep::ApiKey,
        ] {
            dialog.step = step;
            assert!(edit_text(&mut dialog, 'v'));
            assert!(backspace_text(&mut dialog));
        }
        assert!(dialog.custom_id.is_empty());
        assert!(dialog.custom_base.is_empty());
        assert!(dialog.api_key.is_empty());

        dialog.step = view::AddProviderStep::Review;
        assert!(!edit_text(&mut dialog, 'x'));
        assert!(!backspace_text(&mut dialog));

        dialog.custom_id = "crewrouter".to_owned();
        dialog.step = view::AddProviderStep::ApiKey;
        dialog.auth_mode = view::CrewAuthMode::Choose;
        assert!(!edit_crewrouter_api_key(&mut dialog, Some('s')));
        dialog.auth_mode = view::CrewAuthMode::ApiKey;
        assert!(edit_crewrouter_api_key(&mut dialog, Some('s')));
        assert_eq!(dialog.api_key, "s");
        assert!(edit_crewrouter_api_key(&mut dialog, None));
        assert!(dialog.api_key.is_empty());
    }

    #[test]
    fn paste_routes_to_active_field_and_preserves_dialog_gates() {
        let mut dialog = open_add_provider_dialog();
        dialog.selected = usize::MAX;
        assert!(paste_text(&mut dialog, " provider\r\n"));
        assert_eq!(dialog.filter, " provider");
        assert_eq!(dialog.selected, dialog.catalog_len().saturating_sub(1));

        dialog.step = view::AddProviderStep::CustomBase;
        assert!(paste_text(&mut dialog, "https://example.test\n"));
        assert_eq!(dialog.custom_base, "https://example.test");

        dialog.step = view::AddProviderStep::Review;
        assert!(!paste_text(&mut dialog, "ignored"));
        dialog.step = view::AddProviderStep::ApiKey;
        dialog.minimized = true;
        assert!(!paste_text(&mut dialog, "ignored"));
        assert!(dialog.api_key.is_empty());
    }

    #[test]
    fn selecting_api_key_auth_clears_oauth_state_and_key_draft() {
        let mut dialog = open_crewrouter_setup_dialog();
        dialog.step = view::AddProviderStep::ApiKey;
        dialog.auth_mode = view::CrewAuthMode::OAuthDevice;
        dialog.oauth_waiting = true;
        dialog.device_code = Some(blora_crewrouter::DeviceCode {
            device_code: "device".to_owned(),
            user_code: "user".to_owned(),
            verification_uri: "https://example.test".to_owned(),
            verification_uri_complete: "https://example.test/user".to_owned(),
            expires_in: 60,
            interval: 5,
        });
        dialog.api_key = "old".to_owned();

        assert!(select_api_key_auth(&mut dialog));
        assert_eq!(dialog.auth_mode, view::CrewAuthMode::ApiKey);
        assert!(!dialog.oauth_waiting);
        assert!(dialog.device_code.is_none());
        assert!(dialog.api_key.is_empty());
        assert!(dialog.error.as_deref().unwrap().contains("API Key"));

        dialog.step = view::AddProviderStep::Review;
        assert!(!select_api_key_auth(&mut dialog));
    }

    #[test]
    fn back_action_returns_to_the_previous_wizard_step_and_clears_transient_auth() {
        let mut dialog = open_add_provider_dialog();
        dialog.oauth_waiting = true;
        dialog.device_code = Some(blora_crewrouter::DeviceCode {
            device_code: "device".to_owned(),
            user_code: "user".to_owned(),
            verification_uri: "https://example.test".to_owned(),
            verification_uri_complete: "https://example.test/user".to_owned(),
            expires_in: 60,
            interval: 5,
        });
        dialog.auth_mode = view::CrewAuthMode::OAuthDevice;
        dialog.error = Some("stale".to_owned());
        dialog.step = view::AddProviderStep::Review;
        assert_eq!(back_action(&mut dialog), AddProviderBackAction::Stay);
        assert_eq!(dialog.step, view::AddProviderStep::ApiKey);
        assert!(!dialog.oauth_waiting);
        assert!(dialog.device_code.is_none());
        assert_eq!(dialog.auth_mode, view::CrewAuthMode::Choose);
        assert!(dialog.error.is_none());

        dialog.step = view::AddProviderStep::ApiKey;
        dialog.custom_id = "custom".to_owned();
        dialog.custom_base = "https://api.example.test".to_owned();
        assert_eq!(back_action(&mut dialog), AddProviderBackAction::Stay);
        assert_eq!(dialog.step, view::AddProviderStep::CustomBase);
        assert_eq!(back_action(&mut dialog), AddProviderBackAction::Stay);
        assert_eq!(dialog.step, view::AddProviderStep::CustomId);
        assert_eq!(back_action(&mut dialog), AddProviderBackAction::Stay);
        assert_eq!(dialog.step, view::AddProviderStep::Catalog);
        assert_eq!(back_action(&mut dialog), AddProviderBackAction::Close);

        dialog.custom_id = "crewrouter".to_owned();
        dialog.step = view::AddProviderStep::ApiKey;
        dialog.api_key = "secret".to_owned();
        assert_eq!(back_action(&mut dialog), AddProviderBackAction::Stay);
        assert!(dialog.api_key.is_empty());
        assert_eq!(dialog.step, view::AddProviderStep::CustomBase);
        assert_eq!(back_action(&mut dialog), AddProviderBackAction::Close);
    }

    #[test]
    fn catalog_result_drain_updates_loading_only_when_a_result_arrives() {
        let mut load = CatalogLoad {
            loading: true,
            ..Default::default()
        };
        let mut dialog = open_add_provider_dialog();

        assert!(!load.drain(Some(&mut dialog)));
        assert!(load.loading());
        std::thread::scope(|scope| assert!(load.open(scope).loading));

        load.sender
            .send((vec![catalog_entry("fresh")], Some("offline".to_owned())))
            .unwrap();
        assert!(load.drain(Some(&mut dialog)));
        assert!(!load.loading());
        assert_eq!(dialog.catalog[0].id, "fresh");
        assert_eq!(dialog.error.as_deref(), Some("offline"));

        load.loading = true;
        load.sender
            .send((vec![catalog_entry("ignored")], None))
            .unwrap();
        assert!(load.drain(None));
        assert!(!load.loading());
        assert_eq!(dialog.catalog[0].id, "fresh");
    }
}

#[cfg(test)]
mod oauth_enrollment_tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::thread;

    fn credential(scope: &str) -> blora_crewrouter::OAuthCredential {
        blora_crewrouter::OAuthCredential {
            client_id: "blora-agent".into(),
            access_token: "crh_access".into(),
            refresh_token: Some("crh_refresh".into()),
            expires_at: Some(chrono::Utc::now().timestamp() + 900),
            scope: scope.into(),
            api_key_id: Some("1".into()),
        }
    }

    #[test]
    fn model_only_scope_skips_connector_enrollment() {
        assert!(
            enroll_after_authorization(
                "http://127.0.0.1:9",
                &credential("gateway:invoke console:read")
            )
            .is_none()
        );
    }

    #[test]
    fn connector_scope_enrolls_with_bearer_token() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let server = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = [0u8; 8192];
            let n = stream.read(&mut request).unwrap_or(0);
            let head = String::from_utf8_lossy(&request[..n]).to_ascii_lowercase();
            assert!(
                head.starts_with("post /api/user/connectors/enroll "),
                "{head}"
            );
            assert!(head.contains("authorization: bearer crh_access"), "{head}");
            let body = r#"{"connectorId":"conn_test","token":"crc_test","wsUrl":"ws://127.0.0.1:9/api/connectors/ws","replacedConnectorId":null}"#;
            write!(
                stream,
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            )
            .unwrap();
        });
        let enrollment =
            enroll_after_authorization(&base, &credential(blora_crewrouter::DEFAULT_SCOPE))
                .expect("connector scope enrolls")
                .expect("enrollment succeeds");
        server.join().unwrap();
        assert_eq!(enrollment.connector_id, "conn_test");
        assert_eq!(enrollment.token, "crc_test");
    }

    #[test]
    fn enrollment_failure_is_reported_without_blocking_model_login() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let server = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = [0u8; 4096];
            let _ = stream.read(&mut request);
            let body = r#"{"error":"insufficient_scope"}"#;
            write!(
                stream,
                "HTTP/1.1 403 Forbidden\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            )
            .unwrap();
        });
        let result =
            enroll_after_authorization(&base, &credential(blora_crewrouter::DEFAULT_SCOPE))
                .expect("connector scope attempts enrollment");
        server.join().unwrap();
        assert!(result.is_err());
    }
}
