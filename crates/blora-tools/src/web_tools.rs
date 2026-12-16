// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Web search and page-fetch execution shared by text and outcome dispatch.

use crate::{ToolServices, arguments::required_str, text_output};
use blora_exec::LocalBackend;
use blora_types::{BloraError, Result};
use serde_json::Value;

fn require_network(backend: &LocalBackend, action: &str) -> Result<()> {
    let policy = backend.policy();
    policy.require(policy.network(), action).map_err(|err| match err {
        BloraError::Policy(reason) => BloraError::Policy(format!(
            "{reason}：网络策略禁止访问。请检查运行模式及宿主网络权限（CLI/daemon：BLORA_NETWORK=1）；跳过审批不等于允许联网。"
        )),
        other => other,
    })
}

pub(super) fn execute(
    backend: &LocalBackend,
    name: &str,
    arguments: &Value,
    services: &ToolServices,
) -> Result<String> {
    match name {
        "web_search" => {
            require_network(backend, "web_search")?;
            let config = services.search.as_ref().ok_or_else(|| {
                if let Some(reason) = &services.search_diagnostic {
                    return BloraError::Other(reason.clone());
                }
                BloraError::Other("web_search is not configured for this agent：请配置搜索后端（CLI/daemon：SEARXNG_URL、BRAVE_SEARCH_API_KEY、TAVILY_API_KEY 或 EXA_API_KEY；SDK：ToolServices.search）".to_owned())
            })?;
            let query = required_str(arguments, "query")?;
            let limit = arguments
                .get("limit")
                .and_then(Value::as_u64)
                .map_or(8, |n| n as usize);
            let hits = blora_web::search(config, query, limit)?;
            Ok(blora_web::format_hits(config.backend, query, &hits))
        }
        "web_fetch" => {
            let url = required_str(arguments, "url")?;
            require_network(backend, &format!("web_fetch {url}"))?;
            let options = services.fetch.as_ref().ok_or_else(|| {
                BloraError::Other("web_fetch is not configured for this agent".to_owned())
            })?;
            let page = blora_web::fetch(url, options)?;
            Ok(format_page(&page, arguments))
        }
        _ => Err(BloraError::Other(format!("unknown web tool: {name}"))),
    }
}

pub fn format_page(page: &blora_web::FetchedPage, arguments: &Value) -> String {
    let body = text_output::page_lines(&page.text, arguments);
    format!(
        "<web_page url=\"{}\" content_type=\"{}\"{}>\n{body}\n</web_page>",
        page.url,
        page.content_type,
        if page.truncated {
            " truncated=\"true\""
        } else {
            ""
        }
    )
}
