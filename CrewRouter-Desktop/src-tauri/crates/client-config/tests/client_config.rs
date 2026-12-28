use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Mutex;

use crewrouter_client_config::{
    get_client_config_target_with_options, write_client_config_with_options, ClientConfigOptions,
    ConfigPrompter,
};
use jsonc_parser::cst::CstRootNode;
use jsonc_parser::ParseOptions;
use serde_json::{json, Map, Value};
use tokio::sync::Notify;

const PROFILE_ID: &str = "00000000-0000-4000-8000-435200000001";

#[derive(Default)]
struct MockPrompter {
    confirm_response: bool,
    directory: Mutex<Option<PathBuf>>,
    prompts: Mutex<Vec<(String, String, String)>>,
    is_trusted_calls: AtomicUsize,
    trusted_through_call: AtomicUsize,
    on_confirm: Mutex<Option<Box<dyn Fn() + Send + Sync>>>,
    entered_notify: Notify,
    release_notify: Notify,
    block_in_confirm: AtomicBool,
}

impl MockPrompter {
    fn new(confirm: bool, directory: Option<PathBuf>) -> Self {
        Self {
            confirm_response: confirm,
            directory: Mutex::new(directory),
            prompts: Mutex::new(Vec::new()),
            is_trusted_calls: AtomicUsize::new(0),
            trusted_through_call: AtomicUsize::new(usize::MAX),
            on_confirm: Mutex::new(None),
            entered_notify: Notify::new(),
            release_notify: Notify::new(),
            block_in_confirm: AtomicBool::new(false),
        }
    }
}

#[async_trait::async_trait]
impl ConfigPrompter for MockPrompter {
    async fn confirm(&self, title: &str, message: &str, detail: &str) -> bool {
        self.prompts
            .lock()
            .unwrap()
            .push((title.to_string(), message.to_string(), detail.to_string()));
        if let Some(cb) = self.on_confirm.lock().unwrap().as_ref() {
            cb();
        }
        if self.block_in_confirm.load(Ordering::SeqCst) {
            self.entered_notify.notify_one();
            self.release_notify.notified().await;
        }
        self.confirm_response
    }

    async fn pick_directory(&self, _title: &str) -> Option<PathBuf> {
        self.directory.lock().unwrap().clone()
    }

    async fn is_trusted(&self) -> bool {
        let n = self.is_trusted_calls.fetch_add(1, Ordering::SeqCst) + 1;
        n <= self.trusted_through_call.load(Ordering::SeqCst)
    }
}

struct Fixture {
    tmp: tempfile::TempDir,
    opts: ClientConfigOptions,
}

impl Fixture {
    fn new() -> Self {
        let tmp = tempfile::tempdir().expect("tempdir");
        let opts = ClientConfigOptions {
            env: HashMap::new(),
            home: tmp.path().to_path_buf(),
            platform: "linux".to_string(),
        };
        Self { tmp, opts }
    }

    fn home(&self) -> &Path {
        self.tmp.path()
    }

    fn target(&self, tool: &str) -> PathBuf {
        let v = get_client_config_target_with_options(tool, &self.opts).unwrap();
        PathBuf::from(v.get("path").unwrap().as_str().unwrap())
    }

    fn desktop_files(&self) -> Vec<PathBuf> {
        let platform = self.opts.platform.as_str();
        let root = if platform == "darwin" || platform == "macos" {
            self.opts.home.join("Library/Application Support")
        } else if platform == "win32" || platform == "windows" {
            self.opts
                .env
                .get("LOCALAPPDATA")
                .map(PathBuf::from)
                .unwrap_or_else(|| self.opts.home.join("AppData/Local"))
        } else {
            self.opts
                .env
                .get("XDG_CONFIG_HOME")
                .map(PathBuf::from)
                .unwrap_or_else(|| self.opts.home.join(".config"))
        };
        vec![
            root.join("Claude/claude_desktop_config.json"),
            root.join("Claude-3p/claude_desktop_config.json"),
            root.join("Claude-3p/configLibrary/_meta.json"),
            root.join(format!("Claude-3p/configLibrary/{}.json", PROFILE_ID)),
        ]
    }
}

fn req(tool: &str) -> Value {
    json!({
        "tool": tool,
        "baseUrl": "https://router.example/v1",
        "apiKey": "unit-test-key",
        "model": "test-model",
    })
}

fn put(file: &Path, text: &str) {
    if let Some(parent) = file.parent() {
        fs::create_dir_all(parent).unwrap();
    }
    fs::write(file, text).unwrap();
}

fn parse_jsonc(text: &str) -> Value {
    CstRootNode::parse(text, &ParseOptions::default())
        .unwrap()
        .to_serde_value()
        .unwrap()
}

fn parse_as(tool: &str, text: &str) -> Value {
    match tool {
        "codex" | "grok" => toml::from_str::<Value>(text).unwrap(),
        "hermes" => serde_yaml::from_str::<Value>(text).unwrap(),
        "openclaw" => parse_jsonc(text),
        _ => serde_json::from_str::<Value>(text).unwrap(),
    }
}

fn read_parse(tool: &str, file: &Path) -> Value {
    parse_as(tool, &fs::read_to_string(file).unwrap())
}

#[cfg(unix)]
fn mode_of(path: &Path) -> u32 {
    use std::os::unix::fs::PermissionsExt;
    fs::metadata(path).unwrap().permissions().mode() & 0o777
}

fn check_tool(tool: &str, c: &Value) {
    match tool {
        "claude" => {
            assert_eq!(c["env"]["ANTHROPIC_AUTH_TOKEN"], "unit-test-key");
            assert_eq!(c["env"]["ANTHROPIC_MODEL"], "test-model");
            assert_eq!(c["env"]["ANTHROPIC_BASE_URL"], "https://router.example");
            assert_eq!(c["env"]["ANTHROPIC_DEFAULT_HAIKU_MODEL"], "test-model");
            assert_eq!(c["env"]["ANTHROPIC_DEFAULT_SONNET_MODEL"], "test-model");
            assert_eq!(c["env"]["ANTHROPIC_DEFAULT_OPUS_MODEL"], "test-model");
            assert_eq!(c["includeCoAuthoredBy"], false);
            assert_eq!(c["attribution"], json!({ "commit": "", "pr": "", "sessionUrl": false }));
        }
        "claude_desktop" => {
            assert_eq!(c["inferenceProvider"], "gateway");
            assert_eq!(c["inferenceGatewayApiKey"], "unit-test-key");
            assert_eq!(c["inferenceGatewayAuthScheme"], "bearer");
            assert_eq!(c["inferenceGatewayBaseUrl"], "https://router.example");
            assert_eq!(c["inferenceModels"][0]["name"], "test-model");
        }
        "codex" => {
            assert_eq!(c["model_provider"], "crewrouter");
            assert_eq!(c["model"], "test-model");
            let p = &c["model_providers"]["crewrouter"];
            assert_eq!(p["experimental_bearer_token"], "unit-test-key");
            assert_eq!(p["wire_api"], "responses");
            assert!(p.get("api_key").is_none());
            assert_eq!(p["requires_openai_auth"], false);
        }
        "grok" => {
            assert_eq!(c["model"]["crewrouter"]["model"], "test-model");
            assert_eq!(c["model"]["crewrouter"]["api_key"], "unit-test-key");
            assert_eq!(c["model"]["crewrouter"]["api_backend"], "chat_completions");
            assert_eq!(c["models"]["default"], "crewrouter");
        }
        "opencode" => {
            assert_eq!(c["provider"]["crewrouter"]["options"]["apiKey"], "unit-test-key");
            assert_eq!(c["model"], "crewrouter/test-model");
        }
        "qwen_code" => {
            assert_eq!(c["security"]["auth"]["selectedType"], "openai");
            assert_eq!(c["security"]["auth"]["apiKey"], "unit-test-key");
            assert_eq!(c["providerProtocol"]["crewrouter"], "openai");
            assert_eq!(c["modelProviders"]["crewrouter"][0]["id"], "test-model");
            assert!(c["modelProviders"]["crewrouter"][0].get("apiKey").is_none());
        }
        "hermes" => {
            assert_eq!(c["model"]["provider"], "custom:crewrouter");
            assert_eq!(c["providers"]["crewrouter"]["api_key"], "unit-test-key");
            assert_eq!(c["providers"]["crewrouter"]["transport"], "openai_chat");
        }
        "openclaw" => {
            assert_eq!(c["models"]["providers"]["crewrouter"]["api"], "openai-completions");
            assert_eq!(c["models"]["providers"]["crewrouter"]["models"][0]["id"], "test-model");
            assert_eq!(c["agents"]["defaults"]["model"]["primary"], "crewrouter/test-model");
        }
        other => panic!("unknown tool {}", other),
    }
}

fn all_tools() -> [&'static str; 8] {
    ["claude", "codex", "grok", "opencode", "qwen_code", "hermes", "openclaw", "claude_desktop"]
}

#[tokio::test]
async fn all_tools_first_write_merge_permissions_backup_and_defaults() {
    for tool in all_tools() {
        let f = Fixture::new();
        let p = MockPrompter::new(true, Some(f.home().join("project")));
        let file = if tool == "claude_desktop" {
            f.desktop_files().get(3).unwrap().clone().clone()
        } else {
            f.target(tool)
        };
        let first = write_client_config_with_options(req(tool), &p, f.opts.clone()).await.unwrap();
        if tool == "claude_desktop" {
            assert_eq!(first["path"], json!(file.to_string_lossy()));
            assert_eq!(first["backupPath"], Value::Null);
            assert_eq!(first["canceled"], false);
            let files = f.desktop_files();
            assert_eq!(parse_as("claude", &fs::read_to_string(&files[0]).unwrap())["deploymentMode"], "3p");
            assert_eq!(parse_as("claude", &fs::read_to_string(&files[1]).unwrap())["deploymentMode"], "3p");
            let meta = parse_as("claude", &fs::read_to_string(&files[2]).unwrap());
            assert_eq!(meta["appliedId"], json!(PROFILE_ID));
            assert_eq!(meta["entries"], json!([{ "id": PROFILE_ID, "name": "CrewRouter" }]));
            let profile = parse_as("claude", &fs::read_to_string(&files[3]).unwrap());
            check_tool("claude_desktop", &profile);
            assert_eq!(profile.get("coworkEgressAllowedHosts"), None);
            return_finish_claude_desktop_backup_check(&files, &p).await;
            continue;
        }

        assert_eq!(first, json!({ "path": file.to_string_lossy(), "backupPath": null, "canceled": false }));
        check_tool(tool, &read_parse(tool, &file));
        #[cfg(unix)]
        assert_eq!(mode_of(&file), 0o600);
        assert_eq!(p.prompts.lock().unwrap().len(), 1);
        {
            let prompts = p.prompts.lock().unwrap();
            assert!(prompts[0].2.contains(&file.to_string_lossy().to_string()));
            assert!(!format!("{:?}", *prompts).contains("unit-test-key"));
        }

        let data = read_parse(tool, &file);
        let mut data_with_preserve = data.clone();
        data_with_preserve["preserve"] = json!({ "enabled": true, "list": [1, 2] });
        let rewritten = match tool {
            "codex" | "grok" => toml_edit::ser::to_string(&data_with_preserve).unwrap(),
            "hermes" => serde_yaml::to_string(&data_with_preserve).unwrap(),
            _ => serde_json::to_string(&data_with_preserve).unwrap(),
        };
        put(&file, &rewritten);
        let before = fs::read_to_string(&file).unwrap();
        let second = write_client_config_with_options(req(tool), &p, f.opts.clone()).await.unwrap();
        let second_bp = second["backupPath"].as_str().unwrap().to_string();
        assert_eq!(fs::read_to_string(&second_bp).unwrap(), before);
        #[cfg(unix)]
        assert_eq!(mode_of(Path::new(&second_bp)), 0o600);
        let after_second = read_parse(tool, &file);
        assert_eq!(after_second["preserve"], json!({ "enabled": true, "list": [1, 2] }));
        check_tool(tool, &after_second);

        let third = write_client_config_with_options(req(tool), &p, f.opts.clone()).await.unwrap();
        assert_ne!(second["backupPath"], third["backupPath"]);
        assert!(fs::exists(&second_bp).unwrap());
    }
}

async fn return_finish_claude_desktop_backup_check(files: &[PathBuf], _p: &MockPrompter) {
    for f in files {
        assert!(fs::exists(f).unwrap());
        #[cfg(unix)]
        assert_eq!(mode_of(f), 0o600);
    }
}

#[tokio::test]
async fn claude_desktop_preserves_existing_and_backs_up_all_four_files() {
    let mut f = Fixture::new();
    f.opts.platform = "darwin".to_string();
    let files = f.desktop_files();
    let rel: Vec<String> = files
        .iter()
        .map(|p| p.strip_prefix(f.home()).unwrap().to_string_lossy().replace('\\', "/"))
        .collect();
    assert_eq!(
        rel,
        vec![
            "Library/Application Support/Claude/claude_desktop_config.json".to_string(),
            "Library/Application Support/Claude-3p/claude_desktop_config.json".to_string(),
            "Library/Application Support/Claude-3p/configLibrary/_meta.json".to_string(),
            format!("Library/Application Support/Claude-3p/configLibrary/{}.json", PROFILE_ID),
        ]
    );

    let originals = [
        json!({ "userPreference": "dark" }).to_string(),
        json!({ "userPreference": "compact" }).to_string(),
        json!({ "entries": [{ "id": "other-profile", "name": "Other" }], "appliedId": "other-profile" }).to_string(),
        json!({ "customFlag": true }).to_string(),
    ];
    for (p, text) in files.iter().zip(originals.iter()) {
        put(p, text);
    }

    let p = MockPrompter::new(true, None);
    let res = write_client_config_with_options(req("claude_desktop"), &p, f.opts.clone()).await.unwrap();
    assert_eq!(res["path"], json!(files[3].to_string_lossy()));
    assert_eq!(res["canceled"], false);
    let backups: Vec<&str> = res["backupPath"].as_str().unwrap().split('\n').collect();
    assert_eq!(backups.len(), 4);
    for (i, bp) in backups.iter().enumerate() {
        assert_eq!(fs::read_to_string(bp).unwrap(), originals[i]);
        #[cfg(unix)]
        assert_eq!(mode_of(Path::new(bp)), 0o600);
    }
    let normal: Value = serde_json::from_str(&fs::read_to_string(&files[0]).unwrap()).unwrap();
    let threep: Value = serde_json::from_str(&fs::read_to_string(&files[1]).unwrap()).unwrap();
    let meta: Value = serde_json::from_str(&fs::read_to_string(&files[2]).unwrap()).unwrap();
    let profile: Value = serde_json::from_str(&fs::read_to_string(&files[3]).unwrap()).unwrap();
    assert_eq!(normal["deploymentMode"], "3p");
    assert_eq!(normal["userPreference"], "dark");
    assert_eq!(threep["deploymentMode"], "3p");
    assert_eq!(threep["userPreference"], "compact");
    assert_eq!(meta["entries"], json!([
        { "id": "other-profile", "name": "Other" },
        { "id": PROFILE_ID, "name": "CrewRouter" },
    ]));
    assert_eq!(meta["appliedId"], json!(PROFILE_ID));
    assert_eq!(profile["customFlag"], true);
    check_tool("claude_desktop", &profile);
    assert!(profile.get("coworkEgressAllowedHosts").is_none());
}

#[tokio::test]
async fn claude_desktop_meta_update_existing_and_reject_bad_entries() {
    let mut f = Fixture::new();
    f.opts.platform = "linux".to_string();
    let files = f.desktop_files();
    put(&files[2], &json!({
        "entries": [
            { "id": "keep", "name": "Keep Me" },
            { "id": PROFILE_ID, "name": "Old Name" }
        ]
    }).to_string());
    let p = MockPrompter::new(true, None);
    write_client_config_with_options(req("claude_desktop"), &p, f.opts.clone()).await.unwrap();
    let meta: Value = serde_json::from_str(&fs::read_to_string(&files[2]).unwrap()).unwrap();
    assert_eq!(meta["entries"].as_array().unwrap().len(), 2);
    assert_eq!(meta["entries"][0]["name"], "Keep Me");
    assert_eq!(meta["entries"][1]["name"], "CrewRouter");

    put(&files[2], "{\"entries\": \"broken\", \"secret\": \"unit-test-key\"}");
    let err: String = write_client_config_with_options(req("claude_desktop"), &p, f.opts.clone()).await.unwrap_err();
    assert!(err.contains("清单格式异常"));
    assert!(!err.contains("unit-test-key"));
}

#[tokio::test]
async fn claude_desktop_platforms_paths_and_linux_default() {
    for (platform, expect_fragment) in [
        ("darwin", "Library/Application Support/Claude-3p"),
        ("macos", "Library/Application Support/Claude-3p"),
        ("win32", "AppData/Local/Claude-3p"),
        ("windows", "AppData/Local/Claude-3p"),
        ("linux", ".config/Claude-3p"),
    ] {
        let mut f = Fixture::new();
        f.opts.platform = platform.to_string();
        let path = f.target("claude_desktop");
        assert!(path.to_string_lossy().contains(expect_fragment), "{:?}", path);
    }
    let mut f = Fixture::new();
    f.opts.platform = "win32".to_string();
    let win_root = f.home().join("WinLocal");
    f.opts.env.insert("LOCALAPPDATA".into(), win_root.to_string_lossy().into_owned());
    assert_eq!(f.target("claude_desktop"), win_root.join(format!("Claude-3p/configLibrary/{}.json", PROFILE_ID)));
}

#[tokio::test]
async fn claude_desktop_cancel_untouched() {
    let mut f = Fixture::new();
    f.opts.platform = "darwin".to_string();
    let files = f.desktop_files();
    let p = MockPrompter::new(false, None);
    let res = write_client_config_with_options(req("claude_desktop"), &p, f.opts.clone()).await.unwrap();
    assert_eq!(res["canceled"], true);
    assert_eq!(res["path"], json!(files[3].to_string_lossy()));
    assert_eq!(res["backupPath"], Value::Null);
    assert_eq!(p.prompts.lock().unwrap().len(), 1);
    for file in &files {
        assert!(!file.exists());
    }
    assert!(!files[3].parent().unwrap().exists());
}

#[tokio::test]
async fn env_overrides_and_safe_paths() {
    let f = Fixture::new();
    for (tool, var, fname) in [
        ("claude", "CLAUDE_CONFIG_DIR", "settings.json"),
        ("codex", "CODEX_HOME", "config.toml"),
        ("grok", "GROK_HOME", "config.toml"),
        ("opencode", "XDG_CONFIG_HOME", "opencode/opencode.json"),
        ("qwen_code", "QWEN_HOME", "settings.json"),
        ("hermes", "HERMES_HOME", "config.yaml"),
        ("openclaw", "OPENCLAW_STATE_DIR", "openclaw.json"),
    ] {
        let dir = f.home().join(tool);
        let mut opts = f.opts.clone();
        opts.env.insert(var.to_string(), dir.to_string_lossy().into_owned());
        let v = get_client_config_target_with_options(tool, &opts).unwrap();
        assert_eq!(v["path"], json!(dir.join(fname).to_string_lossy()));
    }
    let custom = f.home().join("custom/openclaw.json");
    let mut opts = f.opts.clone();
    opts.env.insert("OPENCLAW_CONFIG_PATH".into(), custom.to_string_lossy().into_owned());
    assert_eq!(opts_target("openclaw", &opts), custom);

    let mut tilde = f.opts.clone();
    tilde.env.insert("CODEX_HOME".into(), "~/custom".into());
    assert_eq!(opts_target("codex", &tilde), f.home().join("custom/config.toml"));

    let mut alt_home = f.opts.clone();
    alt_home.env.insert("OPENCLAW_HOME".into(), f.home().join("alternate").to_string_lossy().into_owned());
    assert_eq!(opts_target("openclaw", &alt_home), f.home().join("alternate/.openclaw/openclaw.json"));

    for bad in ["relative", "/tmp/../outside", "/tmp/invalid\n"] {
        let mut opts = f.opts.clone();
        opts.env.insert("CODEX_HOME".into(), bad.to_string());
        let err = get_client_config_target_with_options("codex", &opts).unwrap_err();
        assert_eq!(err, "配置路径不安全或存在额外覆盖，请使用手动配置。");
    }
}

fn opts_target(tool: &str, opts: &ClientConfigOptions) -> PathBuf {
    PathBuf::from(get_client_config_target_with_options(tool, opts).unwrap()["path"].as_str().unwrap())
}

#[tokio::test]
async fn unsupported_tools_and_invalid_requests_rejected() {
    let f = Fixture::new();
    let p = MockPrompter::new(true, None);
    for tool in ["deepseek", "unknown", "__proto__"] {
        let v = get_client_config_target_with_options(tool, &f.opts).unwrap();
        assert_eq!(v, json!({ "path": null, "supported": false }));
        let err: String = write_client_config_with_options(req(tool), &p, f.opts.clone()).await.unwrap_err();
        assert!(err.contains("不支持"));
    }
    for extra in [
        json!({ "path": "/tmp/no" }),
        json!({ "content": "{}" }),
        json!({ "project": "/tmp/no" }),
        json!({ "project": true }),
    ] {
        let mut r = req("claude");
        for (k, v) in extra.as_object().unwrap() {
            r[k] = v.clone();
        }
        assert!(write_client_config_with_options(r, &p, f.opts.clone()).await.is_err());
    }
    for change in [
        json!({ "apiKey": "key\nheader" }),
        json!({ "model": "__proto__" }),
        json!({ "model": "constructor" }),
        json!({ "model": "prototype" }),
        json!({ "baseUrl": "file:///tmp/no" }),
        json!({ "baseUrl": "https://user:pass@host" }),
        json!({ "baseUrl": "https://host/?key=secret" }),
        json!({ "baseUrl": "https://host/#frag" }),
        json!({ "apiKey": "x".repeat(4097) }),
        json!({ "model": "x".repeat(257) }),
        json!({ "baseUrl": "x".repeat(2049) }),
        json!({ "baseUrl": "  " }),
    ] {
        let mut r = req("claude");
        for (k, v) in change.as_object().unwrap() {
            r[k] = v.clone();
        }
        assert!(write_client_config_with_options(r, &p, f.opts.clone()).await.is_err(), "{:?}", change);
    }
    // project: false 仅 opencode 可用
    let mut r = req("opencode");
    r["project"] = json!(false);
    assert!(write_client_config_with_options(r, &p, f.opts.clone()).await.is_ok());
    assert_eq!(p.prompts.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn cancel_leaves_existing_and_missing_untouched() {
    let f = Fixture::new();
    let p = MockPrompter::new(false, None);
    let file = f.target("claude");
    let r1 = write_client_config_with_options(req("claude"), &p, f.opts.clone()).await.unwrap();
    assert_eq!(r1["canceled"], true);
    assert!(!file.parent().unwrap().exists());

    put(&file, "{\"keep\":true}");
    let r2 = write_client_config_with_options(req("claude"), &p, f.opts.clone()).await.unwrap();
    assert_eq!(r2, json!({ "path": file.to_string_lossy(), "backupPath": null, "canceled": true }));
    assert_eq!(fs::read_to_string(&file).unwrap(), "{\"keep\":true}");
    let entries: Vec<_> = fs::read_dir(file.parent().unwrap()).unwrap().collect();
    assert_eq!(entries.len(), 1);
}

#[tokio::test]
async fn opencode_project_selection_cancellation_and_jsonc() {
    let f = Fixture::new();
    let p = MockPrompter::new(true, Some(f.home().join("project")));
    let mut r = req("opencode");
    r["project"] = json!(true);
    let res = write_client_config_with_options(r, &p, f.opts.clone()).await.unwrap();
    assert_eq!(res["path"], json!(f.home().join("project/opencode.json").to_string_lossy()));
    assert!(!f.target("opencode").exists());

    let user_json = f.target("opencode");
    let user_jsonc = user_json.with_extension("jsonc");
    put(&user_jsonc, "{\n // Keep this comment\n \"theme\": \"dark\",\n}");
    assert_eq!(f.target("opencode"), user_jsonc);
    write_client_config_with_options(req("opencode"), &p, f.opts.clone()).await.unwrap();
    let text = fs::read_to_string(&user_jsonc).unwrap();
    assert!(text.contains("Keep this comment"));
    assert_eq!(parse_jsonc(&text)["theme"], "dark");

    put(&user_json, "{}");
    assert!(get_client_config_target_with_options("opencode", &f.opts).is_err());

    fs::remove_file(&user_json).unwrap();
    let p_cancel = MockPrompter::new(true, None);
    let mut r2 = req("opencode");
    r2["project"] = json!(true);
    let res2 = write_client_config_with_options(r2, &p_cancel, f.opts.clone()).await.unwrap();
    assert_eq!(res2, json!({ "path": null, "backupPath": null, "canceled": true }));
    assert_eq!(p_cancel.prompts.lock().unwrap().len(), 0);

    // 项目目录路径穿越拒绝
    let p_evil = MockPrompter::new(true, Some(PathBuf::from("/tmp/../evil")));
    let mut r3 = req("opencode");
    r3["project"] = json!(true);
    assert!(write_client_config_with_options(r3, &p_evil, f.opts.clone()).await.is_err());
}

#[tokio::test]
async fn model_arrays_merge_by_id_and_structure_checks() {
    let f = Fixture::new();
    let p = MockPrompter::new(true, None);
    let qwen = f.target("qwen_code");
    put(&qwen, &json!({
        "modelProviders": { "crewrouter": [{ "id": "other" }, { "id": "test-model", "contextWindowSize": 123 }], "openai": [{ "id": "unrelated" }] },
        "security": { "auth": { "keep": true } }
    }).to_string());
    write_client_config_with_options(req("qwen_code"), &p, f.opts.clone()).await.unwrap();
    let qc = read_parse("qwen_code", &qwen);
    assert_eq!(qc["modelProviders"]["crewrouter"].as_array().unwrap().len(), 2);
    assert_eq!(qc["modelProviders"]["crewrouter"][1]["contextWindowSize"], 123);
    assert_eq!(qc["modelProviders"]["openai"][0]["id"], "unrelated");
    assert_eq!(qc["security"]["auth"]["keep"], true);

    let claw = f.target("openclaw");
    put(&claw, &json!({
        "models": { "providers": { "crewrouter": { "models": [{ "id": "other" }, { "id": "test-model", "contextWindow": 123 }] }, "other": { "enabled": true } } },
        "agents": { "defaults": { "models": { "other/m": {} } } },
        "security": { "enabled": true }
    }).to_string());
    write_client_config_with_options(req("openclaw"), &p, f.opts.clone()).await.unwrap();
    let cc = read_parse("openclaw", &claw);
    assert_eq!(cc["models"]["providers"]["crewrouter"]["models"].as_array().unwrap().len(), 2);
    assert_eq!(cc["models"]["providers"]["crewrouter"]["models"][1]["contextWindow"], 123);
    assert_eq!(cc["agents"]["defaults"]["models"], json!({ "other/m": {} }));
    assert_eq!(cc["security"]["enabled"], true);

    for bad in [
        "{\"modelProviders\":{\"crewrouter\":[{\"name\":\"no-id\"}]}}",
        "{\"modelProviders\":{\"crewrouter\":[{\"id\":123}]}}",
        "{\"modelProviders\":{\"crewrouter\":\"not-array\"}}",
        "{\"modelProviders\":{\"crewrouter\":[{\"id\":\"test-model\"},{\"id\":\"test-model\"}]}}",
    ] {
        put(&qwen, bad);
        assert!(write_client_config_with_options(req("qwen_code"), &p, f.opts.clone()).await.is_err());
        assert_eq!(fs::read_to_string(&qwen).unwrap(), bad);
    }
}

#[tokio::test]
async fn damaged_include_ambiguous_comments_and_auth_overrides_fail_closed() {
    let f = Fixture::new();
    let cases: Vec<(&str, &str)> = vec![
        ("claude", "{broken unit-test-key"),
        ("claude", "{\"env\": []}"),
        ("claude", "{\"$include\":\"other\"}"),
        ("claude", "{\"env\":{},\"env\":{}}"),
        ("claude", "{\"__proto__\":{}}"),
        ("claude", "{\"constructor\":1}"),
        ("claude", "{\"include\":1}"),
        ("claude", "{\"profiles\":{}}"),
        ("claude", "{\"profile\":\"work\"}"),
        ("claude", "{\"managed\":true}"),
        ("claude", "{\"custom_providers\":[]}"),
        ("claude", "[]"),
        ("claude", "\"top-string\""),
        ("claude", ""),
        ("codex", "model=\"\"\"old\"\"\""),
        ("codex", "model='''old'''"),
        ("codex", "[model_providers.crewrouter]\nenv_key=\"OTHER\""),
        ("codex", "[model_providers.crewrouter]\nrequires_openai_auth = true"),
        ("codex", "[model_providers.crewrouter]\nauth = \"token\""),
        ("grok", "model = [broken"),
        ("grok", "[model.crewrouter]\nkey_env = \"OTHER\""),
        ("hermes", "# preserve\nmodel: {}"),
        ("hermes", "model: {} # inline comment"),
        ("hermes", "a: &a {}\nb: *a"),
        ("hermes", "a: !custom 1"),
        ("hermes", "a: 1\na: 2"),
        ("hermes", "[unclosed"),
        ("openclaw", "{ /* preserve */ models: {} }"),
        ("openclaw", "// line comment\n{\"models\":{}}"),
        ("openclaw", "{\"$include\": \"other.json\"}"),
        ("qwen_code", "{\"modelProviders\":{\"crewrouter\":[{\"id\":\"test-model\"},{\"id\":\"test-model\"}]}}"),
        ("qwen_code", "// c\n{\"modelProviders\":{\"crewrouter\":[{\"id\":\"other\"}]}}"),
        ("qwen_code", "{\"modelProviders\":{\"crewrouter\":[{\"id\":\"test-model\",\"apiKey\":null}]}}"),
        ("opencode", "{\"profile\":\"p\"}"),
    ];
    for (tool, text) in cases {
        let file = f.target(tool);
        put(&file, text);
        let err = write_client_config_with_options(req(tool), &p_always(), f.opts.clone()).await.unwrap_err();
        assert!(!err.contains("unit-test-key"), "leaked key: {}", err);
        assert_eq!(fs::read_to_string(&file).unwrap(), text, "changed for {:?}", text);
        let dir_entries: Vec<_> = fs::read_dir(file.parent().unwrap()).unwrap().collect();
        assert_eq!(dir_entries.len(), 1, "extra files for {:?}", text);
    }

    // 深度超过 40 拒绝
    let mut deep = serde_json::Map::new();
    let mut inner = Value::Object(Map::new());
    for _ in 0..45 {
        let mut m = serde_json::Map::new();
        m.insert("k".into(), inner);
        inner = Value::Object(m);
    }
    deep.insert("d".into(), inner);
    let deep_file = f.target("claude");
    put(&deep_file, &Value::Object(deep).to_string());
    assert!(write_client_config_with_options(req("claude"), &p_always(), f.opts.clone()).await.is_err());
}

fn p_always() -> MockPrompter {
    MockPrompter::new(true, None)
}

#[tokio::test]
async fn prompts_not_shown_for_parse_and_override_errors() {
    let f = Fixture::new();
    let p = p_always();
    let cases = [
        ("claude", "{\"profiles\":{}}"),
        ("codex", "model = \"\"\"x\"\"\""),
        ("hermes", "# c\na: 1"),
    ];
    for (tool, text) in cases {
        put(&f.target(tool), text);
        assert!(write_client_config_with_options(req(tool), &p, f.opts.clone()).await.is_err());
    }
    assert_eq!(p.prompts.lock().unwrap().len(), 0);
}

#[tokio::test]
async fn credential_overrides_fail_before_confirmation_without_leak() {
    let f = Fixture::new();
    let p = p_always();
    let cases = vec![
        ("opencode", json!({ "provider": { "crewrouter": { "options": { "headers": { "Authorization": "Bearer old-test-key" } } } } })),
        ("opencode", json!({ "provider": { "crewrouter": { "options": { "headers": { "authorization": "Bearer old-test-key" } } } } })),
        ("opencode", json!({ "provider": { "crewrouter": { "headers": { "AUTHORIZATION": "Bearer old-test-key" } } } })),
        ("opencode", json!({ "provider": { "crewrouter": { "headers": "bad-string" } } })),
        ("qwen_code", json!({ "modelProviders": { "crewrouter": [{ "id": "test-model", "apiKey": "old-test-key" }] } })),
        ("qwen_code", json!({ "modelProviders": { "crewrouter": [{ "id": "test-model", "envKey": "OLD_TEST_KEY" }] } })),
    ];
    for (tool, cfg) in cases {
        let file = f.target(tool);
        let text = cfg.to_string();
        put(&file, &text);
        let err: String = write_client_config_with_options(req(tool), &p, f.opts.clone()).await.unwrap_err();
        assert!(err.contains("认证"), "{}", err);
        assert!(!err.contains("old-test-key") && !err.contains("unit-test-key"));
        assert_eq!(fs::read_to_string(&file).unwrap(), text);
    }
    assert_eq!(p.prompts.lock().unwrap().len(), 0);

    // 非目标模型的 apiKey 不阻塞，且不删除该模型条目
    let qwen = f.target("qwen_code");
    put(&qwen, &json!({ "modelProviders": { "crewrouter": [{ "id": "other", "apiKey": "other-key" }] } }).to_string());
    write_client_config_with_options(req("qwen_code"), &p, f.opts.clone()).await.unwrap();
    let qc = read_parse("qwen_code", &qwen);
    assert_eq!(qc["modelProviders"]["crewrouter"][0]["apiKey"], "other-key");
}

#[tokio::test]
async fn toml_datetimes_rejected_before_confirm() {
    let f = Fixture::new();
    let p = p_always();
    for tool in ["codex", "grok"] {
        for value in ["1979-05-27T07:32:00Z", "1979-05-27T07:32:00", "1979-05-27", "07:32:00"] {
            let file = f.target(tool);
            let text = format!("[unrelated]\nvalue = {}\n", value);
            put(&file, &text);
            let err: String = write_client_config_with_options(req(tool), &p, f.opts.clone()).await.unwrap_err();
            assert!(err.contains("日期时间"), "{}", err);
            assert_eq!(fs::read_to_string(&file).unwrap(), text);
        }
    }
    assert_eq!(p.prompts.lock().unwrap().len(), 0);
}

#[tokio::test]
async fn json5_duplicate_keys_unsafe_ints_and_unsupported_syntax_fail_closed() {
    let f = Fixture::new();
    let p = p_always();
    let file = f.target("openclaw");
    for text in [
        "{\"keep\":1,\"keep\":2}",
        "{\"keep\":{\"value\":1,\"value\":2}}",
        "{\"keep\":1,\"\\u006beep\":2}",
        "{\"keep\":9007199254740993}",
        "{\"keep\":-9007199254740993}",
        "{keep: 1}",
        "{'keep': 1}",
        "{\"keep\":0x20000000000001}",
        "{\"keep\":NaN}",
        "{\"keep\":1e400}",
        "// comment\n{\"keep\":1}",
        "{ /* c */ \"keep\":1}",
        "['url//not-comment']",
    ] {
        // 最后一项虽非对象也应失败（顶层数组）
        put(&file, text);
        assert!(write_client_config_with_options(req("openclaw"), &p, f.opts.clone()).await.is_err(), "{}", text);
        assert_eq!(fs::read_to_string(&file).unwrap(), text);
    }
    assert_eq!(p.prompts.lock().unwrap().len(), 0);

    put(&file, "{\"keep\":9007199254740991,}");
    write_client_config_with_options(req("openclaw"), &p, f.opts.clone()).await.unwrap();
    let parsed = parse_jsonc(&fs::read_to_string(&file).unwrap());
    assert_eq!(parsed["keep"], json!(9_007_199_254_740_991u64));
}

#[tokio::test]
async fn json5_url_with_double_slash_inside_string_not_treated_as_comment() {
    let f = Fixture::new();
    let p = p_always();
    let file = f.target("openclaw");
    put(&file, "{\"keep\":\"https://example.test/path\"}");
    write_client_config_with_options(req("openclaw"), &p, f.opts.clone()).await.unwrap();
    let parsed = read_parse("openclaw", &file);
    assert_eq!(parsed["keep"], "https://example.test/path");
    check_tool("openclaw", &parsed);
}

#[tokio::test]
async fn existing_effort_and_context_settings_survive() {
    let f = Fixture::new();
    let p = p_always();
    let claude = f.target("claude");
    put(&claude, "{\"effortLevel\":\"medium\",\"keep\":true}");
    write_client_config_with_options(req("claude"), &p, f.opts.clone()).await.unwrap();
    let c = read_parse("claude", &claude);
    assert_eq!(c["effortLevel"], "medium");
    assert_eq!(c["env"]["ANTHROPIC_DEFAULT_HAIKU_MODEL"], "test-model");
    assert_eq!(c["env"]["ANTHROPIC_DEFAULT_SONNET_MODEL"], "test-model");
    assert_eq!(c["env"]["ANTHROPIC_DEFAULT_OPUS_MODEL"], "test-model");

    let grok = f.target("grok");
    put(&grok, "[model.crewrouter]\ncontext_window=64000\n");
    write_client_config_with_options(req("grok"), &p, f.opts.clone()).await.unwrap();
    assert_eq!(read_parse("grok", &grok)["model"]["crewrouter"]["context_window"], 64000);

    put(&claude, "{}");
    put(&grok, "keep=true\n");
    write_client_config_with_options(req("claude"), &p, f.opts.clone()).await.unwrap();
    write_client_config_with_options(req("grok"), &p, f.opts.clone()).await.unwrap();
    assert_eq!(read_parse("claude", &claude)["effortLevel"], "high");
    let grok_val = read_parse("grok", &grok);
    assert_eq!(grok_val["model"]["crewrouter"]["context_window"], 200000);
    assert!(grok_val["model"]["crewrouter"]["context_window"].is_i64() || grok_val["model"]["crewrouter"]["context_window"].is_u64());
}

#[tokio::test]
async fn codex_false_auth_consecutive_updates() {
    let f = Fixture::new();
    let p = p_always();
    write_client_config_with_options(req("codex"), &p, f.opts.clone()).await.unwrap();
    let mut r = req("codex");
    r["apiKey"] = json!("updated-test-key");
    write_client_config_with_options(r, &p, f.opts.clone()).await.unwrap();
    let provider = read_parse("codex", &f.target("codex"))["model_providers"]["crewrouter"].clone();
    assert_eq!(provider["requires_openai_auth"], false);
    assert_eq!(provider["experimental_bearer_token"], "updated-test-key");
    assert_eq!(provider["base_url"], "https://router.example/v1");
}

#[tokio::test]
async fn toml_preserves_comments_quoted_keys_hashes_and_array_tables() {
    for tool in ["codex", "grok"] {
        let f = Fixture::new();
        let p = p_always();
        let file = f.target(tool);
        let before = format!(
            "# keep header\n{}sentinel = \"https://example.test/#fragment\"\n[projects.\"/tmp/project\"] # keep table comment\ntrust_level = \"trusted\"\n[[hooks.start]]\ncommand = \"echo first\"\n[[hooks.start]]\ncommand = \"echo second\"\n",
            if tool == "codex" { "model = \"old\" # keep inline\n" } else { "" }
        );
        put(&file, &before);
        let result = write_client_config_with_options(req(tool), &p, f.opts.clone()).await.unwrap();
        let output = fs::read_to_string(&file).unwrap();
        assert!(output.contains("# keep header"));
        assert!(output.contains("[projects.\"/tmp/project\"] # keep table comment\ntrust_level = \"trusted\""));
        if tool == "codex" {
            assert!(output.contains("model = \"test-model\" # keep inline"));
        }
        let parsed = read_parse(tool, &file);
        assert_eq!(parsed["sentinel"], "https://example.test/#fragment");
        assert_eq!(parsed["hooks"]["start"], json!([{ "command": "echo first" }, { "command": "echo second" }]));
        assert_eq!(fs::read_to_string(result["backupPath"].as_str().unwrap()).unwrap(), before);
        check_tool(tool, &parsed);

        let mut r = req(tool);
        r["model"] = json!("new-model");
        write_client_config_with_options(r, &p, f.opts.clone()).await.unwrap();
        let after = read_parse(tool, &file);
        let model_val = if tool == "codex" { after["model"].clone() } else { after["model"]["crewrouter"]["model"].clone() };
        assert_eq!(model_val, "new-model");
        // 未改动的行仍保持原格式
        assert!(fs::read_to_string(&file).unwrap().contains("sentinel = \"https://example.test/#fragment\""));
    }
}

#[tokio::test]
async fn toml_dotted_keys_and_inline_tables() {
    let f = Fixture::new();
    let p = p_always();
    for before in [
        "model=\"old\"\r\nmodel_providers.crewrouter = { name = \"old\" } # provider comment\r\n",
        "# root comment\nmodel_providers.crewrouter.name = \"old\"",
        "model = \"old\"\n[model_providers.crewrouter] # table\nname = \"old\"\n",
    ] {
        let file = f.target("codex");
        put(&file, before);
        write_client_config_with_options(req("codex"), &p, f.opts.clone()).await.unwrap();
        let text = fs::read_to_string(&file).unwrap();
        check_tool("codex", &parse_as("codex", &text));
        let expected_comment = if before.contains("# provider") { "# provider comment" } else if before.contains("# root") { "# root comment" } else { "# table" };
        assert!(text.contains(expected_comment));
    }
}

#[tokio::test]
async fn jsonc_preserves_comments_and_rejects_commented_array_rewrite() {
    let f = Fixture::new();
    let p = p_always();
    let file = f.target("claude");
    let original = "{\n  // 顶部注释\n  \"env\": {\n    \"KEEP_ME\": \"1\", // 行尾注释\n  },\n  \"theme\": \"dark\"\n}\n";
    put(&file, original);
    write_client_config_with_options(req("claude"), &p, f.opts.clone()).await.unwrap();
    let out = fs::read_to_string(&file).unwrap();
    assert!(out.contains("// 顶部注释"));
    assert!(out.contains("// 行尾注释"));
    assert!(out.contains("\"KEEP_ME\": \"1\""));
    assert!(out.contains("\"theme\": \"dark\""));
    let parsed = parse_jsonc(&out);
    check_tool("claude", &parsed);
    assert_eq!(parsed["theme"], "dark");

    // claude_desktop 数组 inferenceModels 已存在且全文有注释时拒绝替换
    let files = f.desktop_files();
    let profile_file = &files[3];
    put(profile_file, "{\n  // keep\n  \"inferenceModels\": [{ \"name\": \"old\" }]\n}");
    let err: String = write_client_config_with_options(req("claude_desktop"), &p, f.opts.clone()).await.unwrap_err();
    assert!(err.contains("注释"), "{}", err);
}

#[cfg(unix)]
#[tokio::test]
async fn symlinks_hardlinks_and_ownership_guards() {
    use std::os::unix::fs as unix_fs;
    let f = Fixture::new();
    let p = p_always();
    let outside = f.home().join("outside");
    fs::create_dir_all(&outside).unwrap();
    unix_fs::symlink(&outside, f.home().join(".claude")).unwrap();
    let err: String = write_client_config_with_options(req("claude"), &p, f.opts.clone()).await.unwrap_err();
    assert!(err.contains("符号链接"), "{}", err);
    assert!(get_client_config_target_with_options("claude", &f.opts).is_err());

    fs::remove_file(f.home().join(".claude")).unwrap();
    fs::create_dir_all(f.home().join(".claude")).unwrap();
    let orig = outside.join("config");
    put(&orig, "{}");
    let target = f.home().join(".claude/settings.json");
    unix_fs::symlink(&orig, &target).unwrap();
    let err: String = write_client_config_with_options(req("claude"), &p, f.opts.clone()).await.unwrap_err();
    assert!(err.contains("符号链接"));
    fs::remove_file(&target).unwrap();

    fs::hard_link(&orig, &target).unwrap();
    let err: String = write_client_config_with_options(req("claude"), &p, f.opts.clone()).await.unwrap_err();
    assert!(err.contains("普通独立"), "{}", err);
    assert_eq!(fs::read_to_string(&orig).unwrap(), "{}");
    assert_eq!(p.prompts.lock().unwrap().len(), 0);
}

#[cfg(unix)]
#[tokio::test]
async fn directory_ancestor_not_directory_rejected() {
    let f = Fixture::new();
    let p = p_always();
    put(&f.home().join(".claude"), "i am a file");
    let err: String = write_client_config_with_options(req("claude"), &p, f.opts.clone()).await.unwrap_err();
    assert!(err.contains("不是目录") || err.contains("不安全"), "{}", err);
}

#[tokio::test]
async fn size_limit_managed_files_and_profile_env_overrides() {
    let f = Fixture::new();
    let p = p_always();
    put(&f.target("claude"), &" ".repeat(1024 * 1024 + 1));
    let err: String = write_client_config_with_options(req("claude"), &p, f.opts.clone()).await.unwrap_err();
    assert!(err.contains("过大"), "{}", err);
    fs::remove_file(f.target("claude")).unwrap();

    put(&f.home().join(".claude/managed-settings.json"), "{}");
    assert!(get_client_config_target_with_options("claude", &f.opts).is_err());
    fs::remove_file(f.home().join(".claude/managed-settings.json")).unwrap();
    put(&f.home().join(".claude/settings.local.json"), "{}");
    assert!(get_client_config_target_with_options("claude", &f.opts).is_err());

    put(&f.home().join(".codex/managed_config.toml"), "");
    assert!(get_client_config_target_with_options("codex", &f.opts).is_err());
    put(&f.home().join(".openclaw/clawdbot.json"), "{}");
    assert!(get_client_config_target_with_options("openclaw", &f.opts).is_err());
    put(&f.home().join(".openclaw/moltbot.json"), "{}");
    assert!(get_client_config_target_with_options("openclaw", &f.opts).is_err());

    for (tool, key, val) in [
        ("hermes", "HERMES_PROFILE", "work"),
        ("openclaw", "OPENCLAW_PROFILE", "work"),
        ("opencode", "OPENCODE_CONFIG", "/tmp/x.json"),
        ("opencode", "OPENCODE_CONFIG_DIR", "/tmp/x"),
        ("opencode", "OPENCODE_CONFIG_CONTENT", "{}"),
    ] {
        let mut opts = f.opts.clone();
        opts.env.insert(key.to_string(), val.to_string());
        assert!(get_client_config_target_with_options(tool, &opts).is_err());
        assert!(write_client_config_with_options(req(tool), &p, opts).await.is_err());
    }
}

#[tokio::test]
async fn concurrent_writes_busy_lock_and_external_change_toctou() {
    // 并发 busy 保护
    let f = Fixture::new();
    let p = std::sync::Arc::new(MockPrompter::new(true, None));
    p.block_in_confirm.store(true, Ordering::SeqCst);
    let p1 = p.clone();
    let opts1 = f.opts.clone();
    let handle = tokio::spawn(async move {
        write_client_config_with_options(req("claude"), &*p1, opts1).await
    });
    tokio::time::timeout(std::time::Duration::from_secs(15), p.entered_notify.notified()).await.expect("first write must reach confirm");
    let p2 = MockPrompter::new(true, None);
    let err: String = write_client_config_with_options(req("claude"), &p2, f.opts.clone()).await.unwrap_err();
    assert!(err.contains("正在进行"), "{}", err);
    p.release_notify.notify_one();
    assert!(handle.await.unwrap().is_ok());
    assert_eq!(p.prompts.lock().unwrap().len(), 1);

    // confirm 期间外部修改文件 -> 拒绝覆盖
    let f2 = Fixture::new();
    let file = f2.target("claude");
    let p3 = MockPrompter::new(true, None);
    let f_path = file.clone();
    *p3.on_confirm.lock().unwrap() = Some(Box::new(move || {
        put(&f_path, "{\"external\":true}");
    }));
    let err: String = write_client_config_with_options(req("claude"), &p3, f2.opts.clone()).await.unwrap_err();
    assert!(err.contains("已变化"), "{}", err);
    assert_eq!(fs::read_to_string(&file).unwrap(), "{\"external\":true}");
    let entries: Vec<_> = fs::read_dir(file.parent().unwrap()).unwrap().collect();
    assert_eq!(entries.len(), 1);

    // is_trusted 一开始就 false
    let p4 = MockPrompter::new(true, None);
    p4.trusted_through_call.store(0, Ordering::SeqCst);
    let err: String = write_client_config_with_options(req("claude"), &p4, f.opts.clone()).await.unwrap_err();
    assert!(err.contains("页面已变化"), "{}", err);

    // is_trusted 最后一次提交前才翻转为 false（第 2 次调用返回 false） -> 原文件不变且无临时文件残留
    let p5 = MockPrompter::new(true, None);
    p5.trusted_through_call.store(1, Ordering::SeqCst);
    let orig_file = f.target("claude");
    put(&orig_file, "{\"before\":true}");
    let err: String = write_client_config_with_options(req("claude"), &p5, f.opts.clone()).await.unwrap_err();
    assert!(err.contains("已变化"), "{}", err);
    assert_eq!(fs::read_to_string(&orig_file).unwrap(), "{\"before\":true}");
    let entries: Vec<_> = fs::read_dir(orig_file.parent().unwrap()).unwrap().collect();
    assert!(entries.iter().all(|e| !e.as_ref().unwrap().file_name().to_string_lossy().ends_with(".tmp")), "temporary file left behind");
}

#[tokio::test]
async fn claude_desktop_toctou_change_after_confirm_writes_nothing() {
    let f = Fixture::new();
    let files = f.desktop_files();
    put(&files[0], "{\"keep\":1}");
    let p = MockPrompter::new(true, None);
    let target_file = files[2].clone();
    *p.on_confirm.lock().unwrap() = Some(Box::new(move || {
        put(&target_file, "{\"tampered\":true}");
    }));
    let err: String = write_client_config_with_options(req("claude_desktop"), &p, f.opts.clone()).await.unwrap_err();
    assert!(err.contains("已变化"));
    assert_eq!(fs::read_to_string(&files[0]).unwrap(), "{\"keep\":1}");
    assert_eq!(fs::read_to_string(&files[2]).unwrap(), "{\"tampered\":true}");
    assert!(!files[1].exists());
    assert!(!files[3].exists());
}

#[tokio::test]
async fn url_normalization_rules_per_tool() {
    let f = Fixture::new();
    let p = p_always();
    for (tool, input, expected) in [
        ("codex", "https://router.example/", "https://router.example/v1"),
        ("codex", "https://router.example/v1", "https://router.example/v1"),
        ("claude", "https://router.example/v1/", "https://router.example"),
        ("claude", "https://router.example/V1", "https://router.example/V1"),
        ("grok", "https://router.example", "https://router.example/v1"),
        ("claude_desktop", "https://router.example/V1", "https://router.example"),
    ] {
        let mut r = req(tool);
        r["baseUrl"] = json!(input);
        write_client_config_with_options(r, &p, f.opts.clone()).await.unwrap();
        if tool == "claude_desktop" {
            let profile: Value = serde_json::from_str(&fs::read_to_string(f.desktop_files().get(3).unwrap().clone()).unwrap()).unwrap();
            assert_eq!(profile["inferenceGatewayBaseUrl"], expected);
        } else {
            let parsed = read_parse(tool, &f.target(tool));
            let got = match tool {
                "codex" => parsed["model_providers"]["crewrouter"]["base_url"].as_str().unwrap(),
                "claude" => parsed["env"]["ANTHROPIC_BASE_URL"].as_str().unwrap(),
                "grok" => parsed["model"]["crewrouter"]["base_url"].as_str().unwrap(),
                _ => unreachable!(),
            };
            assert_eq!(got, expected, "{} {}", tool, input);
        }
    }
}

#[test]
fn default_options_reads_process_env_and_os() {
    let d = ClientConfigOptions::default();
    assert!(!d.platform.is_empty());
    assert!(d.home.is_absolute());
}
