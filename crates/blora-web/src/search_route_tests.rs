// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use super::*;
use crate::{
    SearchBackend, SearchConfig,
    fetch::tests::{http, serve},
    retryable_search_error, search_with_timeout,
};
use std::cell::Cell;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;

#[test]
fn only_official_bindings_and_vendor_specific_keys() {
    for origin in ["https://crewrouter.com", "https://router.bloret.net"] {
        assert!(trusted(&Connection::new(origin, "secret").unwrap()));
    }
    for origin in [
        "https://crewrouter.com.evil.org",
        "https://crewrouter.com/path",
        "http://127.0.0.1:80",
    ] {
        assert!(!trusted(&Connection::new(origin, "secret").unwrap()));
    }
    for (route, name, base, origin) in [
        (
            "anthropic",
            "ANTHROPIC_API_KEY",
            "ANTHROPIC_BASE_URL",
            ANTHROPIC,
        ),
        ("responses", "OPENAI_API_KEY", "OPENAI_BASE_URL", OPENAI),
    ] {
        assert!(native_key(route, |k| (k == "BLORA_API_KEY").then(|| "secret".into())).is_none());
        for bad in [base, "BLORA_API_BASE"] {
            assert!(
                native_key(route, |k| if k == bad {
                    Some("https://proxy.org".into())
                } else {
                    (k == name).then(|| "key".into())
                })
                .is_none()
            );
        }
        assert!(native_key(route, |k| (k == name).then(|| "key".into())).is_some());
        let (url, body) = native_request(route, "question");
        assert!(url.starts_with(&format!("{origin}/v1/")));
        assert_eq!(body["tools"].as_array().unwrap().len(), 1);
        if route == "anthropic" {
            assert_eq!(
                body["messages"],
                json!([{"role":"user","content":"question"}])
            );
            assert_eq!(body["tools"][0]["max_uses"], 1);
        } else {
            assert_eq!(body["input"], "question");
            assert_eq!(body["max_tool_calls"], 1);
            assert_eq!(body["store"], false);
        }
    }
}

#[test]
fn anthropic_uses_server_results_not_plain_tool_calls() {
    let mut body = json!({"content":[{"type":"web_search_tool_result","content":[{"type":"web_search_result","title":"Rust","url":"https://rust-lang.org","encrypted_content":"private"}]},{"type":"text","citations":[{"type":"web_search_result_location","url":"https://rust-lang.org","cited_text":"excerpt"}]}]});
    assert_eq!(parse_anthropic(&body).unwrap()[0].snippet, "excerpt");
    body["content"][0]["content"][0]["url"] = json!("javascript:bad");
    assert!(parse_anthropic(&body).is_err());
    body["content"][0]["content"] = json!([]);
    assert!(parse_anthropic(&body).unwrap().is_empty());
    body["content"][0]["content"] =
        json!({"type":"web_search_tool_result_error","error_code":"too_many_requests"});
    assert!(!retryable_search_error(
        &parse_anthropic(&body).unwrap_err()
    ));
    body["content"][0] = json!({"type":"tool_use","name":"web_search"});
    assert!(parse_anthropic(&body).is_err());
}

#[test]
fn responses_requires_completed_search_and_matching_citations() {
    let mut body = json!({"status":"completed","output":[{"type":"web_search_call","status":"completed","action":{"type":"search","sources":[{"url":"https://example.org"}]}},{"type":"message","content":[{"type":"output_text","text":"promise","annotations":[{"type":"url_citation","url":"https://example.org","title":"source"}]}]}]});
    assert_eq!(parse_responses(&body).unwrap()[0].title, "source");
    body["output"][0]["status"] = json!("failed");
    assert!(parse_responses(&body).is_err());
    body["output"][0]["status"] = json!("completed");
    body["output"][0]["action"]["sources"][0]["url"] = json!("https://other.org");
    assert!(parse_responses(&body).is_err());
    body["output"][1]["content"][0]["annotations"] = json!([]);
    assert!(parse_responses(&body).is_err());
}

#[test]
fn hosted_checks_capability_and_rechecks_authorization_before_query() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let connection = Connection::new(&base, "account-a").unwrap();
    let server = std::thread::spawn(move || {
        for (method, token, response) in [
            (
                "GET /v1/search/capabilities ",
                "account-a",
                json!({"enabled":true}),
            ),
            (
                "POST /v1/search ",
                "account-a",
                json!({"results":[{"title":"title","url":"https://example.org","snippet":"snippet"}],"request_id":"id"}),
            ),
            (
                "GET /v1/search/capabilities ",
                "account-b",
                json!({"enabled":false}),
            ),
        ] {
            let (mut stream, _) = listener.accept().unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(2)))
                .unwrap();
            let mut reader = BufReader::new(&stream);
            let headers = (&mut reader)
                .lines()
                .map(|l| l.unwrap())
                .take_while(|l| !l.is_empty())
                .collect::<Vec<_>>();
            assert!(headers[0].starts_with(method));
            assert!(
                headers
                    .iter()
                    .any(|l| l.eq_ignore_ascii_case(&format!("Authorization: Bearer {token}")))
            );
            if method.starts_with("POST") {
                let len = headers
                    .iter()
                    .find_map(|l| {
                        l.to_ascii_lowercase()
                            .strip_prefix("content-length:")
                            .map(|n| n.trim().parse::<usize>().unwrap())
                    })
                    .unwrap();
                let mut body = vec![0; len];
                reader.read_exact(&mut body).unwrap();
                assert_eq!(
                    serde_json::from_slice::<Value>(&body).unwrap(),
                    json!({"query":"question","limit":3})
                );
            }
            stream
                .write_all(http("200 OK", "application/json", &response.to_string()).as_bytes())
                .unwrap();
        }
    });
    let checks = Cell::new(0);
    let mut request = Search {
        query: "question",
        limit: 3,
        deadline: Instant::now() + Duration::from_secs(3),
        authorize: &|| {
            checks.set(checks.get() + 1);
            if checks.get() == 2 {
                Err(BloraError::Cancelled)
            } else {
                Ok(())
            }
        },
    };
    assert!(matches!(
        request.hosted(&connection, &|| Ok(())),
        Err(BloraError::Cancelled)
    ));
    request.authorize = &|| Ok(());
    assert_eq!(
        request.hosted(&connection, &|| Ok(())).unwrap()[0].title,
        "title"
    );
    let other = Connection::new(&base, "account-b").unwrap();
    let denied = request.hosted(&other, &|| Ok(())).unwrap_err();
    assert!(retryable_search_error(&denied));
    assert_eq!(cached_capability(&other), Some(false));
    assert_eq!(cached_capability(&connection), None);
    server.join().unwrap();
}

#[test]
fn status_and_protocol_errors_redact_secrets_and_limit_fallback() {
    let config = |endpoint: String| SearchConfig {
        backend: SearchBackend::Brave,
        credential: "test-secret".into(),
        endpoint: Some(endpoint),
    };
    for (status, retry) in [
        (403, true),
        (402, false),
        (429, true),
        (500, true),
        (503, true),
        (504, true),
        (400, false),
    ] {
        let base = serve(1, move |_| {
            http(
                &format!("{status} Error"),
                "application/json",
                "test-secret",
            )
        });
        let err = crate::search(&config(base), "private-query", 2).unwrap_err();
        assert_eq!(
            retryable_search_error(&err),
            retry,
            "status={status}: {err}"
        );
        assert!(!err.to_string().contains("test-secret"));
    }
    for body in [
        "not json",
        r#"{"error":"test-secret"}"#,
        r#"{"web":{"results":[{"url":"file:///etc"}]}}"#,
    ] {
        let base = serve(1, move |_| http("200 OK", "application/json", body));
        let err = crate::search(&config(base), "q", 1).unwrap_err();
        assert!(!retryable_search_error(&err));
        assert!(!err.to_string().contains("test-secret"));
    }
    let base = serve(1, |_| {
        "HTTP/1.1 307 Temporary Redirect\r\nLocation: http://127.0.0.1:1/test-secret\r\nContent-Length: 0\r\n\r\n".into()
    });
    let err = crate::search(&config(base), "q", 1).unwrap_err();
    assert!(err.to_string().contains("HTTP 307"));
    let bad = config("http://127.0.0.1:1/test-secret".into());
    let err = crate::search(&bad, "private-query", 1).unwrap_err();
    let msg = err.to_string();
    assert!(
        msg.contains("127.0.0.1:1")
            && !msg.contains("private-query")
            && !msg.contains("test-secret")
    );
    assert!(retryable_search_error(
        &search_with_timeout(&bad, "q", 1, Duration::ZERO).unwrap_err()
    ));
    assert!(!retryable_search_error(&BloraError::Cancelled));
}
