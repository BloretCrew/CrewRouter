// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use crossterm::event::{Event, KeyEvent, KeyEventKind};

pub(super) enum InputEvent {
    Paste(String),
    Key(KeyEvent),
    Ignore,
}

pub(super) fn route(event: Event, editor_open: bool) -> InputEvent {
    match event {
        Event::Paste(text) if editor_open => InputEvent::Paste(text),
        Event::Key(key) if key.kind == KeyEventKind::Press => InputEvent::Key(key),
        _ => InputEvent::Ignore,
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(super) enum KeyOwner {
    ModePicker,
    Usage,
    RecoveryChecklist,
    Editor,
    Git,
    Workspace,
    SessionSearch,
    Composer,
    SessionList,
}

#[derive(Default)]
pub(super) struct KeyLayers {
    pub(super) mode_picker: bool,
    pub(super) usage: bool,
    pub(super) recovery_checklist: bool,
    pub(super) editor: bool,
    pub(super) git: bool,
    pub(super) workspace: bool,
    pub(super) session_search: bool,
    pub(super) composer: bool,
}

impl KeyLayers {
    pub(super) fn owner(&self) -> KeyOwner {
        match self {
            Self {
                mode_picker: true, ..
            } => KeyOwner::ModePicker,
            Self { usage: true, .. } => KeyOwner::Usage,
            Self {
                recovery_checklist: true,
                ..
            } => KeyOwner::RecoveryChecklist,
            Self { editor: true, .. } => KeyOwner::Editor,
            Self {
                git: true,
                composer: false,
                ..
            } => KeyOwner::Git,
            Self {
                workspace: true, ..
            } => KeyOwner::Workspace,
            Self {
                session_search: true,
                ..
            } => KeyOwner::SessionSearch,
            Self { composer: true, .. } => KeyOwner::Composer,
            _ => KeyOwner::SessionList,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{InputEvent, KeyLayers, KeyOwner, route};
    use crossterm::event::{Event, KeyCode, KeyEvent, KeyEventKind, KeyModifiers};

    #[test]
    fn key_owner_follows_overlay_and_page_priority() {
        let mut layers = KeyLayers {
            mode_picker: true,
            usage: true,
            recovery_checklist: true,
            editor: true,
            git: true,
            workspace: true,
            session_search: true,
            composer: false,
        };
        assert_eq!(layers.owner(), KeyOwner::ModePicker);
        layers.mode_picker = false;
        assert_eq!(layers.owner(), KeyOwner::Usage);
        layers.usage = false;
        assert_eq!(layers.owner(), KeyOwner::RecoveryChecklist);
        layers.recovery_checklist = false;
        assert_eq!(layers.owner(), KeyOwner::Editor);
        layers.editor = false;
        assert_eq!(layers.owner(), KeyOwner::Git);
        layers.composer = true;
        assert_eq!(layers.owner(), KeyOwner::Workspace);
        layers.workspace = false;
        assert_eq!(layers.owner(), KeyOwner::SessionSearch);
        layers.session_search = false;
        assert_eq!(layers.owner(), KeyOwner::Composer);
        assert_eq!(KeyLayers::default().owner(), KeyOwner::SessionList);
    }

    #[test]
    fn routes_editor_paste_and_only_key_press_events() {
        assert!(matches!(
            route(Event::Paste("text".to_owned()), true),
            InputEvent::Paste(text) if text == "text"
        ));
        assert!(matches!(
            route(Event::Paste("text".to_owned()), false),
            InputEvent::Ignore
        ));
        assert!(matches!(
            route(
                Event::Key(KeyEvent::new(KeyCode::Enter, KeyModifiers::NONE)),
                false
            ),
            InputEvent::Key(_)
        ));
        let mut repeat = KeyEvent::new(KeyCode::Enter, KeyModifiers::NONE);
        repeat.kind = KeyEventKind::Repeat;
        assert!(matches!(
            route(Event::Key(repeat), false),
            InputEvent::Ignore
        ));
        assert!(matches!(
            route(Event::Resize(80, 24), false),
            InputEvent::Ignore
        ));
    }
}
