// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Provider catalog choices and provider-dialog state transitions.

mod routing;
mod startup;
pub(crate) use routing::apply_crew_route;
pub(crate) use routing::prepare_crew_confirmation;
pub(crate) use startup::fallback_username;
pub(super) use startup::startup_passport;

use crate::right_panel;
use crate::view;
use blora_runtime::Runtime;
use blora_types::{Result, SessionId};
use crossterm::event::KeyCode;

#[derive(Debug, PartialEq, Eq)]
pub(super) enum KeyAction {
    Stay,
    Close,
    CancelConfirmation,
    Confirm,
    LoadLibrary,
    LoadModels { team: usize, provider: usize },
    CommitModel,
    CommitCrewModel,
    OpenCatalog,
    SetupCrew,
    Connect,
    Login,
}

#[derive(Debug, PartialEq, Eq)]
pub(super) enum PointerAction {
    Stay,
    LoadLibrary,
    LoadModels { team: usize, provider: usize },
    OpenCatalog,
    SetupCrew,
    Login,
    AwaitCrewConfirmation,
    ConfirmCrew,
    CancelCrew,
    CommitModel,
}

pub(super) struct PointerContext<'a, 'scope, 'env> {
    pub dialog: &'a mut Option<view::ProviderDialog>,
    pub add_dialog: &'a mut Option<view::AddProviderDialog>,
    pub connect_dialog: &'a mut Option<view::ConnectDialog>,
    pub daemon: Option<&'a crate::daemon_client::DaemonClient>,
    pub onboarding: &'a mut Option<crate::onboarding::Onboarding>,
    pub stack: &'a mut crate::dialogs::DialogStack,
    pub jobs: &'a mut crate::provider_jobs::ProviderJobs,
    pub scope: &'scope std::thread::Scope<'scope, 'env>,
    pub panel: &'a mut right_panel::RightPanel,
    pub provider: &'a mut String,
    pub model: &'a mut String,
    pub runtime: &'a Runtime,
    pub session_id: Option<&'a SessionId>,
    pub workspace: Option<&'a str>,
    pub status: &'a mut String,
}

pub(super) fn dispatch_pointer(
    hit: Option<&view::Hit>,
    context: PointerContext<'_, '_, '_>,
) -> bool {
    let Some(
        hit @ (view::Hit::ProviderRow(_)
        | view::Hit::ProviderModelRow(_)
        | view::Hit::CrewProviderRow(_)
        | view::Hit::CrewTeamRow(_)
        | view::Hit::CrewBack
        | view::Hit::ProviderConfirm
        | view::Hit::ProviderCancel),
    ) = hit
    else {
        return false;
    };
    let Some(dialog) = context.dialog.as_mut() else {
        return true;
    };
    match pointer_action(dialog, hit, true) {
        Some(PointerAction::OpenCatalog) => {
            context
                .stack
                .activate(crate::dialogs::DialogId::AddProvider);
            *context.add_dialog = Some(context.jobs.open_catalog(context.scope));
        }
        Some(PointerAction::SetupCrew) => {
            // The CrewRouter row is the connection center: not connected opens
            // the model+remote dialog instead of jumping straight to the wizard.
            context.stack.activate(crate::dialogs::DialogId::Connect);
            *context.connect_dialog =
                Some(crate::connect_wizard::open_connect_dialog(context.daemon));
        }
        Some(PointerAction::Login) => {
            context.stack.activate(crate::dialogs::DialogId::Onboarding);
            *context.onboarding = Some(crate::onboarding::Onboarding::new(true));
        }
        Some(PointerAction::LoadLibrary) => context.jobs.ensure_library(dialog, context.scope),
        Some(PointerAction::LoadModels { team, provider }) => {
            context
                .jobs
                .load_models(dialog, team, provider, context.scope);
        }
        Some(PointerAction::AwaitCrewConfirmation) => {
            *context.status = "CrewRouter 模型已选中，请确认更新队列".to_owned();
        }
        Some(PointerAction::ConfirmCrew) => {
            if let Some(message) = confirm_pending_route(
                context.dialog,
                context.runtime,
                context.session_id,
                context.provider,
                context.model,
                context.workspace,
            ) {
                *context.status = message;
            }
        }
        Some(PointerAction::CancelCrew) => {
            dialog.confirmation = None;
            *context.status = "已取消 CrewRouter 路由变更".to_owned();
        }
        Some(PointerAction::CommitModel) => {
            if let Some(message) = commit_owned_provider_dialog(
                context.panel,
                dialog,
                context.provider,
                context.model,
                context.runtime,
                context.session_id,
                context.workspace,
            ) {
                *context.dialog = None;
                *context.status = message;
            }
        }
        Some(PointerAction::Stay) | None => {}
    }
    true
}

pub(super) struct HoverTargets<'a, 'scope, 'env> {
    pub dialog: &'a mut Option<view::ProviderDialog>,
    pub add_dialog: &'a mut Option<view::AddProviderDialog>,
    pub jobs: &'a mut crate::provider_jobs::ProviderJobs,
    pub scope: &'scope std::thread::Scope<'scope, 'env>,
}

pub(super) fn dispatch_hover(hit: Option<&view::Hit>, targets: HoverTargets<'_, '_, '_>) {
    match hit {
        Some(
            hit @ (view::Hit::ProviderRow(_)
            | view::Hit::ProviderModelRow(_)
            | view::Hit::CrewProviderRow(_)
            | view::Hit::CrewTeamRow(_)),
        ) if targets.dialog.is_some() => {
            let Some(dialog) = targets.dialog.as_mut() else {
                return;
            };
            if pointer_action(dialog, hit, false) == Some(PointerAction::LoadLibrary) {
                targets.jobs.ensure_library(dialog, targets.scope);
            }
        }
        Some(view::Hit::AddProviderRow(index)) => {
            if let Some(dialog) = targets.add_dialog.as_mut()
                && dialog.step == view::AddProviderStep::Catalog
            {
                dialog.select_catalog_row(*index);
            }
        }
        _ => {}
    }
}

pub(super) fn pointer_action(
    dialog: &mut view::ProviderDialog,
    hit: &view::Hit,
    click: bool,
) -> Option<PointerAction> {
    use view::Hit;
    let action = match *hit {
        Hit::ProviderRow(index) => {
            if !dialog.select_provider(index) {
                PointerAction::Stay
            } else if click && dialog.is_add() {
                PointerAction::OpenCatalog
            } else if click && dialog.current().is_some_and(|option| !option.available) {
                if dialog.is_crewrouter() {
                    PointerAction::SetupCrew
                } else {
                    PointerAction::Login
                }
            } else if dialog.is_crewrouter() {
                dialog.crew_nav = view::CrewNav::Teams;
                if dialog.crew_library.is_some() {
                    PointerAction::Stay
                } else {
                    PointerAction::LoadLibrary
                }
            } else if click {
                dialog.show_models();
                PointerAction::Stay
            } else {
                dialog.show_providers();
                PointerAction::Stay
            }
        }
        Hit::ProviderModelRow(index) => {
            if click {
                if dialog.is_crewrouter() {
                    let unavailable = dialog
                        .filtered_crew_models()
                        .nth(index)
                        .is_some_and(|model| !model.provider_enabled || model.is_hidden);
                    if unavailable {
                        dialog.error = Some("该模型已停用或隐藏，无法切换".to_owned());
                        return Some(PointerAction::Stay);
                    }
                    if !dialog.select_crew_model(index) {
                        return Some(PointerAction::Stay);
                    }
                    dialog.model_selected = index;
                    dialog.set_models_pane();
                    PointerAction::AwaitCrewConfirmation
                } else {
                    dialog.select_model(index);
                    PointerAction::CommitModel
                }
            } else if dialog.is_crewrouter() {
                dialog.select_crew_model(index);
                PointerAction::Stay
            } else {
                dialog.select_model(index);
                PointerAction::Stay
            }
        }
        Hit::CrewBack => {
            if click && dialog.is_crewrouter() {
                crew_back_action(dialog);
                dialog.error = None;
            }
            PointerAction::Stay
        }
        Hit::ProviderConfirm => {
            if click && dialog.confirmation.is_some() {
                PointerAction::ConfirmCrew
            } else {
                PointerAction::Stay
            }
        }
        Hit::ProviderCancel => {
            if click && dialog.confirmation.is_some() {
                PointerAction::CancelCrew
            } else {
                PointerAction::Stay
            }
        }
        Hit::CrewTeamRow(index) => {
            if !dialog.select_crew_team(index) {
                return Some(PointerAction::Stay);
            }
            if click {
                let has_providers = dialog
                    .crew_library
                    .as_ref()
                    .and_then(|library| library.teams.get(index))
                    .is_some_and(|team| !team.providers.is_empty());
                if has_providers {
                    dialog.crew_nav = view::CrewNav::Providers;
                }
            }
            PointerAction::Stay
        }
        Hit::CrewProviderRow(index) => {
            if !dialog.select_crew_provider(index) {
                return Some(PointerAction::Stay);
            }
            if !click {
                return Some(PointerAction::Stay);
            }
            let team = dialog.crew_team_selected;
            let Some(provider) = dialog
                .crew_library
                .as_ref()
                .and_then(|library| library.teams.get(team))
                .and_then(|team| team.providers.get(index))
            else {
                return Some(PointerAction::Stay);
            };
            if !provider.enabled || provider.hidden || provider.visible_model_count == 0 {
                dialog.error = Some("该供应商已禁用或没有可用模型，无法选择".to_owned());
                return Some(PointerAction::Stay);
            }
            dialog.crew_nav = view::CrewNav::Models;
            dialog.crew_model_selected = 0;
            if provider.models_loaded {
                PointerAction::Stay
            } else {
                PointerAction::LoadModels {
                    team,
                    provider: index,
                }
            }
        }
        _ => return None,
    };
    Some(action)
}

pub(super) fn key_action(dialog: &mut view::ProviderDialog, key: KeyCode) -> KeyAction {
    if key == KeyCode::Esc {
        return match escape_action(dialog) {
            ProviderEscapeAction::CancelConfirmation => KeyAction::CancelConfirmation,
            ProviderEscapeAction::Close => KeyAction::Close,
            ProviderEscapeAction::Navigation => KeyAction::Stay,
        };
    }
    if dialog.confirmation.is_some() {
        return if key == KeyCode::Enter {
            KeyAction::Confirm
        } else {
            KeyAction::Stay
        };
    }
    let crew = dialog.is_crewrouter();
    let filtering = crew && dialog.crew_nav == view::CrewNav::Models;
    match key {
        KeyCode::Backspace if filtering => dialog.backspace_crew_filter(),
        KeyCode::Char(character) if filtering => dialog.filter_crew_models(character),
        KeyCode::Left if crew => return crew_back_action(dialog),
        KeyCode::Right if crew => {
            if dialog.crew_nav != view::CrewNav::Models {
                return crew_enter_key(dialog);
            }
        }
        KeyCode::Left => dialog.show_providers(),
        KeyCode::Right => dialog.show_models(),
        KeyCode::Up | KeyCode::Down if crew => dialog.move_crew_selection(key == KeyCode::Down),
        KeyCode::Up | KeyCode::Down => dialog.move_selection(key == KeyCode::Down),
        KeyCode::Tab if crew && dialog.crew_nav == view::CrewNav::Models => {
            return KeyAction::Connect;
        }
        KeyCode::Enter => return enter_action(dialog),
        _ => {}
    }
    KeyAction::Stay
}

fn enter_action(dialog: &mut view::ProviderDialog) -> KeyAction {
    if dialog.is_add() {
        return KeyAction::OpenCatalog;
    }
    if dialog.current().is_some_and(|option| !option.available) {
        return if dialog.is_crewrouter() {
            KeyAction::SetupCrew
        } else {
            KeyAction::Login
        };
    }
    if dialog.is_crewrouter() {
        if dialog.crew_library.is_none() {
            return if dialog.loading {
                KeyAction::Stay
            } else {
                KeyAction::LoadLibrary
            };
        }
        return crew_enter_key(dialog);
    }
    if dialog.pane == view::ProviderPane::Providers {
        if !dialog.current_models().is_empty() {
            dialog.show_models();
        }
        return KeyAction::Stay;
    }
    if dialog.current_models().get(dialog.model_selected).is_some() {
        KeyAction::CommitModel
    } else {
        KeyAction::Stay
    }
}

fn crew_enter_key(dialog: &mut view::ProviderDialog) -> KeyAction {
    match crew_enter_action(dialog) {
        CrewEnterAction::LoadModels { team, provider } => KeyAction::LoadModels { team, provider },
        CrewEnterAction::CommitModel => KeyAction::CommitCrewModel,
        CrewEnterAction::RejectProvider => {
            dialog.error = Some("该供应商已禁用或没有可用模型，无法选择".to_owned());
            KeyAction::Stay
        }
        CrewEnterAction::RejectModel => {
            dialog.error = Some("该模型已停用或隐藏，无法切换".to_owned());
            KeyAction::Stay
        }
        CrewEnterAction::Navigate | CrewEnterAction::Ignore => KeyAction::Stay,
    }
}

fn crew_back_action(dialog: &mut view::ProviderDialog) -> KeyAction {
    match dialog.crew_nav {
        view::CrewNav::Models => {
            dialog.clear_crew_filter();
            dialog.crew_nav = view::CrewNav::Providers;
        }
        view::CrewNav::Providers => dialog.crew_nav = view::CrewNav::Teams,
        view::CrewNav::Teams => {}
    }
    KeyAction::Stay
}

pub(super) fn confirm_pending_route(
    slot: &mut Option<view::ProviderDialog>,
    runtime: &Runtime,
    session: Option<&SessionId>,
    provider: &mut String,
    model: &mut String,
    workspace: Option<&str>,
) -> Option<String> {
    let had_confirmation = slot
        .as_ref()
        .is_some_and(|dialog| dialog.confirmation.is_some());
    let message = confirm_pending_route_with(slot, provider, model, |confirmation| {
        routing::confirm_route(confirmation, runtime, session)
    });
    // A successful confirmation closes the dialog and rewrites the selection;
    // remember that explicit choice for the workspace's next new session.
    if had_confirmation
        && slot.is_none()
        && let Some(workspace) = workspace
        && !provider.trim().is_empty()
        && !model.trim().is_empty()
    {
        let _ = runtime.set_tui_workspace_default(workspace, provider.trim(), model.trim());
    }
    message
}

/// Apply an already-confirmed route result to the in-memory selection used by
/// the next local run. Kept separate so tests can drive the commit without a
/// live CrewRouter account while exercising the same commit code.
fn confirm_pending_route_with(
    slot: &mut Option<view::ProviderDialog>,
    provider: &mut String,
    model: &mut String,
    confirm: impl FnOnce(view::RoutingConfirmation) -> std::result::Result<String, String>,
) -> Option<String> {
    let confirmation = slot.as_mut()?.confirmation.take()?;
    let model_id = confirmation.model_id.clone();
    Some(match confirm(confirmation) {
        Ok(status) => {
            // The next run in the local TUI builds its options from these
            // in-memory values; leaving the old provider here reproduced
            // the "route says crewrouter, run still uses the old provider"
            // mismatch.
            *provider = "crewrouter".to_owned();
            *model = model_id;
            *slot = None;
            status
        }
        Err(status) => status,
    })
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum ProviderEscapeAction {
    Navigation,
    CancelConfirmation,
    Close,
}

pub(super) enum CrewEnterAction {
    Navigate,
    LoadModels { team: usize, provider: usize },
    CommitModel,
    RejectProvider,
    RejectModel,
    Ignore,
}

pub(super) fn crew_enter_action(dialog: &mut view::ProviderDialog) -> CrewEnterAction {
    if !dialog.is_crewrouter() || dialog.confirmation.is_some() {
        return CrewEnterAction::Ignore;
    }
    let Some(library) = dialog.crew_library.as_ref() else {
        return CrewEnterAction::Ignore;
    };
    let team_index = dialog.crew_team_selected;
    let Some(team) = library.teams.get(team_index) else {
        return CrewEnterAction::Ignore;
    };
    match dialog.crew_nav {
        view::CrewNav::Teams => {
            if team.providers.is_empty() {
                dialog.error = Some("该 Team 没有可用供应商".to_owned());
                return CrewEnterAction::Ignore;
            }
            dialog.crew_provider_selected = dialog
                .crew_provider_selected
                .min(team.providers.len().saturating_sub(1));
            dialog.crew_nav = view::CrewNav::Providers;
            dialog.error = None;
            CrewEnterAction::Navigate
        }
        view::CrewNav::Providers => {
            let provider_index = dialog.crew_provider_selected;
            let Some(provider) = team.providers.get(provider_index) else {
                return CrewEnterAction::Ignore;
            };
            if !provider.enabled || provider.hidden || provider.visible_model_count == 0 {
                return CrewEnterAction::RejectProvider;
            }
            let needs_load = !provider.models_loaded;
            dialog.crew_nav = view::CrewNav::Models;
            dialog.crew_model_selected = 0;
            dialog.crew_filter.clear();
            dialog.error = None;
            if needs_load {
                CrewEnterAction::LoadModels {
                    team: team_index,
                    provider: provider_index,
                }
            } else {
                CrewEnterAction::Navigate
            }
        }
        view::CrewNav::Models => {
            let has_model = dialog
                .filtered_crew_models()
                .nth(dialog.crew_model_selected)
                .is_some();
            if dialog.select_crew_model_for_routing() {
                CrewEnterAction::CommitModel
            } else if has_model {
                CrewEnterAction::RejectModel
            } else {
                CrewEnterAction::Ignore
            }
        }
    }
}

pub(super) fn escape_action(dialog: &mut view::ProviderDialog) -> ProviderEscapeAction {
    if dialog.confirmation.is_some() {
        dialog.confirmation = None;
        ProviderEscapeAction::CancelConfirmation
    } else if dialog.is_crewrouter() {
        match dialog.crew_nav {
            view::CrewNav::Models if !dialog.crew_filter.is_empty() => {
                dialog.clear_crew_filter();
                ProviderEscapeAction::Navigation
            }
            view::CrewNav::Models => {
                dialog.clear_crew_filter();
                dialog.crew_nav = view::CrewNav::Providers;
                ProviderEscapeAction::Navigation
            }
            view::CrewNav::Providers => {
                dialog.crew_nav = view::CrewNav::Teams;
                ProviderEscapeAction::Navigation
            }
            view::CrewNav::Teams => ProviderEscapeAction::Close,
        }
    } else if dialog.pane == view::ProviderPane::Models {
        dialog.show_providers();
        ProviderEscapeAction::Navigation
    } else {
        ProviderEscapeAction::Close
    }
}

pub(super) fn refresh_preserving_navigation(
    current: &view::ProviderDialog,
    mut updated: view::ProviderDialog,
) -> view::ProviderDialog {
    if let Some(current) = current.current()
        && let Some(selected) = updated
            .options
            .iter()
            .position(|option| option.id == current.id)
    {
        updated.selected = selected;
    }
    updated.pane = current.pane;
    updated.model_selected = current
        .model_selected
        .min(updated.current_models().len().saturating_sub(1));
    if updated.is_crewrouter() {
        updated.crew_nav = current.crew_nav;
        updated.crew_filter = current.crew_filter.clone();
    }
    updated.fullscreen = current.fullscreen;
    updated.minimized = current.minimized;
    updated
}

/// OAuth-only connections are usable when they can reach the gateway now or
/// refresh their access token; an empty credential needs a fresh login.
fn crewrouter_oauth_ready(oauth: &blora_crewrouter::OAuthCredential) -> bool {
    !oauth.access_token.is_empty()
        || oauth
            .refresh_token
            .as_deref()
            .is_some_and(|token| !token.is_empty())
}

fn crewrouter_option(
    connection: Option<&blora_crewrouter::Connection>,
    error: Option<&str>,
) -> view::ProviderOption {
    // Do not synchronously fetch the remote model library here. This function
    // runs while constructing the modal on the UI thread.
    if let Some(connection) = connection {
        let ready = !connection.api_key.is_empty()
            || connection
                .oauth
                .as_ref()
                .is_some_and(crewrouter_oauth_ready);
        return view::ProviderOption {
            id: "crewrouter".to_owned(),
            display: "CrewRouter".to_owned(),
            hint: if ready {
                format!("{} · 已登录", connection.base_url)
            } else {
                format!("{} · 需要重新登录", connection.base_url)
            },
            available: ready,
            models: Vec::new(),
        };
    }
    view::ProviderOption {
        id: "crewrouter".to_owned(),
        display: "连接 CrewRouter…".to_owned(),
        hint: match error {
            Some(error) => format!("CrewRouter 配置不可用：{error}"),
            None => "配置实例 URL 和 API Key".to_owned(),
        },
        available: false,
        models: Vec::new(),
    }
}

/// Built-in list is Bloret PassPort plus any saved vendors. Extra vendors
/// come from the add-provider wizard.
pub(super) fn provider_options(
    provider_override: &str,
    logged_in: bool,
) -> Vec<view::ProviderOption> {
    let override_id = provider_override.trim().to_owned();
    let current = |id: &str| {
        if override_id.is_empty() {
            id.eq_ignore_ascii_case("blora")
        } else {
            override_id.eq_ignore_ascii_case(id)
        }
    };
    let mut entries: Vec<view::ProviderOption> = vec![view::ProviderOption {
        id: "blora".to_owned(),
        display: "Bloret PassPort".to_owned(),
        hint: if logged_in {
            "默认 · 200 次/天".to_owned()
        } else {
            "未登录 · /login 或回车登录".to_owned()
        },
        available: logged_in,
        models: models_for_provider("blora"),
    }];
    for saved in blora_catalog::load_saved() {
        if saved.id.eq_ignore_ascii_case("crewrouter") {
            continue;
        }
        if entries
            .iter()
            .any(|option| option.id.eq_ignore_ascii_case(&saved.id))
        {
            continue;
        }
        // Use only persisted model data here; probing provider endpoints while
        // constructing this dialog would block the terminal UI thread.
        entries.push(view::ProviderOption {
            id: saved.id.clone(),
            display: saved.name.clone(),
            hint: saved.format.label().to_owned(),
            available: !saved.api_key.is_empty(),
            models: saved
                .models
                .into_iter()
                .map(|model| view::ModelOption {
                    id: model.id,
                    display: model.name,
                    hint: String::new(),

                    selectable: true,

                    team_id: None,

                    provider_id: None,

                    price_hint: String::new(),

                    performance_hint: String::new(),

                    description: String::new(),

                    starred: false,

                    model: None,
                })
                .collect(),
        });
    }
    let crewrouter_connection = blora_crewrouter::load_connection();
    match crewrouter_connection.as_ref() {
        Ok(Some(connection)) => entries.push(crewrouter_option(Some(connection), None)),
        Ok(None) => entries.push(crewrouter_option(None, None)),
        Err(error) => {
            let message = error.to_string();
            entries.push(crewrouter_option(None, Some(&message)));
        }
    }
    entries.push(view::ProviderOption {
        id: blora_catalog::ADD_PROVIDER_ID.to_owned(),
        display: "+ 添加供应商".to_owned(),
        hint: "从 models.dev 接入".to_owned(),
        available: true,
        models: Vec::new(),
    });
    entries
        .into_iter()
        .map(|mut option| {
            if current(&option.id) {
                option.hint = format!("当前 · {}", option.hint);
            }
            option
        })
        .collect()
}

pub(super) fn models_for_provider(id: &str) -> Vec<view::ModelOption> {
    let catalog_id = id.trim();
    let from_catalog = blora_catalog::cached_catalog()
        .into_iter()
        .find(|entry| entry.id.eq_ignore_ascii_case(catalog_id))
        .map(|entry| {
            entry
                .models
                .into_iter()
                .map(|model| view::ModelOption {
                    id: model.id,
                    display: model.name,
                    hint: String::new(),

                    selectable: true,

                    team_id: None,

                    provider_id: None,

                    price_hint: String::new(),

                    performance_hint: String::new(),

                    description: String::new(),

                    starred: false,

                    model: None,
                })
                .collect::<Vec<_>>()
        })
        .filter(|models: &Vec<_>| !models.is_empty());
    if let Some(models) = from_catalog {
        return models;
    }
    match catalog_id {
        "blora" => vec![view::ModelOption {
            id: blora_model::PASSPORT_MODEL_NAME.to_owned(),
            display: blora_model::PASSPORT_PROVIDER_DISPLAY_NAME.to_owned(),
            hint: String::new(),

            selectable: true,

            team_id: None,

            provider_id: None,

            price_hint: String::new(),

            performance_hint: String::new(),

            description: String::new(),

            starred: false,

            model: None,
        }],
        "anthropic" => vec![view::ModelOption {
            id: "claude-3-5-sonnet-latest".to_owned(),
            display: "claude-3-5-sonnet-latest".to_owned(),
            hint: String::new(),

            selectable: true,

            team_id: None,

            provider_id: None,

            price_hint: String::new(),

            performance_hint: String::new(),

            description: String::new(),

            starred: false,

            model: None,
        }],
        "gemini" => vec![view::ModelOption {
            id: "gemini-2.0-flash".to_owned(),
            display: "gemini-2.0-flash".to_owned(),
            hint: String::new(),

            selectable: true,

            team_id: None,

            provider_id: None,

            price_hint: String::new(),

            performance_hint: String::new(),

            description: String::new(),

            starred: false,

            model: None,
        }],
        // Unknown providers list only models from the live catalog (above).
        // Inventing a vendor default here would hand the user a model name the
        // provider may not serve; the dialog shows "没有可列出的模型" instead.
        _ => Vec::new(),
    }
}

pub(super) fn open_provider_dialog(
    provider_override: &str,
    model_override: &str,
    logged_in: bool,
) -> view::ProviderDialog {
    let options = provider_options(provider_override, logged_in);
    let selected = options
        .iter()
        .position(|option| {
            if provider_override.is_empty() {
                option.id.eq_ignore_ascii_case("blora")
            } else {
                option.id.eq_ignore_ascii_case(provider_override)
            }
        })
        .or_else(|| {
            options
                .iter()
                .position(|option| option.id != blora_catalog::ADD_PROVIDER_ID)
        })
        .unwrap_or(0);
    let model_selected = options
        .get(selected)
        .map(|option| {
            option
                .models
                .iter()
                .position(|model| model.id == model_override)
                .unwrap_or(0)
        })
        .unwrap_or(0);
    view::ProviderDialog {
        crew_library: None,
        crew_team_selected: 0,
        crew_provider_selected: 0,
        crew_model_selected: 0,
        crew_nav: view::CrewNav::Teams,
        crew_filter: String::new(),
        options,
        selected,
        search: String::new(),
        search_cursor: 0,
        loading: false,
        error: None,
        pane: view::ProviderPane::Providers,
        model_selected,
        confirmation: None,
        fullscreen: false,
        minimized: false,
    }
}

pub(super) fn commit_owned_provider_dialog(
    panel: &mut right_panel::RightPanel,
    dialog: &mut view::ProviderDialog,
    provider: &mut String,
    model: &mut String,
    runtime: &Runtime,
    main: Option<&SessionId>,
    workspace: Option<&str>,
) -> Option<String> {
    match panel.control_owner.clone() {
        right_panel::ControlOwner::Main => {
            commit_provider_dialog(dialog, provider, model, runtime, main, workspace)
        }
        right_panel::ControlOwner::Side(id) => {
            let chat = panel.chat.as_mut().filter(|chat| chat.id == id)?;
            let (old_model, old_provider) = chat.route().unwrap_or((model, provider));
            let mut side_model = old_model.to_owned();
            let mut side_provider = old_provider.to_owned();
            // A side conversation's temporary route must not become the
            // workspace default.
            let status = commit_provider_dialog(
                dialog,
                &mut side_provider,
                &mut side_model,
                runtime,
                Some(&id),
                None,
            )?;
            chat.set_route(side_model, side_provider);
            Some(status)
        }
    }
}

pub(super) fn commit_provider_dialog(
    dialog: &mut view::ProviderDialog,
    provider_override: &mut String,
    model_override: &mut String,
    runtime: &Runtime,
    session_id: Option<&SessionId>,
    workspace: Option<&str>,
) -> Option<String> {
    if dialog.confirmation.is_some() {
        return Some("请先完成 CrewRouter 模型切换确认".to_owned());
    }
    let option = dialog.current()?;
    if option.id == "crewrouter" && blora_crewrouter::load_connection().ok().flatten().is_none() {
        return None;
    }
    if option.id == blora_catalog::ADD_PROVIDER_ID {
        return None;
    }
    if !option.available {
        return None;
    }
    if option.id == "crewrouter" {
        let selected_tree_model = dialog
            .filtered_crew_models()
            .nth(dialog.crew_model_selected);
        if selected_tree_model.is_some_and(|model| !model.provider_enabled || model.is_hidden)
            || (dialog.crew_nav == view::CrewNav::Models && selected_tree_model.is_none())
        {
            return Some("没有可用的匹配模型".to_owned());
        }
        let model_id = selected_tree_model
            .map(|m| m.model_id.clone())
            .or_else(|| {
                option
                    .models
                    .get(dialog.model_selected)
                    .map(|m| m.id.clone())
            })?;
        let confirmation = match routing::prepare_crew_confirmation(model_id) {
            Ok(confirmation) => confirmation,
            Err(error) => return Some(error),
        };
        let key_name = confirmation.key_name.clone();
        dialog.confirmation = Some(confirmation);
        return Some(format!("请确认 CrewRouter Key「{key_name}」路由队列变更"));
    }
    *provider_override = option.id.clone();
    if let Some(model) = option.models.get(dialog.model_selected) {
        *model_override = model.id.clone();
    }
    if let Some(session_id) = session_id {
        if let Err(err) =
            runtime.set_session_routing(session_id, option.id.clone(), model_override.clone())
        {
            return Some(err.to_string());
        }
    }
    if let Some(workspace) = workspace
        && !provider_override.trim().is_empty()
        && !model_override.trim().is_empty()
    {
        // Best effort: failing to remember the choice must not fail the switch.
        let _ = runtime.set_tui_workspace_default(
            workspace,
            provider_override.trim(),
            model_override.trim(),
        );
    }
    Some(if model_override.is_empty() {
        format!("provider={}", option.display)
    } else {
        format!("provider={}  model={model_override}", option.display)
    })
}

pub(super) fn usable_passport_token(
    runtime: &Runtime,
    user: &blora_storage::UserRecord,
) -> Result<Option<String>> {
    let Some(access_token) = user
        .passport_app_token
        .as_deref()
        .map(str::trim)
        .filter(|token| !token.is_empty())
    else {
        return Ok(None);
    };
    let refresh_soon = user
        .passport_token_expires_at
        .is_some_and(|expires| expires <= chrono::Utc::now() + chrono::Duration::minutes(2));
    if !refresh_soon {
        return Ok(Some(access_token.to_owned()));
    }
    let Some(refresh_token) = user
        .passport_refresh_token
        .as_deref()
        .map(str::trim)
        .filter(|token| !token.is_empty())
    else {
        return Ok(None);
    };
    let config = blora_auth::PassportConfig::from_env()
        .map_err(|err| blora_types::BloraError::Other(err.to_string()))?;
    match config.refresh_access_token(refresh_token) {
        Ok(refreshed) => {
            let expires_at = refreshed
                .expires_in
                .map(|seconds| chrono::Utc::now() + chrono::Duration::seconds(seconds as i64));
            runtime.refresh_passport_token(
                user.passport_username.as_deref().unwrap_or_default(),
                &refreshed.access_token,
                refreshed.refresh_token.as_deref(),
                expires_at,
            )?;
            Ok(Some(refreshed.access_token))
        }
        Err(err) => Err(blora_types::BloraError::Other(format!(
            "PassPort 令牌刷新失败：{err}"
        ))),
    }
}

pub(crate) fn passport_login_required(provider: &str, user_token: Option<&str>) -> bool {
    let provider = provider.trim();
    let uses_passport = provider.is_empty()
        || matches!(
            provider.to_ascii_lowercase().as_str(),
            "blora" | "passport" | "bloret-passport" | "bloret passport"
        );
    uses_passport && !user_token.is_some_and(|token| !token.trim().is_empty())
}

#[cfg(test)]
mod escape_tests {
    use super::{
        CrewEnterAction, KeyAction, PointerAction, ProviderEscapeAction, crew_enter_action,
        escape_action, key_action, pointer_action, refresh_preserving_navigation,
    };
    use crate::view::{CrewNav, ProviderDialog, ProviderOption, ProviderPane};

    fn dialog() -> ProviderDialog {
        ProviderDialog {
            options: vec![ProviderOption {
                id: "crewrouter".to_owned(),
                display: "CrewRouter".to_owned(),
                hint: String::new(),
                available: true,
                models: Vec::new(),
            }],
            crew_library: None,
            crew_team_selected: 0,
            crew_provider_selected: 0,
            crew_model_selected: 0,
            crew_nav: CrewNav::Models,
            crew_filter: "model".to_owned(),
            selected: 0,
            search: String::new(),
            search_cursor: 0,
            loading: false,
            error: None,
            pane: ProviderPane::Providers,
            model_selected: 0,
            confirmation: None,
            fullscreen: false,
            minimized: false,
        }
    }

    fn library() -> blora_crewrouter::ModelLibrary {
        serde_json::from_value(serde_json::json!({
            "teams": [{"id":"team","name":"Team","description":"","is_personal":false,"is_default":false,"providers":[
                {"id":"provider","name":"Provider","notes":"","enabled":true,"hidden":false,"model_count":2,"visible_model_count":2,"tags":[],"models":[
                    {"id":"model","name":"Model","series":"fast","input_price":0.5,"output_price":1.5,"test_ok":true,"test_latency_ms":120,"test_tokens_per_second":42.0,"provider_enabled":true},
                    {"id":"model-two","name":"Second Model","series":"balanced","input_price":1.0,"output_price":2.0,"provider_enabled":true}
                ],"models_loaded":true}
            ]}],
            "starred_models": [], "total_models": 1
        }))
        .unwrap()
    }

    #[test]
    fn provider_input_preserves_escape_and_routes_unavailable_rows_only_on_click() {
        let mut team_stage = dialog();
        team_stage.crew_nav = CrewNav::Teams;
        assert_eq!(
            key_action(&mut team_stage, super::KeyCode::Esc),
            KeyAction::Close
        );

        let mut loading = dialog_with_library_none();
        loading.crew_nav = CrewNav::Teams;
        assert_eq!(
            key_action(&mut loading, super::KeyCode::Enter),
            KeyAction::LoadLibrary
        );

        let mut loaded = dialog();
        loaded.crew_library = Some(library());
        loaded.crew_nav = CrewNav::Teams;
        assert_eq!(
            key_action(&mut loaded, super::KeyCode::Enter),
            KeyAction::Stay
        );
        assert_eq!(loaded.crew_nav, CrewNav::Providers);
        loaded.options[0].available = false;
        let row = crate::view::Hit::ProviderRow(0);
        assert_eq!(
            pointer_action(&mut loaded, &row, false),
            Some(PointerAction::Stay)
        );
        assert_eq!(
            pointer_action(&mut loaded, &row, true),
            Some(PointerAction::SetupCrew)
        );
        let row = crate::view::Hit::ProviderModelRow(0);
        loaded.crew_nav = CrewNav::Models;
        assert_eq!(
            pointer_action(&mut loaded, &row, true),
            Some(PointerAction::AwaitCrewConfirmation)
        );
    }

    fn dialog_with_library_none() -> ProviderDialog {
        let mut dialog = dialog();
        dialog.crew_library = None;
        dialog
    }

    #[test]
    fn crew_pointer_drills_into_providers_and_requests_unloaded_models() {
        let mut dialog = dialog();
        dialog.crew_library = Some(library());
        dialog.crew_nav = CrewNav::Teams;

        let team = crate::view::Hit::CrewTeamRow(0);
        assert_eq!(
            pointer_action(&mut dialog, &team, false),
            Some(PointerAction::Stay)
        );
        assert_eq!(dialog.crew_nav, CrewNav::Teams);
        assert_eq!(
            pointer_action(&mut dialog, &team, true),
            Some(PointerAction::Stay)
        );
        assert_eq!(dialog.crew_nav, CrewNav::Providers);

        let provider = crate::view::Hit::CrewProviderRow(0);
        assert_eq!(
            pointer_action(&mut dialog, &provider, false),
            Some(PointerAction::Stay)
        );
        assert_eq!(dialog.crew_nav, CrewNav::Providers);
        dialog.crew_library.as_mut().unwrap().teams[0].providers[0].models_loaded = false;
        assert_eq!(
            pointer_action(&mut dialog, &provider, true),
            Some(PointerAction::LoadModels {
                team: 0,
                provider: 0
            })
        );
        assert_eq!(dialog.crew_nav, CrewNav::Models);
    }

    #[test]
    fn crew_pointer_back_and_confirmation_controls_are_click_only() {
        let mut dialog = dialog();
        dialog.crew_library = Some(library());
        dialog.crew_nav = CrewNav::Models;
        dialog.crew_filter = "model".to_owned();

        let back = crate::view::Hit::CrewBack;
        assert_eq!(
            pointer_action(&mut dialog, &back, false),
            Some(PointerAction::Stay)
        );
        assert_eq!(dialog.crew_nav, CrewNav::Models);

        assert_eq!(
            pointer_action(&mut dialog, &back, true),
            Some(PointerAction::Stay)
        );
        assert_eq!(dialog.crew_nav, CrewNav::Providers);
        assert!(dialog.crew_filter.is_empty());

        assert_eq!(
            pointer_action(&mut dialog, &back, true),
            Some(PointerAction::Stay)
        );
        assert_eq!(dialog.crew_nav, CrewNav::Teams);

        dialog.confirmation = Some(crate::view::RoutingConfirmation {
            model_id: "model".to_owned(),
            queue: vec!["model".to_owned()],
            key_name: "key".to_owned(),
            key_id: "id".to_owned(),
            harness: None,
        });
        assert_eq!(
            pointer_action(&mut dialog, &crate::view::Hit::ProviderConfirm, false),
            Some(PointerAction::Stay)
        );
        assert_eq!(
            pointer_action(&mut dialog, &crate::view::Hit::ProviderConfirm, true),
            Some(PointerAction::ConfirmCrew)
        );
        assert_eq!(
            pointer_action(&mut dialog, &crate::view::Hit::ProviderCancel, true),
            Some(PointerAction::CancelCrew)
        );
    }

    #[test]
    fn crew_pointer_rejects_hidden_models_without_starting_confirmation() {
        let mut dialog = dialog();
        dialog.crew_library = Some(library());
        dialog.crew_nav = CrewNav::Models;
        dialog.crew_library.as_mut().unwrap().teams[0].providers[0].models[0].is_hidden = true;

        assert_eq!(
            pointer_action(&mut dialog, &crate::view::Hit::ProviderModelRow(0), true),
            Some(PointerAction::Stay)
        );
        assert!(dialog.confirmation.is_none());
        assert!(dialog.error.is_some());
    }

    #[test]
    fn escape_clears_filter_then_unwinds_crew_navigation_then_closes() {
        let mut dialog = dialog();
        assert_eq!(escape_action(&mut dialog), ProviderEscapeAction::Navigation);
        assert_eq!(dialog.crew_nav, CrewNav::Models);
        assert!(dialog.crew_filter.is_empty());
        assert_eq!(escape_action(&mut dialog), ProviderEscapeAction::Navigation);
        assert_eq!(dialog.crew_nav, CrewNav::Providers);
        assert_eq!(escape_action(&mut dialog), ProviderEscapeAction::Navigation);
        assert_eq!(dialog.crew_nav, CrewNav::Teams);
        assert_eq!(escape_action(&mut dialog), ProviderEscapeAction::Close);
    }

    #[test]
    fn refresh_preserves_provider_navigation_and_clamps_model_selection() {
        let mut current = dialog();
        current.options.push(ProviderOption {
            id: "other".to_owned(),
            display: "Other".to_owned(),
            hint: String::new(),
            available: true,
            models: vec![],
        });
        current.selected = 1;
        current.pane = ProviderPane::Models;
        current.model_selected = 7;
        current.fullscreen = true;
        current.minimized = true;
        let updated = ProviderDialog {
            options: vec![
                ProviderOption {
                    id: "crewrouter".to_owned(),
                    display: "CrewRouter".to_owned(),
                    hint: String::new(),
                    available: true,
                    models: vec![],
                },
                ProviderOption {
                    id: "other".to_owned(),
                    display: "Other".to_owned(),
                    hint: String::new(),
                    available: true,
                    models: vec![crate::view::ModelOption {
                        id: "model".to_owned(),
                        display: "Model".to_owned(),
                        hint: String::new(),
                        selectable: true,
                        team_id: None,
                        provider_id: None,
                        price_hint: String::new(),
                        performance_hint: String::new(),
                        description: String::new(),
                        starred: false,
                        model: None,
                    }],
                },
            ],
            ..dialog()
        };

        let refreshed = refresh_preserving_navigation(&current, updated);

        assert_eq!(refreshed.selected, 1);
        assert_eq!(refreshed.pane, ProviderPane::Models);
        assert_eq!(refreshed.model_selected, 0);
        assert!(refreshed.fullscreen);
        assert!(refreshed.minimized);
    }

    #[test]
    fn crew_enter_advances_navigation_and_projects_load_or_commit() {
        let mut dialog = dialog();
        dialog.crew_library = Some(blora_crewrouter::ModelLibrary {
            teams: vec![blora_crewrouter::CrewTeam {
                id: "team".to_owned(),
                name: "Team".to_owned(),
                description: String::new(),
                is_personal: false,
                is_default: false,
                providers: vec![blora_crewrouter::CrewProvider {
                    id: "provider".to_owned(),
                    name: "Provider".to_owned(),
                    notes: String::new(),
                    enabled: true,
                    hidden: false,
                    model_count: 0,
                    visible_model_count: 1,
                    tags: Vec::new(),
                    models: Vec::new(),
                    models_loaded: false,
                }],
            }],
            starred_models: Vec::new(),
            total_models: 0,
        });
        dialog.crew_nav = CrewNav::Teams;
        assert!(matches!(
            crew_enter_action(&mut dialog),
            CrewEnterAction::Navigate
        ));
        assert_eq!(dialog.crew_nav, CrewNav::Providers);
        assert!(matches!(
            crew_enter_action(&mut dialog),
            CrewEnterAction::LoadModels {
                team: 0,
                provider: 0
            }
        ));
        assert_eq!(dialog.crew_nav, CrewNav::Models);
        assert_eq!(dialog.crew_model_selected, 0);
        dialog.crew_library.as_mut().unwrap().teams[0].providers[0].models_loaded = true;
        dialog.crew_library.as_mut().unwrap().teams[0].providers[0].models =
            library().teams[0].providers[0].models.clone();
        dialog.crew_nav = CrewNav::Providers;
        assert!(matches!(
            crew_enter_action(&mut dialog),
            CrewEnterAction::Navigate
        ));
        assert_eq!(dialog.crew_nav, CrewNav::Models);
    }

    #[test]
    fn crew_enter_commits_eligible_model_and_rejects_disabled_model() {
        let mut dialog = dialog();
        dialog.crew_nav = CrewNav::Models;
        dialog.crew_library = Some(blora_crewrouter::ModelLibrary {
            teams: vec![blora_crewrouter::CrewTeam {
                id: "team".to_owned(),
                name: "Team".to_owned(),
                description: String::new(),
                is_personal: false,
                is_default: false,
                providers: vec![blora_crewrouter::CrewProvider {
                    id: "provider".to_owned(),
                    name: "Provider".to_owned(),
                    notes: String::new(),
                    enabled: true,
                    hidden: false,
                    model_count: 1,
                    visible_model_count: 1,
                    tags: Vec::new(),
                    models: vec![blora_crewrouter::CrewModel {
                        model_id: "model".to_owned(),
                        name: "Model".to_owned(),
                        alias: String::new(),
                        provider_id: "provider".to_owned(),
                        provider_name: "Provider".to_owned(),
                        team_id: "team".to_owned(),
                        team_name: "Team".to_owned(),
                        series: String::new(),
                        description: String::new(),
                        input_price: None,
                        output_price: None,
                        test_ok: None,
                        test_latency_ms: None,
                        test_tokens_per_second: None,
                        is_hidden: false,
                        is_starred: false,
                        provider_enabled: true,
                    }],
                    models_loaded: true,
                }],
            }],
            starred_models: Vec::new(),
            total_models: 1,
        });

        assert!(matches!(
            crew_enter_action(&mut dialog),
            CrewEnterAction::CommitModel
        ));
        assert_eq!(dialog.pane, ProviderPane::Models);

        dialog.crew_library.as_mut().unwrap().teams[0].providers[0].models[0].provider_enabled =
            false;
        dialog.pane = ProviderPane::Providers;
        assert!(matches!(
            crew_enter_action(&mut dialog),
            CrewEnterAction::RejectModel
        ));
        assert_eq!(dialog.pane, ProviderPane::Providers);
    }

    #[test]
    fn crew_enter_commits_filtered_model_when_filter_is_active() {
        let mut dialog = dialog();
        dialog.crew_library = Some(library());
        dialog.crew_nav = CrewNav::Models;
        dialog.crew_filter = "second".to_owned();
        dialog.crew_model_selected = 0;

        assert_eq!(
            key_action(&mut dialog, super::KeyCode::Enter),
            KeyAction::CommitCrewModel
        );
        let selected = dialog
            .filtered_crew_models()
            .nth(dialog.crew_model_selected)
            .expect("filtered model");
        assert_eq!(selected.model_id, "model-two");
    }

    #[test]
    fn escape_cancels_confirmation_before_navigation() {
        let mut dialog = dialog();
        dialog.confirmation = Some(crate::view::RoutingConfirmation {
            model_id: "model".to_owned(),
            queue: Vec::new(),
            key_name: "key".to_owned(),
            key_id: "id".to_owned(),
            harness: None,
        });
        assert_eq!(
            escape_action(&mut dialog),
            ProviderEscapeAction::CancelConfirmation
        );
        assert!(dialog.confirmation.is_none());
        assert_eq!(dialog.crew_nav, CrewNav::Models);
        assert_eq!(dialog.crew_filter, "model");
    }
}

#[cfg(test)]
mod commit_tests {
    use super::confirm_pending_route_with;
    use crate::run_policy::tui_run_options;
    use crate::view::{CrewNav, ProviderDialog, ProviderOption, ProviderPane, RoutingConfirmation};

    fn dialog(model_id: &str) -> ProviderDialog {
        ProviderDialog {
            options: vec![ProviderOption {
                id: "crewrouter".to_owned(),
                display: "CrewRouter".to_owned(),
                hint: String::new(),
                available: true,
                models: Vec::new(),
            }],
            crew_library: None,
            crew_team_selected: 0,
            crew_provider_selected: 0,
            crew_model_selected: 0,
            crew_nav: CrewNav::Models,
            crew_filter: String::new(),
            selected: 0,
            search: String::new(),
            search_cursor: 0,
            loading: false,
            error: None,
            pane: ProviderPane::Providers,
            model_selected: 0,
            confirmation: Some(RoutingConfirmation {
                model_id: model_id.to_owned(),
                queue: Vec::new(),
                key_name: "work".to_owned(),
                key_id: "key-1".to_owned(),
                harness: None,
            }),
            fullscreen: false,
            minimized: false,
        }
    }

    #[test]
    fn confirmed_crew_route_updates_the_next_run_selection() {
        let mut slot = Some(dialog("crew-model"));
        let mut provider = "old-provider".to_owned();
        let mut model = "old-model".to_owned();

        let notice =
            confirm_pending_route_with(&mut slot, &mut provider, &mut model, |confirmation| {
                assert_eq!(confirmation.model_id, "crew-model");
                Ok("已更新 CrewRouter Key「work」的默认模型队列".to_owned())
            })
            .expect("route commit runs");

        assert!(notice.contains("已更新 CrewRouter Key"));
        assert_eq!(provider, "crewrouter");
        assert_eq!(model, "crew-model");
        assert!(slot.is_none(), "dialog closes after a successful commit");

        let options = tui_run_options(blora_policy::PermissionMode::Ask, &model, &provider, None);
        assert_eq!(options.provider, "crewrouter");
        assert_eq!(options.model, "crew-model");
        assert!(!options.provider.eq_ignore_ascii_case("mock"));
    }

    #[test]
    fn explicit_commit_remembers_the_workspace_default() {
        let runtime =
            blora_runtime::Runtime::new(blora_storage::SqliteStore::open_in_memory().unwrap());
        let mut slot = crate::view::ProviderDialog {
            options: vec![crate::view::ProviderOption {
                id: "openai".to_owned(),
                display: "OpenAI".to_owned(),
                hint: String::new(),
                available: true,
                models: vec![crate::view::ModelOption {
                    id: "gpt-x".to_owned(),
                    display: "gpt-x".to_owned(),
                    hint: String::new(),
                    selectable: true,
                    team_id: None,
                    provider_id: None,
                    price_hint: String::new(),
                    performance_hint: String::new(),
                    description: String::new(),
                    starred: false,
                    model: None,
                }],
            }],
            crew_library: None,
            crew_team_selected: 0,
            crew_provider_selected: 0,
            crew_model_selected: 0,
            crew_nav: CrewNav::Teams,
            crew_filter: String::new(),
            selected: 0,
            search: String::new(),
            search_cursor: 0,
            loading: false,
            error: None,
            pane: ProviderPane::Models,
            model_selected: 0,
            confirmation: None,
            fullscreen: false,
            minimized: false,
        };
        let mut dialog = Some(slot);
        let mut provider = String::new();
        let mut model = String::new();
        let status = super::commit_owned_provider_dialog(
            &mut crate::right_panel::RightPanel::default(),
            dialog.as_mut().unwrap(),
            &mut provider,
            &mut model,
            &runtime,
            None,
            Some("/work/a"),
        )
        .expect("commit runs");
        assert!(status.contains("gpt-x"), "{status}");
        assert_eq!(
            runtime
                .tui_workspace_default("/work/a")
                .unwrap()
                .map(|default| (default.provider, default.model)),
            Some(("openai".to_owned(), "gpt-x".to_owned()))
        );
        // Another workspace stays untouched.
        assert!(runtime.tui_workspace_default("/work/b").unwrap().is_none());
    }

    #[test]
    fn failed_crew_route_keeps_the_previous_selection() {
        let mut slot = Some(dialog("crew-model"));
        let mut provider = "old-provider".to_owned();
        let mut model = "old-model".to_owned();

        let notice = confirm_pending_route_with(&mut slot, &mut provider, &mut model, |_| {
            Err("CrewRouter 模型队列更新失败".to_owned())
        })
        .expect("route commit runs");

        assert!(notice.contains("更新失败"));
        assert_eq!(provider, "old-provider");
        assert_eq!(model, "old-model");
    }
}

#[cfg(test)]
mod crewrouter_option_tests {
    use super::*;

    fn credential(access: &str, refresh: Option<&str>) -> blora_crewrouter::OAuthCredential {
        blora_crewrouter::OAuthCredential {
            client_id: "blora-agent".into(),
            access_token: access.into(),
            refresh_token: refresh.map(str::to_owned),
            expires_at: Some(chrono::Utc::now().timestamp() + 900),
            scope: blora_crewrouter::DEFAULT_SCOPE.into(),
            api_key_id: None,
        }
    }

    fn connection(
        api_key: &str,
        oauth: Option<blora_crewrouter::OAuthCredential>,
    ) -> blora_crewrouter::Connection {
        blora_crewrouter::Connection {
            base_url: "https://crewrouter.example.com".into(),
            api_key: api_key.into(),
            key_id: None,
            oauth,
        }
    }

    #[test]
    fn oauth_only_connection_is_selectable() {
        let option = crewrouter_option(
            Some(&connection(
                "",
                Some(credential("crh_access", Some("crh_refresh"))),
            )),
            None,
        );
        assert!(option.available);
        assert!(option.hint.contains("已登录"), "{}", option.hint);
    }

    #[test]
    fn expired_oauth_with_refresh_stays_selectable() {
        let mut expired = credential("", Some("crh_refresh"));
        expired.expires_at = Some(chrono::Utc::now().timestamp() - 3600);
        let option = crewrouter_option(Some(&connection("", Some(expired))), None);
        assert!(option.available);
    }

    #[test]
    fn empty_oauth_credentials_require_relogin() {
        let option = crewrouter_option(Some(&connection("", Some(credential("", None)))), None);
        assert!(!option.available);
        assert!(option.hint.contains("重新登录"), "{}", option.hint);
    }

    #[test]
    fn api_key_connection_remains_selectable() {
        let option = crewrouter_option(Some(&connection("sk-key", None)), None);
        assert!(option.available);
    }
}
