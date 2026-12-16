// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use super::*;

pub(super) fn refresh_environment(environment: &mut EnvSnapshot, session: &SessionProjection) {
    environment.shell_cwd = session
        .shell_cwd
        .clone()
        .filter(|cwd| !cwd.is_empty())
        .unwrap_or_else(|| ".".to_owned());
    environment.plan = render_plan(session);
    environment.compactions = session.compaction_count;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn session_snapshot_refreshes_only_dynamic_run_environment_fields() {
        let mut environment = EnvSnapshot {
            shell_cwd: "old/path".to_owned(),
            permission_mode: "auto".to_owned(),
            compactions: 99,
            ..EnvSnapshot::default()
        };
        let mut session = SessionProjection::default();
        session.shell_cwd = Some("nested".to_owned());
        session.compaction_count = 3;
        refresh_environment(&mut environment, &session);
        assert_eq!(environment.shell_cwd, "nested");
        assert_eq!(environment.compactions, 3);
        assert_eq!(environment.permission_mode, "auto");

        session.shell_cwd = Some(String::new());
        refresh_environment(&mut environment, &session);
        assert_eq!(environment.shell_cwd, ".");
    }
}
