// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Tool catalog queries that combine schema registration and mode policy.

use crate::{ToolSpec, catalog, mode_policy};
use blora_types::Mode;

pub(super) fn specs_for(mode: Mode) -> Vec<ToolSpec> {
    catalog::specs()
        .into_iter()
        .filter(|spec| offered_in(mode, spec.name))
        .collect()
}

pub(super) fn offered_in(mode: Mode, name: &str) -> bool {
    mode_policy::offered_in(mode, name)
}

pub(super) fn is_read_only(name: &str) -> bool {
    catalog::specs()
        .iter()
        .any(|spec| spec.name == name && spec.read_only)
}
