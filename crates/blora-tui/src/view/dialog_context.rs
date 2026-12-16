// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Adapts modal context to the session that owns side-chat controls.

use super::{DialogId, FrameModel};

fn uses_control_session(dialog: DialogId) -> bool {
    matches!(
        dialog,
        DialogId::Provider | DialogId::Permission | DialogId::Context
    )
}

pub(super) fn inherit_control_session(model: &mut FrameModel<'_>, dialog: DialogId) {
    if !uses_control_session(dialog) {
        return;
    }
    let Some(chat) = model.right_panel.and_then(|panel| panel.control_chat()) else {
        return;
    };
    model.projection = Some(&chat.projection);
    model.permission_mode = chat.permission(model.permission_mode);
}

#[cfg(test)]
mod tests {
    use super::uses_control_session;
    use crate::view::DialogId;

    #[test]
    fn only_control_dialogs_bind_to_the_side_session() {
        for dialog in [DialogId::Provider, DialogId::Permission, DialogId::Context] {
            assert!(uses_control_session(dialog));
        }
        assert!(!uses_control_session(DialogId::Tool));
        assert!(!uses_control_session(DialogId::Git));
    }
}
