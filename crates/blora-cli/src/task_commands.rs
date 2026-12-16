use blora_runtime::Runtime;
use blora_storage::CreateTask;
use blora_types::{SessionId, TaskId};
use chrono::{Duration, Utc};
use clap::Subcommand;

#[derive(Debug, Subcommand)]
pub(crate) enum TaskCommands {
    Create {
        #[arg(long)]
        session: String,
        #[arg(long)]
        title: String,
        #[arg(long)]
        prompt: String,
        /// Delay such as 10s, 5m, or 1h.
        #[arg(long)]
        r#in: Option<String>,
        /// 5-field cron expression, for example `0 * * * *`.
        #[arg(long)]
        cron: Option<String>,
        #[arg(long)]
        yes: bool,
    },
    List {
        #[arg(long)]
        session: Option<String>,
    },
    Show {
        id: String,
    },
    Cancel {
        id: String,
    },
    Pause {
        id: String,
    },
    Resume {
        id: String,
    },
    /// Run due tasks once.
    Pump,
}

pub(super) fn dispatch(
    runtime: &Runtime,
    command: TaskCommands,
) -> Result<(), Box<dyn std::error::Error>> {
    match command {
        TaskCommands::Create {
            session,
            title,
            prompt,
            r#in,
            cron,
            yes,
        } => {
            let delay_until = r#in.as_deref().map(parse_delay).transpose()?;
            let id = runtime.create_task(CreateTask {
                session_id: SessionId::parse(&session)?,
                title,
                prompt,
                delay_until,
                max_attempts: 3,
                auto_approve: yes,
                cron,
            })?;
            println!("{id}");
        }
        TaskCommands::List { session } => {
            let session_id = session.as_deref().map(SessionId::parse).transpose()?;
            for task in runtime.list_tasks(session_id.as_ref())? {
                println!(
                    "{}  {}  {}  attempt={}/{}",
                    task.id,
                    task.status.as_str(),
                    task.title,
                    task.attempt,
                    task.max_attempts
                );
            }
        }
        TaskCommands::Show { id } => {
            let task = runtime.get_task(&TaskId::parse(&id)?)?;
            println!(
                "{}  {}  session={}  delay={:?}\n{}",
                task.id,
                task.status.as_str(),
                task.session_id,
                task.delay_until,
                task.prompt
            );
        }
        TaskCommands::Cancel { id } => {
            runtime.cancel_task(&TaskId::parse(&id)?)?;
            println!("cancelled {id}");
        }
        TaskCommands::Pause { id } => {
            runtime.pause_task(&TaskId::parse(&id)?)?;
            println!("paused {id}");
        }
        TaskCommands::Resume { id } => {
            runtime.resume_task(&TaskId::parse(&id)?)?;
            println!("resumed {id}");
        }
        TaskCommands::Pump => {
            let finished = runtime.pump()?;
            if finished.is_empty() {
                println!("no due tasks");
            } else {
                for id in finished {
                    println!("pumped {id}");
                }
            }
        }
    }
    Ok(())
}

fn parse_delay(spec: &str) -> Result<chrono::DateTime<Utc>, Box<dyn std::error::Error>> {
    let amount = spec
        .trim()
        .trim_end_matches(|character: char| character.is_ascii_alphabetic())
        .parse::<i64>()?;
    let duration = if spec.ends_with('s') {
        Duration::seconds(amount)
    } else if spec.ends_with('m') {
        Duration::minutes(amount)
    } else if spec.ends_with('h') {
        Duration::hours(amount)
    } else {
        return Err("delay must end with s, m, or h".into());
    };
    Ok(Utc::now() + duration)
}
