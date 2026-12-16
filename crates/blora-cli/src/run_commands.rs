use blora_runtime::{CancelToken, DEFAULT_MAX_TURNS, PermissionMode, RunOptions, Runtime};
use blora_storage::CreateSession;
use blora_types::{Mode, SessionId};
use std::sync::Arc;

pub(super) struct HeadlessExit {
    pub code: i32,
    message: String,
}

impl std::fmt::Display for HeadlessExit {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(formatter, "{}", self.message)
    }
}

impl std::fmt::Debug for HeadlessExit {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("HeadlessExit")
            .field("code", &self.code)
            .field("message", &self.message)
            .finish()
    }
}

impl std::error::Error for HeadlessExit {}

pub(super) fn headless(
    cli: &super::Cli,
    runtime: Runtime,
) -> Result<(), Box<dyn std::error::Error>> {
    let prompt = if let Some(prompt) = cli.print.as_ref().filter(|prompt| !prompt.is_empty()) {
        prompt.clone()
    } else {
        let mut buffer = String::new();
        std::io::Read::read_to_string(&mut std::io::stdin(), &mut buffer)?;
        buffer
    };
    if prompt.trim().is_empty() {
        return Err("prompt is empty; pass it after -p or on stdin".into());
    }
    let workspace = cli.workspace.clone().unwrap_or(std::env::current_dir()?);
    let workspace_path = workspace
        .canonicalize()
        .unwrap_or(workspace)
        .display()
        .to_string();
    let session_id = if let Some(id) = &cli.session {
        SessionId::parse(id)?
    } else {
        let title: String = prompt.chars().take(80).collect();
        runtime.create_session(CreateSession {
            title: Some(title),
            workspace_path,
            mode: Mode::Code,
            parent_session_id: None,
        })?
    };
    let permission = cli.permission;
    let auto_approve = permission.map_or(cli.yes, PermissionMode::auto_approve);
    let events = runtime.subscribe();
    let streaming = cli.output_format == "stream-json";
    let stop = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let stop_flag = Arc::clone(&stop);
    let printer = streaming.then(|| {
        std::thread::spawn(move || {
            use std::sync::atomic::Ordering;
            while !stop_flag.load(Ordering::Relaxed) {
                match events.recv_timeout(std::time::Duration::from_millis(40)) {
                    Ok(event) => {
                        if let Ok(line) = serde_json::to_string(&event) {
                            println!("{line}");
                        }
                    }
                    Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
                    Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
                }
            }
            while let Ok(event) = events.try_recv() {
                if let Ok(line) = serde_json::to_string(&event) {
                    println!("{line}");
                }
            }
        })
    });
    let run_result = runtime.run(
        &session_id,
        &prompt,
        &CancelToken::new(),
        &RunOptions {
            model: cli.model.clone().unwrap_or_default(),
            auto_approve,
            interactive: false,
            can_ask: false,
            max_turns: cli.max_turns.unwrap_or(DEFAULT_MAX_TURNS),
            provider: cli.provider.clone().unwrap_or_default(),
            read_only: false,
            worktree: false,
            passport_user_token: None,
            permission,
            attachments: Vec::new(),
            output_schema: None,
            tool_allowlist: None,
            tool_denylist: std::collections::BTreeSet::new(),
            model_token_limits: Default::default(),
            recap: cli.recap_option(),
            internal: false,
        },
    );
    stop.store(true, std::sync::atomic::Ordering::Relaxed);
    if let Some(printer) = printer {
        let _ = printer.join();
    }
    let assistant = last_assistant(&runtime, &session_id).unwrap_or_default();
    let approval = run_result
        .as_ref()
        .err()
        .is_some_and(|error| error.to_string().contains("approval required"));
    let result = serde_json::json!({
        "session_id": session_id.to_string(),
        "ok": run_result.is_ok(),
        "approval_required": approval,
        "result": assistant,
        "error": run_result.as_ref().err().map(ToString::to_string),
    });
    match cli.output_format.as_str() {
        "json" => println!("{result}"),
        "stream-json" => println!(
            "{}",
            serde_json::json!({ "type": "result", "session_id": session_id.to_string(), "ok": run_result.is_ok(), "approval_required": approval, "result": assistant, "error": run_result.as_ref().err().map(ToString::to_string) })
        ),
        _ => {
            eprintln!("session {session_id}");
            if !assistant.is_empty() {
                println!("{assistant}");
            }
        }
    }
    match run_result {
        Ok(_) => Ok(()),
        Err(error) if approval => Err(Box::new(HeadlessExit {
            code: 2,
            message: error.to_string(),
        })),
        Err(error) => Err(error.into()),
    }
}

fn last_assistant(
    runtime: &Runtime,
    session_id: &SessionId,
) -> Result<String, blora_types::BloraError> {
    Ok(runtime
        .show_session(session_id)?
        .transcript
        .iter()
        .rev()
        .find_map(|item| {
            if let blora_session::TranscriptItem::Assistant { text, .. } = item {
                Some(text.clone())
            } else {
                None
            }
        })
        .unwrap_or_default())
}

pub(super) fn dispatch(
    runtime: &Runtime,
    session: String,
    prompt: String,
    yes: bool,
    permission: Option<PermissionMode>,
    model: Option<String>,
    provider: Option<String>,
    worktree: bool,
    recap: Option<bool>,
) -> Result<(), Box<dyn std::error::Error>> {
    let session_id = SessionId::parse(&session)?;
    let auto_approve = permission.map_or(yes, PermissionMode::auto_approve);
    let run_id = runtime.run(
        &session_id,
        &prompt,
        &CancelToken::new(),
        &RunOptions {
            model: model.unwrap_or_default(),
            auto_approve,
            interactive: false,
            can_ask: false,
            max_turns: DEFAULT_MAX_TURNS,
            provider: provider.unwrap_or_default(),
            read_only: false,
            worktree,
            passport_user_token: None,
            permission,
            attachments: Vec::new(),
            output_schema: None,
            tool_allowlist: None,
            tool_denylist: std::collections::BTreeSet::new(),
            model_token_limits: Default::default(),
            recap,
            internal: false,
        },
    )?;
    println!("run {run_id}");
    crate::output::print_projection(runtime, &session_id)?;
    Ok(())
}
