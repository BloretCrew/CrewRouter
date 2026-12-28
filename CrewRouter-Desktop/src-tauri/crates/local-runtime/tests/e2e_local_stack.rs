//! Opt-in end-to-end check of the real local stack (native PostgreSQL + Node sidecar server).
//! Run explicitly with CREWROUTER_E2E_SERVER_ROOT and CREWROUTER_E2E_PG_NATIVE_DIR set:
//! `cargo test -p crewrouter-local-runtime --test e2e_local_stack -- --ignored --nocapture`

use crewrouter_local_runtime::{LocalManager, LocalOptions};
use std::collections::BTreeMap;
use std::sync::Arc;

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "requires staged server and native PostgreSQL via env"]
async fn starts_real_postgres_server_and_issues_session_ticket() {
    let server_root = std::env::var("CREWROUTER_E2E_SERVER_ROOT").expect("CREWROUTER_E2E_SERVER_ROOT required");
    let pg_dir = std::env::var("CREWROUTER_E2E_PG_NATIVE_DIR").expect("CREWROUTER_E2E_PG_NATIVE_DIR required");
    let user_data = std::env::temp_dir().join(format!("cr-local-e2e-{}", uuid::Uuid::new_v4()));

    let mut env_map = BTreeMap::new();
    for key in ["PATH", "HOME", "USER", "LOGNAME", "TMPDIR"] {
        if let Ok(v) = std::env::var(key) {
            env_map.insert(key.to_string(), v);
        }
    }

    let options = LocalOptions {
        user_data: user_data.clone(),
        server_root: Some(server_root.into()),
        postgres_native_dir: Some(pg_dir.into()),
        node_binary: std::env::var("CREWROUTER_E2E_NODE").ok().map(Into::into),
        mode: "packaged".into(),
        host: "127.0.0.1".into(),
        display_name: "E2E Local".into(),
        local_identity_id: "e2e-test".into(),
        env: env_map,
        startup_timeout_ms: 180_000,
    };

    let mut manager = LocalManager::new(options);
    let progress: Arc<dyn Fn(u32, u32, &str) + Send + Sync> =
        Arc::new(|current, total, message| eprintln!("[progress] {current}/{total} {message}"));
    let started = manager.start(Some(progress)).await;
    if let Err(e) = &started {
        eprintln!("start error: {e}");
        for sub in ["logs/server.log", "runtime/postgres.log", "runtime/server.log"] {
            let path = user_data.join(sub);
            if let Ok(text) = std::fs::read_to_string(&path) {
                let tail_start = text.len().saturating_sub(4000);
                eprintln!("=== {} ===\n{}", path.display(), &text[tail_start..]);
            }
        }
        if let Ok(rd) = std::fs::read_dir(user_data.join("runtime")) {
            for e in rd.flatten() {
                eprintln!("runtime entry: {:?}", e.file_name());
            }
        }
    }
    started.expect("local stack must become ready");
    assert!(manager.status().ready);

    let http = reqwest::Client::builder()
        .no_proxy()
        .timeout(std::time::Duration::from_secs(5))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .unwrap();
    let base = manager.status().base_url.clone().unwrap();

    let ticket = manager.issue_session_ticket(&http).await.expect("issue session ticket");
    assert!(ticket.starts_with("/auth/passport/desktop-ticket/redeem?ticket="), "unexpected ticket: {ticket}");

    let redeem = http.get(format!("{base}{ticket}")).send().await.expect("redeem request");
    assert_eq!(redeem.status(), 302, "redeem must redirect");
    let set_cookie = redeem
        .headers()
        .get(reqwest::header::SET_COOKIE)
        .map(|v| v.to_str().unwrap().to_string())
        .unwrap_or_default();
    let cookie = set_cookie.split(';').next().unwrap_or("").to_string();
    assert!(!cookie.is_empty(), "redeem must set session cookie");

    let redirect_uri = http
        .get(format!("{base}/auth/passport/redirect-uri"))
        .header(reqwest::header::COOKIE, &cookie)
        .send()
        .await
        .expect("redirect-uri with cookie");
    assert_eq!(redirect_uri.status(), 200, "session cookie must pass validateLocalAccess");
    let body: serde_json::Value = redirect_uri.json().await.unwrap();
    let redirect = body["redirectUri"].as_str().unwrap_or("");
    assert!(redirect.ends_with("/auth/passport/callback"), "unexpected redirectUri: {body}");

    manager.stop().await.expect("clean stop");
    assert!(!manager.status().ready);
    let _ = std::fs::remove_dir_all(&user_data);
    eprintln!("E2E_LOCAL_STACK_OK");
}
