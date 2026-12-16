// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Shared SQLite scalar value decoding.

use blora_types::{BloraError, Result};
use chrono::{DateTime, Utc};

pub(crate) fn parse_time(value: &str) -> Result<DateTime<Utc>> {
    DateTime::parse_from_rfc3339(value)
        .map(|date_time| date_time.with_timezone(&Utc))
        .map_err(BloraError::storage)
}

#[cfg(test)]
mod tests {
    use super::parse_time;

    #[test]
    fn parses_rfc3339_offsets_as_utc() {
        let parsed = parse_time("2026-11-30T08:00:00+08:00").unwrap();
        assert_eq!(parsed.to_rfc3339(), "2026-11-30T00:00:00+00:00");
    }

    #[test]
    fn rejects_non_rfc3339_storage_values() {
        assert!(parse_time("2026-11-30 08:00:00").is_err());
    }
}
