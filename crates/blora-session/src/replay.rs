// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Rebuild session projections in canonical event order.

use blora_events::EventEnvelope;
use blora_types::Result;

use crate::{SessionProjection, apply_event};

pub fn rebuild(events: &[EventEnvelope]) -> Result<SessionProjection> {
    let mut projection = SessionProjection::new();
    for event in events {
        apply_event(&mut projection, event)?;
    }
    Ok(projection)
}
