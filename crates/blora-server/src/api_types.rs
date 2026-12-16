// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use serde::{Deserialize, Serialize};

#[derive(Serialize)]
pub(crate) struct RunAccepted {
    pub(crate) session_id: String,
    pub(crate) request_id: String,
    pub(crate) status: String,
    pub(crate) run_id: Option<String>,
}

#[derive(Deserialize)]
pub(crate) struct TaskQuery {
    pub(crate) session: Option<String>,
}
