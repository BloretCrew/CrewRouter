// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

pub(super) struct ContextBudget {
    compact_at: u64,
}

impl ContextBudget {
    pub(super) fn new(window: u64, compact_percent: u64) -> Self {
        Self {
            compact_at: window * compact_percent / 100,
        }
    }

    pub(super) fn should_compact(&self, estimated_tokens: u64) -> bool {
        estimated_tokens >= self.compact_at
    }
}

#[cfg(test)]
mod tests {
    use super::ContextBudget;

    #[test]
    fn compaction_threshold_preserves_percent_truncation_and_inclusive_boundary() {
        let budget = ContextBudget::new(1001, 75);
        assert!(!budget.should_compact(749));
        assert!(budget.should_compact(750));

        let zero_percent = ContextBudget::new(1000, 0);
        assert!(zero_percent.should_compact(0));
        let full_percent = ContextBudget::new(1000, 100);
        assert!(!full_percent.should_compact(999));
        assert!(full_percent.should_compact(1000));
    }
}
