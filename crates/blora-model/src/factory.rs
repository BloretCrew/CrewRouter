// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use crate::{
    AnthropicProvider, CrewRouterProvider, GeminiProvider, OpenAiProvider, PassportProvider,
    Provider, ResponsesProvider,
};

/// Build a provider from `BLORA_PROVIDER` or an explicit name.
/// Comma-separated names become a fallback chain (`openai,anthropic`).
#[must_use]
pub fn make_provider(name: &str) -> Box<dyn Provider> {
    let mut chain = make_providers(name);
    if chain.len() == 1 {
        chain.remove(0)
    } else {
        Box::new(FallbackProvider { inner: chain })
    }
}

#[must_use]
pub fn make_providers(name: &str) -> Vec<Box<dyn Provider>> {
    resolve_provider_chain(name, None)
}

/// Model a provider spec uses when the caller does not choose one.
///
/// Passport keeps its canonical model name even before login. Other providers
/// report the default of the concrete provider they resolve to, so callers
/// never need to invent a model name.
#[must_use]
pub fn default_model_for_provider(spec: &str) -> Option<String> {
    let spec = spec.trim();
    let resolved = if spec.is_empty() {
        std::env::var("BLORA_PROVIDER").unwrap_or_else(|_| "blora".to_owned())
    } else {
        spec.to_owned()
    };
    let first = resolved.split(',').next().unwrap_or("").trim();
    if first.is_empty() {
        return None;
    }
    if is_passport_alias(first) {
        return Some(crate::PASSPORT_MODEL_NAME.to_owned());
    }
    make_provider(first).default_model().map(str::to_owned)
}

/// Whether `name` selects Bloret PassPort.
#[must_use]
pub fn is_passport_provider(name: &str) -> bool {
    is_passport_alias(name)
}

fn is_passport_alias(name: &str) -> bool {
    matches!(
        name.to_ascii_lowercase().as_str(),
        "blora" | "passport" | "bloret-passport"
    )
}

/// Resolve the provider chain for an optional logged-in PassPort user.
///
/// Default provider is Bloret PassPort (`blora`). An explicit request or
/// `BLORA_PROVIDER` overrides it. A missing credential or an unconfigured
/// provider resolves to an erroring provider so a run fails with an explicit
/// configuration error instead of a synthetic reply.
#[must_use]
pub fn resolve_provider_chain(requested: &str, user_token: Option<&str>) -> Vec<Box<dyn Provider>> {
    let explicit = !requested.trim().is_empty();
    let spec = if explicit {
        requested.to_owned()
    } else {
        std::env::var("BLORA_PROVIDER").unwrap_or_else(|_| "blora".to_owned())
    };
    let mut out = Vec::new();
    for part in spec.split(',') {
        let part = part.trim();
        if part.is_empty() {
            continue;
        }
        match part.to_ascii_lowercase().as_str() {
            "mock" => out.push(Box::new(UnconfiguredProvider::new(
                "none",
                "mock 供应商已移除；请使用真实供应商（/login 或 /provider）",
            )) as Box<dyn Provider>),
            name if is_passport_alias(name) => out.push(
                user_token
                    .and_then(passport_provider)
                    .unwrap_or_else(|| {
                        Box::new(UnconfiguredProvider::new(
                            "blora",
                            "未登录 Bloret PassPort 且未配置 API Key，请先使用 /login 登录或通过 /provider 配置供应商",
                        ))
                    }),
            ),
            _ => out.push(one(part)),
        }
    }
    if out.is_empty() {
        out.push(Box::new(UnconfiguredProvider::new(
            "none",
            "未配置任何可用的模型供应商，请先使用 /login 登录或通过 /provider 配置供应商",
        )));
    }
    out
}

fn passport_provider(user_token: &str) -> Option<Box<dyn Provider>> {
    let user_token = user_token.trim();
    if user_token.is_empty() {
        return None;
    }
    Some(Box::new(PassportProvider::from_bearer(user_token)))
}

fn one(kind: &str) -> Box<dyn Provider> {
    if kind.eq_ignore_ascii_case("crewrouter") {
        if let Ok(Some(connection)) = blora_crewrouter::load_connection() {
            return Box::new(CrewRouterProvider::new(connection));
        }
        return Box::new(InvalidCrewRouterProvider);
    }
    if let Some(saved) = blora_catalog::find_saved(kind) {
        return saved_provider(&saved);
    }
    match kind.to_ascii_lowercase().as_str() {
        "anthropic" | "claude" => AnthropicProvider::from_env()
            .map(|provider| Box::new(provider) as Box<dyn Provider>)
            .unwrap_or_else(|err| {
                Box::new(UnconfiguredProvider::new(
                    "anthropic",
                    format!("Anthropic 供应商未配置或不可用：{err}"),
                ))
            }),
        "responses" => ResponsesProvider::from_env()
            .map(|provider| Box::new(provider) as Box<dyn Provider>)
            .unwrap_or_else(|err| {
                Box::new(UnconfiguredProvider::new(
                    "responses",
                    format!("Responses 供应商未配置或不可用：{err}"),
                ))
            }),
        "gemini" | "google" => GeminiProvider::from_env()
            .map(|provider| Box::new(provider) as Box<dyn Provider>)
            .unwrap_or_else(|err| {
                Box::new(UnconfiguredProvider::new(
                    "gemini",
                    format!("Gemini 供应商未配置或不可用：{err}"),
                ))
            }),
        other => OpenAiProvider::from_env()
            .map(|provider| Box::new(provider) as Box<dyn Provider>)
            .unwrap_or_else(|err| {
                Box::new(UnconfiguredProvider::new(
                    other,
                    format!("供应商 {other} 未配置或不可用：{err}"),
                ))
            }),
    }
}

struct UnconfiguredProvider {
    name: String,
    message: String,
}

impl UnconfiguredProvider {
    fn new(name: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            name: name.into(),
            message: message.into(),
        }
    }
}

impl Provider for UnconfiguredProvider {
    fn name(&self) -> &str {
        &self.name
    }

    fn complete(
        &self,
        _: &crate::CompletionRequest,
        _: &blora_types::CancelToken,
        _: &mut dyn FnMut(crate::StreamEvent) -> blora_types::Result<()>,
    ) -> blora_types::Result<crate::Completion> {
        Err(blora_types::BloraError::provider(self.message.clone()))
    }
}

struct InvalidCrewRouterProvider;
impl Provider for InvalidCrewRouterProvider {
    fn name(&self) -> &str {
        "crewrouter"
    }
    fn complete(
        &self,
        _: &crate::CompletionRequest,
        _: &blora_types::CancelToken,
        _: &mut dyn FnMut(crate::StreamEvent) -> blora_types::Result<()>,
    ) -> blora_types::Result<crate::Completion> {
        Err(blora_types::BloraError::provider(
            "未连接 CrewRouter：请在供应商列表中配置实例地址和 API Key",
        ))
    }
}

fn saved_provider(saved: &blora_catalog::SavedProvider) -> Box<dyn Provider> {
    let Some(model) = saved.models.first().map(|model| model.id.clone()) else {
        return Box::new(UnconfiguredProvider::new(
            saved.id.clone(),
            format!(
                "供应商 {} 尚未获取模型列表，请重新选择并刷新模型",
                saved.name
            ),
        ));
    };
    let openai_base = blora_catalog::openai_base_candidates(&saved.base_url)
        .into_iter()
        .find(|base| base.ends_with("/v1"))
        .unwrap_or_else(|| saved.base_url.clone());
    match saved.format {
        blora_catalog::MessageFormat::Anthropic => Box::new(AnthropicProvider {
            base_url: saved.base_url.clone(),
            api_key: saved.api_key.clone(),
            model: model.to_owned(),
        }),
        blora_catalog::MessageFormat::Gemini => Box::new(GeminiProvider {
            api_key: saved.api_key.clone(),
            model: model.to_owned(),
            base_url: saved.base_url.clone(),
        }),
        blora_catalog::MessageFormat::Responses => Box::new(ResponsesProvider {
            base_url: openai_base,
            api_key: saved.api_key.clone(),
            model: model.to_owned(),
        }),
        blora_catalog::MessageFormat::Openai => Box::new(OpenAiProvider::with_identity(
            saved.id.clone(),
            openai_base,
            saved.api_key.clone(),
            model,
        )),
    }
}

struct FallbackProvider {
    inner: Vec<Box<dyn Provider>>,
}

impl Provider for FallbackProvider {
    fn name(&self) -> &str {
        self.inner
            .first()
            .map(AsRef::as_ref)
            .map(Provider::name)
            .unwrap_or("none")
    }

    fn default_model(&self) -> Option<&str> {
        self.inner
            .first()
            .and_then(|provider| provider.default_model())
    }

    fn complete(
        &self,
        request: &crate::CompletionRequest,
        cancel: &blora_types::CancelToken,
        on_event: &mut dyn FnMut(crate::StreamEvent) -> blora_types::Result<()>,
    ) -> blora_types::Result<crate::Completion> {
        let mut last = None;
        for (index, provider) in self.inner.iter().enumerate() {
            match provider.complete(request, cancel, on_event) {
                Ok(completion) => return Ok(completion),
                Err(blora_types::BloraError::Cancelled) => {
                    return Err(blora_types::BloraError::Cancelled);
                }
                Err(err) if index + 1 < self.inner.len() => last = Some(err),
                Err(err) => return Err(err),
            }
        }
        Err(last.unwrap_or_else(|| blora_types::BloraError::provider("no providers configured")))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn empty_request() -> crate::CompletionRequest {
        crate::CompletionRequest {
            model: String::new(),
            messages: Vec::new(),
            tools: Vec::new(),
            max_output_tokens: None,
            cache_key: None,
            response_format: None,
            tool_choice: None,
            capabilities: Default::default(),
        }
    }

    #[test]
    fn mock_provider_is_rejected_with_a_configuration_error() {
        for requested in ["mock", "MOCK"] {
            let chain = resolve_provider_chain(requested, None);
            let error = chain[0]
                .complete(
                    &empty_request(),
                    &blora_types::CancelToken::new(),
                    &mut |_| Ok(()),
                )
                .unwrap_err();
            assert!(
                matches!(error, blora_types::BloraError::Provider(_)),
                "{error:?}"
            );
            assert!(error.to_string().contains("mock"), "{error}");
        }
    }

    #[test]
    fn passport_spec_reports_its_canonical_model() {
        assert_eq!(
            default_model_for_provider("passport").as_deref(),
            Some(crate::PASSPORT_MODEL_NAME)
        );
        assert_eq!(
            default_model_for_provider("blora").as_deref(),
            Some(crate::PASSPORT_MODEL_NAME)
        );
    }

    #[test]
    fn comma_chain_uses_first_name() {
        let chain = make_providers("openai,anthropic");
        assert_eq!(chain.len(), 2);
        assert_eq!(chain[0].name(), "openai");
    }

    #[test]
    fn logged_in_user_defaults_to_blora() {
        let chain = resolve_provider_chain("", Some("tok"));
        assert_eq!(chain.len(), 1);
        assert_eq!(chain[0].name(), "blora");
    }

    #[test]
    fn logged_in_user_keeps_explicit_provider() {
        // Explicit non-blora request wins over the login default.
        let chain = resolve_provider_chain("openai", Some("tok"));
        assert_eq!(chain[0].name(), "openai");
    }

    #[test]
    fn anonymous_session_reports_configuration_error_instead_of_a_synthetic_reply() {
        let chain = resolve_provider_chain("blora", None);
        assert_eq!(chain[0].name(), "blora");
        let err = chain[0]
            .complete(
                &empty_request(),
                &blora_types::CancelToken::new(),
                &mut |_| Ok(()),
            )
            .unwrap_err();
        assert!(
            matches!(err, blora_types::BloraError::Provider(_)),
            "{err:?}"
        );
    }

    #[test]
    fn blora_alias_names_resolve() {
        for name in ["blora", "passport", "bloret-passport"] {
            let chain = resolve_provider_chain(name, Some("tok"));
            assert_eq!(chain[0].name(), "blora", "alias {name}");
        }
    }
}
