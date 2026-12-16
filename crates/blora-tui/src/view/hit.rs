// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Semantic hit and hint action types emitted by view rendering.

/// A clickable region from the last painted frame.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Hit {
    Transcript,
    MobileLeftToggle,
    MobileRightToggle,
    MobileDrawerDismiss,
    MobileDrawerClose,
    MobilePanelTab(crate::right_panel::Tab),
    MobilePanelClose(crate::right_panel::Tab),
    MobilePanelAction,
    SidebarSession(usize),
    SidebarSettings,
    SidebarToggle,
    ToolSummary(Vec<usize>),
    SideToolSummary(blora_types::SessionId, Vec<usize>),
    ToolDetailRow(usize),
    GitStatus,
    GitTab(usize),
    GitMessage,
    GitGenerate,
    GitPrimary,
    GitFile(usize),
    GitRow(usize),
    GitAction(usize),
    Composer,
    Slash(usize),
    Allow,
    Deny,
    PrevSession,
    NextSession,
    ProjectPicker,
    ProjectPickerRow(usize),
    FolderPickerRow(usize),
    FolderPickerOpen,
    SessionPicker,
    SessionPickerRow(usize),
    SessionSearch,
    Mode,
    ModeRow(usize),
    CancelRun,
    ToggleApprove,
    PermissionRow(usize),
    Harness,
    HarnessRow(usize),
    ContextUsage,
    ContextTab(usize),
    ContextRange(usize),
    ProviderTarget,
    Hint(HintAction),
    Notice,
    /// macOS-style window dots on the login dialog.
    TrafficClose,
    TrafficMinimize,
    TrafficOpenBrowser,
    /// A provider row inside the provider-switch dialog.
    ProviderRow(usize),
    /// A model row in the right pane of the provider-switch dialog.
    ProviderModelRow(usize),
    CrewTeamRow(usize),
    CrewProviderRow(usize),
    /// The breadcrumb back control in the CrewRouter picker.
    CrewBack,
    /// Confirmation actions for a pending CrewRouter routing change.
    ProviderConfirm,
    ProviderCancel,
    /// A row in the add-provider catalog list.
    AddProviderRow(usize),
    AddProviderFormat(i8),
    AddProviderAction(AddProviderAction),
    ConnectAction(ConnectAction),
    /// A scheme row inside the theme picker.
    ThemeRow(usize),
    /// Auto / light / dark section tab (`0` auto, `1` light, `2` dark).
    ThemeTab(usize),
    SettingsTab(usize),
    SettingsRow(usize),
    /// Question title in the horizontal tab row.
    QuestionTab(usize),
    /// Option row inside the question dialog: question index, option index.
    QuestionOption(usize, usize),
    /// Picker row inside the focused file or folder question.
    QuestionRow(usize),
    /// Option row inside the daemon exit-confirmation dialog (`0` stop, `1` continue, `2` stay).
    ExitConfirmRow(usize),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AddProviderAction {
    Next,
    Back,
    ChooseOAuth,
    ChooseApiKey,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ConnectAction {
    OverviewRow(usize),
    Next,
    Back,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum HintAction {
    Send,
    Commands,
    SessionNext,
    New,
    Quit,
    Allow,
    Deny,
    Close,
    Complete,
    Run,
}
