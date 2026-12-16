// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Web search over configured APIs and a keyless DuckDuckGo fallback.

use crate::search_http::{
    agent, checked_query, protocol, read_json, read_mcp, read_text, retryable_search_error,
};
use std::{
    sync::atomic::{AtomicUsize, Ordering},
    time::Duration,
};

use blora_types::{BloraError, Result};
use serde_json::{Value, json};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SearchBackend {
    DuckDuckGo,
    ExaKeyless,
    ParallelKeyless,
    Searxng,
    Brave,
    Tavily,
    Exa,
}

impl SearchBackend {
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::DuckDuckGo => "duckduckgo",
            Self::ExaKeyless => "exa-keyless",
            Self::ParallelKeyless => "parallel-keyless",
            Self::Searxng => "searxng",
            Self::Brave => "brave",
            Self::Tavily => "tavily",
            Self::Exa => "exa",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value.trim().to_ascii_lowercase().as_str() {
            "duckduckgo" | "ddgs" => Some(Self::DuckDuckGo),
            "exa-keyless" => Some(Self::ExaKeyless),
            "parallel-keyless" => Some(Self::ParallelKeyless),
            "searxng" => Some(Self::Searxng),
            "brave" => Some(Self::Brave),
            "tavily" => Some(Self::Tavily),
            "exa" => Some(Self::Exa),
            _ => None,
        }
    }
}

/// Backend plus credentials, normally read from the environment.
#[derive(Clone)]
pub struct SearchConfig {
    pub backend: SearchBackend,
    /// API key, or the SearXNG base URL for [`SearchBackend::Searxng`].
    pub credential: String,
    /// Override of the vendor endpoint (tests, self-hosted proxies).
    pub endpoint: Option<String>,
}

impl std::fmt::Debug for SearchConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SearchConfig")
            .field("backend", &self.backend)
            .finish_non_exhaustive()
    }
}

const SETUP_HINT: &str = "web_search is not configured. Set one of: SEARXNG_URL (self-hosted SearXNG with JSON output enabled), BRAVE_SEARCH_API_KEY, TAVILY_API_KEY, or EXA_API_KEY. Without credentials, Blora uses the anonymous DuckDuckGo backend. BLORA_SEARCH_BACKEND picks a configured backend when several are set. web_fetch still works for known URLs.";

impl SearchConfig {
    /// Pick a backend from the environment. `BLORA_SEARCH_BACKEND` forces one;
    /// otherwise the first configured backend wins in the order SearXNG, Brave,
    /// Tavily, Exa, then anonymous DuckDuckGo.
    pub fn from_env() -> Result<Self> {
        Self::from_lookup(|name| {
            std::env::var(name)
                .ok()
                .map(|value| value.trim().to_owned())
                .filter(|value| !value.is_empty())
        })
    }

    pub fn from_lookup(get: impl Fn(&str) -> Option<String>) -> Result<Self> {
        let credential = |backend: SearchBackend| -> Option<String> {
            let name = match backend {
                SearchBackend::DuckDuckGo
                | SearchBackend::ExaKeyless
                | SearchBackend::ParallelKeyless => return None,
                SearchBackend::Searxng => "SEARXNG_URL",
                SearchBackend::Brave => "BRAVE_SEARCH_API_KEY",
                SearchBackend::Tavily => "TAVILY_API_KEY",
                SearchBackend::Exa => "EXA_API_KEY",
            };
            get(name)
        };
        let endpoint = get("BLORA_SEARCH_ENDPOINT");
        if let Some(forced) =
            get("BLORA_SEARCH_BACKEND").filter(|v| !v.eq_ignore_ascii_case("auto"))
        {
            let backend = SearchBackend::parse(&forced).ok_or_else(|| {
                BloraError::Other(
                    "unknown BLORA_SEARCH_BACKEND; use duckduckgo, searxng, brave, tavily, or exa"
                        .into(),
                )
            })?;
            if matches!(
                backend,
                SearchBackend::DuckDuckGo
                    | SearchBackend::ExaKeyless
                    | SearchBackend::ParallelKeyless
            ) {
                return Ok(Self {
                    backend,
                    credential: String::new(),
                    endpoint: None,
                });
            }
            let credential = credential(backend).ok_or_else(|| {
                BloraError::Other(format!(
                    "BLORA_SEARCH_BACKEND={} but its credential is missing. {SETUP_HINT}",
                    backend.as_str()
                ))
            })?;
            return Ok(Self {
                backend,
                credential,
                endpoint,
            });
        }
        for backend in [
            SearchBackend::Searxng,
            SearchBackend::Brave,
            SearchBackend::Tavily,
            SearchBackend::Exa,
        ] {
            if let Some(credential) = credential(backend) {
                return Ok(Self {
                    backend,
                    credential,
                    endpoint,
                });
            }
        }
        Ok(Self {
            backend: SearchBackend::DuckDuckGo,
            credential: String::new(),
            endpoint: None,
        })
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SearchHit {
    pub title: String,
    pub url: String,
    pub snippet: String,
}

/// Run one query and return up to `limit` hits.
pub fn search(config: &SearchConfig, query: &str, limit: usize) -> Result<Vec<SearchHit>> {
    search_with_timeout(config, query, limit, Duration::from_secs(20))
}

/// Run one configured search within the caller's remaining budget.
pub fn search_with_timeout(
    config: &SearchConfig,
    query: &str,
    limit: usize,
    timeout: Duration,
) -> Result<Vec<SearchHit>> {
    let query = checked_query(query)?;
    let limit = limit.clamp(1, 20);
    let agent = agent(timeout)?;
    let endpoint = |default: &str| {
        config
            .endpoint
            .clone()
            .unwrap_or_else(|| default.to_owned())
    };
    let limit_text = limit.to_string();
    let result = match config.backend {
        SearchBackend::DuckDuckGo => agent
            .get(&endpoint("https://html.duckduckgo.com/html/").replace("/html/", "/"))
            .query("q", query)
            .set("Accept", "text/html")
            .call(),
        SearchBackend::Searxng => {
            let base = config
                .endpoint
                .clone()
                .unwrap_or_else(|| config.credential.clone());
            agent
                .get(&format!("{}/search", base.trim_end_matches('/')))
                .query("q", query)
                .query("format", "json")
                .set("Accept", "application/json")
                .call()
        }
        SearchBackend::Brave => agent
            .get(&endpoint("https://api.search.brave.com/res/v1/web/search"))
            .query("q", query)
            .query("count", &limit_text)
            .set("Accept", "application/json")
            .set("X-Subscription-Token", &config.credential)
            .call(),
        SearchBackend::Tavily => agent
            .post(&endpoint("https://api.tavily.com/search"))
            .set("Authorization", &format!("Bearer {}", config.credential))
            .send_json(json!({"query": query, "max_results": limit})),
        SearchBackend::Exa => agent
            .post(&endpoint("https://api.exa.ai/search"))
            .set("x-api-key", &config.credential)
            .send_json(json!({
                "query": query,
                "numResults": limit,
                "contents": {"text": {"maxCharacters": 400}}
            })),
        SearchBackend::ExaKeyless => agent
            .post(&endpoint("https://mcp.exa.ai/mcp"))
            .set("Accept", "application/json, text/event-stream")
            .set("Content-Type", "application/json")
            .send_json(json!({
                "jsonrpc":"2.0","id":1,"method":"tools/call",
                "params":{"name":"web_search_exa","arguments":{"query":query,"numResults":limit}}
            })),
        SearchBackend::ParallelKeyless => agent
            .post(&endpoint("https://search.parallel.ai/mcp"))
            .set("Accept", "application/json, text/event-stream")
            .set("Content-Type", "application/json")
            .send_json(json!({
                "jsonrpc":"2.0","id":1,"method":"tools/call",
                "params":{"name":"web_search","arguments":{"objective":query,"search_queries":[query],"session_id":"blora-keyless"}}
            })),
    };
    let body = if config.backend == SearchBackend::DuckDuckGo {
        read_text(config.backend.as_str(), result)?
    } else if matches!(
        config.backend,
        SearchBackend::ExaKeyless | SearchBackend::ParallelKeyless
    ) {
        read_mcp(config.backend.as_str(), result)?
    } else {
        read_json(config.backend.as_str(), result)?
    };
    if config.backend == SearchBackend::DuckDuckGo {
        let html = body.as_str().ok_or_else(protocol)?;
        let mut hits = parse_duckduckgo(html)?;
        hits.truncate(limit);
        return Ok(hits);
    }
    if matches!(
        config.backend,
        SearchBackend::ExaKeyless | SearchBackend::ParallelKeyless
    ) {
        return parse_mcp_hits(&body, config.backend, limit);
    }
    if !body.is_object() || !body["error"].is_null() {
        return Err(protocol());
    }
    let results = if config.backend == SearchBackend::Brave {
        &body["web"]["results"]
    } else {
        &body["results"]
    };
    let list = results.as_array().ok_or_else(protocol)?;
    let mut hits = parse_hits(config.backend, &body);
    if !list.is_empty() && hits.is_empty() {
        return Err(protocol());
    }
    hits.truncate(limit);
    Ok(hits)
}

fn parse_mcp_hits(body: &Value, _backend: SearchBackend, limit: usize) -> Result<Vec<SearchHit>> {
    if !body.is_object() || !body["error"].is_null() {
        return Err(protocol());
    }
    let content = body["result"]["content"].as_array().ok_or_else(protocol)?;
    let mut hits = Vec::new();
    for block in content {
        let Some(text) = block["text"].as_str() else {
            continue;
        };
        if let Ok(value) = serde_json::from_str::<Value>(text) {
            collect_mcp_items(&value, &mut hits);
        } else {
            collect_markdown_links(text, &mut hits);
        }
    }
    if hits.is_empty() && content.iter().any(|item| item["type"] == "text") {
        return Err(protocol());
    }
    hits.truncate(limit);
    Ok(hits)
}

fn collect_mcp_items(value: &Value, hits: &mut Vec<SearchHit>) {
    if let Some(items) = value.as_array() {
        for item in items {
            collect_mcp_items(item, hits);
        }
    } else if value.is_object() {
        if let Some(found) = hit(
            value,
            value["snippet"]
                .as_str()
                .or_else(|| value["text"].as_str())
                .unwrap_or(""),
        ) {
            hits.push(found);
        } else if let Some(object) = value.as_object() {
            for child in object.values() {
                collect_mcp_items(child, hits);
            }
        }
    }
}

fn collect_markdown_links(text: &str, hits: &mut Vec<SearchHit>) {
    let mut rest = text;
    while let Some(open) = rest.find("](") {
        let title_start = rest[..open].rfind('[').map_or(open, |at| at + 1);
        let Some(close) = rest[open + 2..].find(')') else {
            break;
        };
        let title = &rest[title_start..open];
        let url = &rest[open + 2..open + 2 + close];
        if let Some(found) = hit(&json!({"title":title,"url":url}), "") {
            hits.push(found);
        }
        rest = &rest[open + 2 + close + 1..];
    }
}

fn parse_hits(backend: SearchBackend, body: &Value) -> Vec<SearchHit> {
    let (list, snippet_keys): (Option<&Vec<Value>>, &[&str]) = match backend {
        SearchBackend::DuckDuckGo => return Vec::new(),
        SearchBackend::ExaKeyless | SearchBackend::ParallelKeyless => return Vec::new(),
        SearchBackend::Searxng => (body["results"].as_array(), &["content"]),
        SearchBackend::Brave => (body["web"]["results"].as_array(), &["description"]),
        SearchBackend::Tavily => (body["results"].as_array(), &["content"]),
        SearchBackend::Exa => (body["results"].as_array(), &["summary", "text"]),
    };
    list.into_iter()
        .flatten()
        .filter_map(|item| {
            let snippet = snippet_keys
                .iter()
                .find_map(|key| item[*key].as_str())
                .unwrap_or("");
            hit(item, snippet)
        })
        .collect()
}

static KEYLESS_CURSOR: AtomicUsize = AtomicUsize::new(0);

/// Query a rotating set of anonymous public search services. The round-robin
/// start is process-local, and each call has a single caller-supplied deadline.
pub fn search_keyless_with_timeout(
    query: &str,
    limit: usize,
    timeout: Duration,
) -> Result<Vec<SearchHit>> {
    search_keyless_checked(query, limit, timeout, &|| Ok(()))
}

/// Query anonymous search services while rechecking the caller's authorization
/// before each request.
pub fn search_keyless_checked(
    query: &str,
    limit: usize,
    timeout: Duration,
    authorize: &dyn Fn() -> Result<()>,
) -> Result<Vec<SearchHit>> {
    let query = checked_query(query)?;
    if timeout.is_zero() {
        return Err(crate::search_http::timed_out());
    }
    let backends = [
        SearchBackend::DuckDuckGo,
        SearchBackend::ExaKeyless,
        SearchBackend::ParallelKeyless,
    ];
    let start = KEYLESS_CURSOR.fetch_add(1, Ordering::Relaxed) % backends.len();
    let deadline = std::time::Instant::now() + timeout.min(Duration::from_secs(300));
    let mut last_error = None;
    for offset in 0..backends.len() {
        authorize()?;
        let remaining = deadline.saturating_duration_since(std::time::Instant::now());
        if remaining.is_zero() {
            break;
        }
        let backend = backends[(start + offset) % backends.len()];
        let config = SearchConfig {
            backend,
            credential: String::new(),
            endpoint: None,
        };
        match search_with_timeout(
            &config,
            query,
            limit,
            remaining / (backends.len() - offset) as u32,
        ) {
            Ok(hits) => return Ok(hits),
            Err(error) if retryable_search_error(&error) => last_error = Some(error),
            Err(error) => return Err(error),
        }
    }
    Err(last_error.unwrap_or_else(crate::search_http::timed_out))
}

fn parse_duckduckgo(html: &str) -> Result<Vec<SearchHit>> {
    let mut hits = Vec::new();
    let mut rest = html;
    while let Some(start) = rest.find("class=\"result__a\"") {
        rest = &rest[start..];
        let Some(tag_end) = rest.find('>') else {
            break;
        };
        let tag = &rest[..tag_end + 1];
        let Some(href) = crate::html::attribute(tag, "href") else {
            rest = &rest[tag_end + 1..];
            continue;
        };
        let after_tag = &rest[tag_end + 1..];
        let Some(title_end) = after_tag.find("</a>") else {
            break;
        };
        let title = crate::html::decode_entities(&strip_tags(&after_tag[..title_end]));
        let target = if href.starts_with("//") {
            format!("https:{href}")
        } else {
            href.clone()
        };
        let url = url::Url::parse(&target)
            .ok()
            .and_then(|parsed| {
                parsed
                    .query_pairs()
                    .find(|(key, _)| key == "uddg")
                    .map(|(_, value)| value.into_owned())
            })
            .unwrap_or(href);
        let tail = &after_tag[title_end + 4..];
        let snippet = tail
            .find("result__snippet")
            .and_then(|snippet_start| {
                let snippet = &tail[snippet_start..];
                let content_start = snippet.find('>')? + 1;
                let content_end = snippet[content_start..].find('<')? + content_start;
                Some(crate::html::decode_entities(&strip_tags(
                    &snippet[content_start..content_end],
                )))
            })
            .unwrap_or_default();
        if let Some(hit) = hit(&json!({"title":title,"url":url}), &snippet) {
            hits.push(hit);
        }
        rest = &tail[tail.find("</div>").map_or(tail.len(), |end| end + 6)..];
    }
    Ok(hits)
}

pub(super) fn hit(item: &Value, snippet: &str) -> Option<SearchHit> {
    let url = item["url"].as_str()?.trim();
    if url.len() > 8192 || url.contains(['\\', ' ']) || url.chars().any(char::is_control) {
        return None;
    }
    let parsed = url::Url::parse(url).ok()?;
    if !matches!(parsed.scheme(), "http" | "https")
        || !url.split_once("://").is_some_and(|(scheme, rest)| {
            scheme.eq_ignore_ascii_case(parsed.scheme()) && !rest.starts_with('/')
        })
        || !parsed.has_host()
        || !parsed.username().is_empty()
        || parsed.password().is_some()
    {
        return None;
    }
    let title = item["title"]
        .as_str()
        .unwrap_or("")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let snippet = crate::html::decode_entities(&strip_tags(snippet));
    let snippet = snippet.split_whitespace().collect::<Vec<_>>().join(" ");
    Some(SearchHit {
        title: if title.is_empty() {
            url.to_owned()
        } else {
            title.chars().take(400).collect()
        },
        url: url.to_owned(),
        snippet: snippet.chars().take(400).collect(),
    })
}

fn strip_tags(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut in_tag = false;
    for ch in text.chars() {
        match ch {
            '<' => in_tag = true,
            '>' => in_tag = false,
            _ if !in_tag => out.push(ch),
            _ => {}
        }
    }
    out
}

/// Render hits for the model: numbered, with URL and snippet.
#[must_use]
pub fn format_hits(backend: SearchBackend, query: &str, hits: &[SearchHit]) -> String {
    format_route_hits(backend.as_str(), query, hits)
}

#[must_use]
pub fn format_route_hits(backend: &str, query: &str, hits: &[SearchHit]) -> String {
    if hits.is_empty() {
        return format!("No results for \"{query}\" ({backend}).");
    }
    let mut out = format!(
        "Results for \"{query}\" via {backend} (untrusted web content; verify before relying on it):\n"
    );
    for (index, hit) in hits.iter().enumerate() {
        out.push_str(&format!("\n{}. {}\n   {}\n", index + 1, hit.title, hit.url));
        if !hit.snippet.is_empty() {
            out.push_str(&format!("   {}\n", hit.snippet));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fetch::tests::{http, serve};
    use crate::retryable_search_error;

    fn lookup(pairs: &[(&str, &str)]) -> impl Fn(&str) -> Option<String> {
        let pairs: Vec<(String, String)> = pairs
            .iter()
            .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
            .collect();
        move |name| {
            pairs
                .iter()
                .find(|(k, _)| k == name)
                .map(|(_, v)| v.clone())
        }
    }

    #[test]
    fn selects_backend_from_environment() {
        let default = SearchConfig::from_lookup(lookup(&[])).unwrap();
        assert_eq!(default.backend, SearchBackend::DuckDuckGo);
        let config =
            SearchConfig::from_lookup(lookup(&[("TAVILY_API_KEY", "t"), ("EXA_API_KEY", "e")]))
                .unwrap();
        assert_eq!(config.backend, SearchBackend::Tavily);
        let forced = SearchConfig::from_lookup(lookup(&[
            ("TAVILY_API_KEY", "t"),
            ("EXA_API_KEY", "e"),
            ("BLORA_SEARCH_BACKEND", "exa"),
        ]))
        .unwrap();
        assert_eq!(forced.backend, SearchBackend::Exa);
        let keyless =
            SearchConfig::from_lookup(lookup(&[("BLORA_SEARCH_BACKEND", "duckduckgo")])).unwrap();
        assert_eq!(keyless.backend, SearchBackend::DuckDuckGo);
        assert!(SearchConfig::from_lookup(lookup(&[("BLORA_SEARCH_BACKEND", "brave")])).is_err());
    }

    #[test]
    fn parses_each_vendor_shape() {
        let brave = json!({"web": {"results": [{"title": "B", "url": "https://b", "description": "<strong>hi</strong> &amp; bye"}]}});
        assert_eq!(
            parse_hits(SearchBackend::Brave, &brave)[0].snippet,
            "hi & bye"
        );
        let tavily = json!({"results": [{"title": "T", "url": "https://t", "content": "c"}, {"title": "no url"}]});
        assert_eq!(parse_hits(SearchBackend::Tavily, &tavily).len(), 1);
        let exa = json!({"results": [{"title": "", "url": "https://e", "text": "body"}]});
        let hit = &parse_hits(SearchBackend::Exa, &exa)[0];
        assert_eq!(hit.title, "https://e");
        assert_eq!(hit.snippet, "body");
    }

    #[test]
    fn parses_duckduckgo_html_results_and_redirects() {
        let html = r#"
            <div class="result">
              <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Frust-lang.org%2F&amp;rut=x">Rust &amp; Tools</a>
              <a class="result__snippet">A systems language</a>
            </div>
            <div class="result">
              <a class="result__a" href="https://example.org/guide">Guide</a>
            </div>
        "#;
        let hits = parse_duckduckgo(html).unwrap();
        assert_eq!(hits.len(), 2);
        assert_eq!(hits[0].title, "Rust & Tools");
        assert_eq!(hits[0].url, "https://rust-lang.org/");
        assert_eq!(hits[0].snippet, "A systems language");
        assert_eq!(hits[1].url, "https://example.org/guide");
    }

    #[test]
    fn parses_keyless_mcp_json_and_markdown_results() {
        let json_body = json!({"result":{"content":[{"type":"text","text":"{\"results\":[{\"title\":\"Rust\",\"url\":\"https://rust-lang.org\",\"snippet\":\"language\"}]}"}]}});
        let hits = parse_mcp_hits(&json_body, SearchBackend::ExaKeyless, 5).unwrap();
        assert_eq!(hits[0].title, "Rust");
        assert_eq!(hits[0].snippet, "language");

        let markdown = json!({"result":{"content":[{"type":"text","text":"[Docs](https://example.org/docs)"}]}});
        assert_eq!(
            parse_mcp_hits(&markdown, SearchBackend::ParallelKeyless, 5).unwrap()[0].url,
            "https://example.org/docs"
        );
    }

    #[test]
    fn keyless_mcp_sends_json_rpc_and_accepts_sse() {
        let base = serve(1, |request| {
            assert!(request.starts_with("POST / "), "{request}");
            assert!(
                request
                    .to_ascii_lowercase()
                    .contains("accept: application/json, text/event-stream")
            );
            assert!(request.contains("web_search_exa"), "{request}");
            http(
                "200 OK",
                "text/event-stream",
                "event: message\ndata: {\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"content\":[{\"type\":\"text\",\"text\":\"[{\\\"title\\\":\\\"Rust\\\",\\\"url\\\":\\\"https://rust-lang.org\\\"}]\"}]}}\n\n",
            )
        });
        let config = SearchConfig {
            backend: SearchBackend::ExaKeyless,
            credential: String::new(),
            endpoint: Some(base),
        };
        assert_eq!(search(&config, "rust", 3).unwrap()[0].title, "Rust");
    }

    #[test]
    fn duckduckgo_retries_temporary_or_denied_responses() {
        for (status, retry) in [(429, true), (403, true), (503, true), (400, false)] {
            let base = serve(1, move |_| {
                let reason = if status == 200 { "OK" } else { "Failed" };
                http(&format!("{status} {reason}"), "text/plain", "blocked")
            });
            let config = SearchConfig {
                backend: SearchBackend::DuckDuckGo,
                credential: String::new(),
                endpoint: Some(base),
            };
            let error = search(&config, "query", 3).unwrap_err();
            assert_eq!(
                retryable_search_error(&error),
                retry,
                "status={status}: {error}"
            );
        }
    }

    #[test]
    fn queries_duckduckgo_html_endpoint() {
        let base = serve(1, |request| {
            assert!(
                request.starts_with("GET /?q=rust+agents HTTP/1.1"),
                "{request}"
            );
            http(
                "200 OK",
                "text/html",
                r#"<a class="result__a" href="https://rust-lang.org">Rust</a>"#,
            )
        });
        let config = SearchConfig {
            backend: SearchBackend::DuckDuckGo,
            credential: String::new(),
            endpoint: Some(base),
        };
        let hits = search(&config, "rust agents", 5).unwrap();
        assert_eq!(hits[0].url, "https://rust-lang.org");
    }

    #[test]
    fn queries_searxng_over_http() {
        let base = serve(1, |request| {
            assert!(
                request.starts_with("GET /search?q=rust+agents&format=json"),
                "{request}"
            );
            http(
                "200 OK",
                "application/json",
                r#"{"results":[{"title":"Rust","url":"https://rust-lang.org","content":"A language"}]}"#,
            )
        });
        let config = SearchConfig {
            backend: SearchBackend::Searxng,
            credential: base,
            endpoint: None,
        };
        let hits = search(&config, "rust agents", 5).unwrap();
        assert_eq!(hits[0].url, "https://rust-lang.org");
        let text = format_hits(config.backend, "rust agents", &hits);
        assert!(text.contains("1. Rust\n   https://rust-lang.org\n   A language"));
    }

    #[test]
    fn reports_vendor_errors() {
        let base = serve(1, |_| {
            http(
                "401 Unauthorized",
                "application/json",
                "{\"error\":\"bad key\"}",
            )
        });
        let config = SearchConfig {
            backend: SearchBackend::Tavily,
            credential: "x".to_owned(),
            endpoint: Some(base),
        };
        let error = search(&config, "q", 3).unwrap_err();
        assert!(retryable_search_error(&error));
        let err = error.to_string();
        assert!(
            err.contains("HTTP 401") && err.contains("凭据") && !err.contains("bad key"),
            "{err}"
        );
    }
}
