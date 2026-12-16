# Rust SDK quickstart

`blora-sdk` embeds the existing Blora Agent runtime in a Rust process. The crate
is GPL-3.0-or-later; use the stdio sidecar protocol for Node.js and Python.

## Add the dependency

```toml
[dependencies]
blora-sdk = { git = "https://github.com/BloretCrew/Blora-Agent" }
```

Pin `rev` to a tested commit for deployment. This is a workspace-coupled SDK:
independent crates.io publication requires versioned internal dependencies and
publishing them in dependency order, then testing the resolved registry graph
from a clean consumer project. The Git dependency works without that publication.

## Web/chat profile

```rust,no_run
use blora_sdk::{Agent, Profile, ProviderConfig};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let agent = Agent::builder()
        .profile(Profile::web())
        .provider(ProviderConfig::openai(
            std::env::var("MODEL_KEY")?,
            "chat-model",
        ))
        .build()?;

    let session = agent.create_session()?;
    let outcome = session.run_blocking("How do I reset my password?")?;
    println!("{}", outcome.final_text);
    agent.shutdown()?;
    Ok(())
}
```

The web profile defaults to a private temporary workspace and in-memory
SQLite, disables shell/filesystem/process tools and global `~/.blora` discovery,
and uses `AllowReadOnly` approvals plus dismissed questions. Provider credentials
must be supplied explicitly; the SDK never silently falls back to a synthetic provider.
File-backed web storage uses a sibling `<database>.workspace` directory so a
reopened session can continue after process exit. Keep the database and workspace
together, and restrict access to both.

## Register a host tool

```rust,no_run
use blora_sdk::{tool, Agent, Profile, ProviderConfig, ToolOutcome};
use serde_json::json;
use std::sync::Arc;

let lookup = tool(
    "lookup_order",
    "Look up an order by ID",
    json!({
        "type": "object",
        "properties": {"id": {"type": "string"}},
        "required": ["id"]
    }),
    true,
    |_ctx, args| {
        let id = args["id"].as_str().unwrap_or_default();
        Ok(ToolOutcome::text(format!("Order {id}: shipped")))
    },
);

let agent = Agent::builder()
    .profile(Profile::web())
    .provider(ProviderConfig::openai("key", "model"))
    .tool(lookup)
    .build()?;
# Ok::<(), Box<dyn std::error::Error>>(())
```

Tools are registered before the first run. `read_only` tools can run without
approval; state-changing tools default to requiring approval.

## Events and cancellation

`Session::run()` returns a `RunHandle` on a worker thread. `RunHandle::events()`
replays the canonical event log by sequence and fills gaps from storage. Call
`cancel()`, `approve()`, or `answer()` while the run is waiting. Dropping the
handle cancels the run unless `detach()` was called.

## Storage and licensing

`Storage::memory()` and `Storage::file(path)` use SQLite. For a host store,
`Agent::builder().store(Arc::new(custom_store))` supplies a `Store` directly to
the runtime and takes precedence over built-in storage. Rust linking and
distribution are subject to GPL-3.0-or-later; Node/Python use a process boundary.

For a trusted local workspace, use `Profile::full()`, call `workspace(path)`
and `sqlite(database)`, and install a host `ApprovalPolicy` explicitly. Keep the
session ID returned by `session.id()` and reuse it with `agent.open_session(&id)`
after restart. `session.event_page(cursor, 100)` provides bounded replay from
the canonical event log. Do not automatically rerun prompts after a crash:
previously requested tools may already have side effects.

See [`host_composition.rs`](../../crates/blora-sdk/examples/host_composition.rs)
for a complete example of custom storage, tool registration and session replay.
If the host owns the entire loop, use `ModelClient` for a single provider
completion and dispatch any returned tools in the host.
