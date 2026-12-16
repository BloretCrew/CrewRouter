// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Session and run projections rebuilt from the canonical event log.

mod machine;
mod presentation;
mod projection;
mod replay;
mod tool_summary;

pub use machine::transition_run;
pub use presentation::{format_routing_switch, relative_zh};
pub use projection::apply_event;
pub use projection::{
    ApprovalView, ExternalSessionBinding, PendingInput, PlanStepView, RecapView, RunRecord,
    SessionProjection, SessionRecord, SubagentView, TaskView, TranscriptItem,
};
pub use replay::rebuild;
pub use tool_summary::summarize_tool_run;
