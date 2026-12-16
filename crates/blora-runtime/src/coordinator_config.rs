// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Runtime context-compilation configuration mapping.

use super::*;

pub(super) fn resolve_run_model(
    options: &RunOptions,
    projection: &SessionProjection,
    provider: &dyn Provider,
    configured_default: Option<String>,
) -> String {
    if !options.model.trim().is_empty() {
        options.model.clone()
    } else if let Some(saved) = projection
        .model
        .as_deref()
        .filter(|model| !model.trim().is_empty())
    {
        saved.to_owned()
    } else if let Some(default) = configured_default.filter(|model| !model.trim().is_empty()) {
        default
    } else if blora_model::is_passport_provider(provider.name()) {
        // PassPort pins one upstream model, including before login.
        blora_model::PASSPORT_MODEL_NAME.to_owned()
    } else {
        provider.default_model().unwrap_or_default().to_owned()
    }
}

impl Runtime {
    pub(super) fn provider_chain(
        &self,
        options: &RunOptions,
        requested: &str,
    ) -> Result<Vec<Box<dyn Provider>>> {
        #[cfg(test)]
        if let Some(provider) = self.test_provider.lock().unwrap().clone() {
            return Ok(vec![Box::new(SharedProvider(provider))]);
        }
        match &self.config.provider {
            ProviderSource::FromEnvironment => Ok(resolve_provider_chain(
                requested,
                options.passport_user_token.as_deref(),
            )),
            ProviderSource::Explicit(provider) => {
                Ok(vec![Box::new(SharedProvider(provider.clone()))])
            }
            ProviderSource::Chain(providers) => Ok(providers
                .iter()
                .map(|provider| Box::new(SharedProvider(provider.clone())) as Box<dyn Provider>)
                .collect()),
            ProviderSource::Disabled => Err(BloraError::Provider(
                "no model provider is configured for this SDK agent".to_owned(),
            )),
        }
    }

    pub(super) fn compile_options(&self) -> CompileOptions {
        let (home, use_env_home) = match &self.config.home {
            HomeMode::EnvironmentDefault => (None, self.config.inherit_env),
            HomeMode::Explicit(path) => (Some(path.clone()), false),
            HomeMode::Disabled => (None, false),
        };
        CompileOptions {
            include_rules: self.config.context.include_rules
                && self.config.features.workspace_rules,
            include_skills: self.config.context.include_skills && self.config.features.skills,
            include_memory: self.config.context.include_memory && self.config.features.memory,
            home: self.config.context.home.clone().or(home),
            use_env_home,
            stable_prompt: self.config.prompt.system.clone(),
            mode_label: self.config.prompt.mode_label.clone(),
            ..CompileOptions::default()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn options(model: &str) -> RunOptions {
        RunOptions {
            model: model.to_owned(),
            auto_approve: false,
            interactive: false,
            max_turns: DEFAULT_MAX_TURNS,
            provider: String::new(),
            read_only: false,
            worktree: false,
            passport_user_token: None,
            permission: None,
            can_ask: false,
            attachments: Vec::new(),
            output_schema: None,
            tool_allowlist: None,
            tool_denylist: std::collections::BTreeSet::new(),
            model_token_limits: Default::default(),
            recap: None,
            internal: false,
        }
    }

    fn openai(model: &str) -> blora_model::OpenAiProvider {
        blora_model::OpenAiProvider::with_identity(
            "openai",
            "https://api.example.com/v1",
            "test-key",
            model,
        )
    }

    #[test]
    fn run_model_prefers_explicit_then_session_then_provider_defaults() {
        let mut projection = SessionProjection::default();
        let provider = openai("provider-model");
        assert_eq!(
            resolve_run_model(&options("explicit"), &projection, &provider, None),
            "explicit"
        );
        projection.model = Some("saved".to_owned());
        assert_eq!(
            resolve_run_model(
                &options(""),
                &projection,
                &provider,
                Some("configured-model".to_owned())
            ),
            "saved"
        );
        projection.model = None;
        assert_eq!(
            resolve_run_model(
                &options(""),
                &projection,
                &provider,
                Some("configured-model".to_owned())
            ),
            "configured-model"
        );
        assert_eq!(
            resolve_run_model(&options(""), &projection, &provider, None),
            "provider-model"
        );
        assert_eq!(
            resolve_run_model(&options(""), &projection, &provider, Some("  ".to_owned())),
            "provider-model"
        );

        let passport = blora_model::PassportProvider::from_bearer("token");
        assert_eq!(
            resolve_run_model(&options(""), &projection, &passport, None),
            blora_model::PASSPORT_MODEL_NAME
        );
        let unconfigured = blora_model::resolve_provider_chain("blora", None).remove(0);
        assert_eq!(
            resolve_run_model(&options(""), &projection, unconfigured.as_ref(), None),
            blora_model::PASSPORT_MODEL_NAME
        );
    }
}
