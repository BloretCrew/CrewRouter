// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

pub(super) fn child_was_cancelled(
    status: Option<blora_types::RunStatus>,
    token: bool,
    agent: Option<&str>,
) -> bool {
    match status {
        Some(blora_types::RunStatus::Cancelled) => true,
        Some(blora_types::RunStatus::Completed | blora_types::RunStatus::Failed) => false,
        _ => token || agent == Some("cancelled"),
    }
}

#[cfg(test)]
mod tests {
    use blora_types::{CancelToken, RunStatus};

    use super::child_was_cancelled;

    #[test]
    fn child_token_observes_parent_without_cancelling_parent() {
        let parent = CancelToken::new();
        let child = parent.child();
        assert!(!child.is_cancelled());
        child.cancel();
        assert!(child.is_cancelled());
        assert!(!parent.is_cancelled());
        let child = parent.child();
        parent.cancel();
        assert!(child.is_cancelled());
    }

    #[test]
    fn terminal_run_status_overrides_token_fallback() {
        assert!(child_was_cancelled(
            Some(RunStatus::Cancelled),
            false,
            Some("completed")
        ));
        assert!(!child_was_cancelled(
            Some(RunStatus::Completed),
            true,
            Some("cancelled")
        ));
        assert!(!child_was_cancelled(Some(RunStatus::Failed), true, None));
        assert!(child_was_cancelled(None, false, Some("cancelled")));
        assert!(child_was_cancelled(None, true, None));
        assert!(!child_was_cancelled(None, false, Some("running")));
    }
}
