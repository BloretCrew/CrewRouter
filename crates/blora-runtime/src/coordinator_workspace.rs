// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Workspace inspection and Git operations exposed by the runtime.

use super::*;

impl Runtime {
    /// Branch, line counts, ahead/behind, and stashes for the header indicator.
    /// Does not list files or load the diff and log.
    pub fn git_indicator(&self, path: &std::path::Path) -> Result<blora_exec::GitIndicator> {
        let policy = Policy::new(path, true)?;
        LocalBackend::new(policy).git_indicator()
    }

    pub fn git_file_diff(&self, path: &std::path::Path, file: &str) -> Result<String> {
        LocalBackend::new(Policy::new(path, true)?).git_file_diff(file)
    }

    pub fn git_log(&self, path: &std::path::Path) -> Result<String> {
        LocalBackend::new(Policy::new(path, true)?).git_log()
    }

    pub fn workspace_info(&self, path: &std::path::Path) -> Result<WorkspaceInfo> {
        let policy = Policy::new(path, true)?;
        let backend = LocalBackend::new(policy);
        let files = backend.list_dir(".").unwrap_or_default();
        let entries = files
            .lines()
            .filter(|line| !line.is_empty())
            .map(ToOwned::to_owned)
            .collect();
        Ok(WorkspaceInfo {
            path: path.display().to_string(),
            files,
            entries,
            git_status: backend.git_status().unwrap_or_else(|err| err.to_string()),
            git_branch_counts: backend.git_branch_counts().unwrap_or_default(),
            git_diff: backend.git_diff().unwrap_or_else(|err| err.to_string()),
            git_numstat: backend.git_numstat().unwrap_or_default(),
            git_log: backend.git_log().unwrap_or_else(|err| err.to_string()),
            git_branch: backend.git_branch().unwrap_or_else(|err| err.to_string()),
            git_stashes: backend.git_stashes().unwrap_or_default(),
        })
    }

    /// Names in one workspace directory. Directory names end with `/`.
    /// `path` is relative to the workspace and cannot escape it.
    pub fn list_workspace_entries(
        &self,
        workspace: &std::path::Path,
        path: &str,
    ) -> Result<Vec<String>> {
        let policy = Policy::new(workspace, true)?;
        let backend = LocalBackend::new(policy);
        let requested = if path.trim().is_empty() {
            "."
        } else {
            path.trim()
        };
        let text = backend.list_dir(requested)?;
        Ok(text
            .lines()
            .filter(|line| !line.is_empty())
            .map(ToOwned::to_owned)
            .collect())
    }

    pub fn generate_git_commit_message(
        &self,
        path: &std::path::Path,
        options: &RunOptions,
    ) -> Result<String> {
        let backend = LocalBackend::new(Policy::new(path, true)?);
        let context = backend.git_commit_context()?;
        self.generate_git_commit_message_from_context(&context, options)
    }

    pub fn generate_git_commit_message_selected(
        &self,
        path: &std::path::Path,
        files: &[String],
        options: &RunOptions,
    ) -> Result<String> {
        if files.is_empty() {
            return Err(BloraError::Other("请选择至少一个文件".to_owned()));
        }
        let backend = LocalBackend::new(Policy::new(path, true)?);
        let context = files
            .iter()
            .map(|file| {
                backend
                    .git_file_diff(file)
                    .map(|diff| format!("File: {file}\n{diff}"))
            })
            .collect::<Result<Vec<_>>>()?
            .join("\n");
        self.generate_git_commit_message_from_context(&context, options)
    }

    fn generate_git_commit_message_from_context(
        &self,
        context: &str,
        options: &RunOptions,
    ) -> Result<String> {
        let providers = self.provider_chain(options, &options.provider)?;
        let provider = &providers[0];
        let model = config::resolve_run_model(
            options,
            &SessionProjection::default(),
            provider.as_ref(),
            self.config.default_model(),
        );
        let request = CompletionRequest {
            model,
            messages: vec![
                ChatMessage::text(
                    "system",
                    "根据 Git 变更生成简洁准确的中文提交信息，仅输出一行提交主题，不要解释或使用 Markdown；不要猜测未展示的文件内容。",
                ),
                ChatMessage::text("user", context),
            ],
            max_output_tokens: Some(100),
            ..CompletionRequest::default()
        };
        let mut streamed = String::new();
        let completion = provider.complete(&request, &CancelToken::new(), &mut |event| {
            if let StreamEvent::TextDelta(delta) = event {
                streamed.push_str(&delta);
            }
            Ok(())
        })?;
        let text = if completion.text.trim().is_empty() {
            streamed.as_str()
        } else {
            completion.text.as_str()
        };
        let message = text
            .lines()
            .find(|line| !line.trim().is_empty())
            .unwrap_or("")
            .trim()
            .trim_matches(['\"', '`'])
            .to_owned();
        if message.is_empty() {
            return Err(BloraError::Provider("模型未生成提交信息".to_owned()));
        }
        Ok(message)
    }

    pub fn git_sync(&self, path: &std::path::Path, pull: bool) -> Result<String> {
        let backend = LocalBackend::new(Policy::new(path, true)?);
        backend.git_sync(pull)
    }

    pub fn git_commit_selected(
        &self,
        path: &std::path::Path,
        message: &str,
        selected: &[String],
    ) -> Result<String> {
        let backend = LocalBackend::new(Policy::new(path, true)?);
        backend.git_commit_selected(message, selected)
    }
}
