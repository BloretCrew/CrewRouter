use blora_runtime::{RunOptions, Runtime};
use blora_types::{AgentId, SessionId};
use clap::Subcommand;

#[derive(Debug, Subcommand)]
pub(crate) enum AgentCommands {
    Resume {
        id: String,
        prompt: String,
        #[arg(long)]
        yes: bool,
    },
    List {
        #[arg(long)]
        session: String,
    },
    Steer {
        id: String,
        message: String,
    },
    Cancel {
        id: String,
    },
    Message {
        id: String,
        text: String,
        #[arg(long)]
        from: String,
        #[arg(long, default_value = "queue", value_parser = ["queue", "wake"]) ]
        delivery: String,
        #[arg(long)]
        message_id: Option<String>,
    },
    Messages {
        id: String,
        #[arg(long)]
        from: String,
        #[arg(long)]
        status: Option<String>,
        #[arg(long, default_value_t = 0)]
        after: i64,
        #[arg(long, default_value_t = 50)]
        limit: usize,
        #[arg(long)]
        show_body: bool,
    },
    FollowUp {
        id: String,
        prompt: String,
        #[arg(long)]
        request_key: Option<String>,
        #[arg(long)]
        yes: bool,
    },
    TeamBoard {
        session: String,
        #[arg(default_value = "list")]
        command: String,
    },
}

pub(super) fn dispatch(
    runtime: &Runtime,
    command: AgentCommands,
) -> Result<(), Box<dyn std::error::Error>> {
    match command {
        AgentCommands::List { session } => {
            let parent = SessionId::parse(&session)?;
            for agent in runtime.list_subagents(&parent)? {
                println!(
                    "{}  {}  {}  shared workspace  {}",
                    agent.id,
                    agent.role,
                    agent.status,
                    agent.summary.as_deref().unwrap_or("-")
                );
            }
        }
        AgentCommands::Steer { id, message } => {
            let id = AgentId::parse(&id)?;
            runtime.steer_subagent(&id, &message)?;
            println!("queued for {id}");
        }
        AgentCommands::Cancel { id } => {
            let id = AgentId::parse(&id)?;
            runtime.cancel_subagent(&id)?;
            println!("cancel requested for {id}");
        }
        AgentCommands::Resume { id, prompt, yes } => {
            let agent_id = AgentId::parse(&id)?;
            let options = RunOptions {
                auto_approve: yes,
                ..RunOptions::default()
            };
            let resumed = runtime.resume_subagent(&agent_id, &prompt, &options)?;
            println!("resumed {resumed}");
        }
        AgentCommands::Message {
            id,
            text,
            from,
            delivery,
            message_id,
        } => {
            let agent_id = AgentId::parse(&id)?;
            let sender = SessionId::parse(&from)?;
            let key = message_id.unwrap_or_else(|| blora_types::EventId::generate().to_string());
            let item = runtime.send_agent_message(
                &sender,
                &agent_id,
                &key,
                &text,
                &delivery,
                &RunOptions::default(),
                &blora_types::CancelToken::new(),
            )?;
            println!("message {} {} ({})", item.id, item.status, key);
        }
        AgentCommands::Messages {
            id,
            from,
            status,
            after,
            limit,
            show_body,
        } => {
            let agent_id = AgentId::parse(&id)?;
            let sender = SessionId::parse(&from)?;
            for item in runtime.agent_messages_for_session(
                &agent_id,
                &sender,
                status.as_deref(),
                after,
                limit,
            )? {
                if show_body {
                    println!("{}  {}  {}", item.id, item.status, item.text);
                } else {
                    println!(
                        "{}  {}  {}",
                        item.id,
                        item.status,
                        item.message_kind.as_deref().unwrap_or("text")
                    );
                }
            }
        }
        AgentCommands::FollowUp {
            id,
            prompt,
            request_key,
            yes,
        } => {
            let agent_id = AgentId::parse(&id)?;
            let key = request_key.unwrap_or_else(|| blora_types::EventId::generate().to_string());
            let options = RunOptions {
                auto_approve: yes,
                ..RunOptions::default()
            };
            let (task, run) =
                runtime.follow_up_subagent_with_task(&agent_id, &prompt, &key, &options)?;
            println!("task {task} run {run} request_key {key}");
        }
        AgentCommands::TeamBoard { .. } => {
            return Err("agent team-board requires the authenticated daemon API".into());
        }
    }
    Ok(())
}

pub(crate) fn dispatch_team_board(
    client: &blora_tui::daemon_client::DaemonClient,
    session: &str,
    command: &str,
) -> Result<(), Box<dyn std::error::Error>> {
    println!("{}", client.team_board_command(session, command)?);
    Ok(())
}
