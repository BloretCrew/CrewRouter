// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use super::*;

pub(crate) fn fallback_username(workspace: &std::path::Path) -> String {
    if let Ok(output) = std::process::Command::new("git")
        .args(["config", "user.name"])
        .current_dir(workspace)
        .output()
        && output.status.success()
    {
        let name = String::from_utf8_lossy(&output.stdout).trim().to_owned();
        if !name.is_empty() {
            return name;
        }
    }
    ["USER", "USERNAME", "LOGNAME"]
        .into_iter()
        .find_map(|key| {
            std::env::var(key)
                .ok()
                .map(|value| value.trim().to_owned())
                .filter(|value| !value.is_empty())
        })
        .unwrap_or_else(|| "you".to_owned())
}

pub(crate) struct PassportStartup {
    pub(crate) token: Option<String>,
    pub(crate) username: String,
    pub(crate) error: Option<String>,
}

pub(crate) fn startup_passport(runtime: &Runtime) -> PassportStartup {
    let mut startup = PassportStartup {
        token: None,
        username: "you".to_owned(),
        error: None,
    };
    if let Ok(users) = runtime.list_users() {
        for user in &users {
            match usable_passport_token(runtime, user) {
                Ok(Some(token)) => {
                    startup.token = Some(token);
                    startup.username = crate::slash_outcome::passport_display_name(user)
                        .unwrap_or_else(|| "you".to_owned());
                    break;
                }
                Ok(None) => {}
                Err(error) => {
                    startup.error = Some(format!("检查账号失败：{error}；请重试登录"));
                }
            }
        }
    }
    startup
}

#[cfg(test)]
mod tests {
    use super::*;
    use blora_storage::{CreateSession, SqliteStore};
    use blora_types::Mode;

    #[test]
    fn startup_uses_first_account_with_a_usable_token() {
        let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
        let expires_at = chrono::Utc::now() + chrono::Duration::hours(1);
        runtime
            .upsert_passport_user(
                "expired",
                None,
                None,
                None,
                Some("old"),
                None,
                Some(chrono::Utc::now() - chrono::Duration::hours(1)),
            )
            .unwrap();
        runtime
            .upsert_passport_user(
                "active",
                Some("Active User"),
                None,
                None,
                Some("usable"),
                None,
                Some(expires_at),
            )
            .unwrap();

        let startup = startup_passport(&runtime);

        assert_eq!(startup.token.as_deref(), Some("usable"));
        assert_eq!(startup.username, "Active User");
        assert_eq!(startup.error, None);
    }

    #[test]
    fn startup_without_accounts_keeps_default_identity_and_no_error() {
        let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
        let _ = runtime
            .create_session(CreateSession {
                title: None,
                workspace_path: ".".to_owned(),
                mode: Mode::Code,
                parent_session_id: None,
            })
            .unwrap();

        let startup = startup_passport(&runtime);

        assert_eq!(startup.token, None);
        assert_eq!(startup.username, "you");
        assert_eq!(startup.error, None);
    }
}
