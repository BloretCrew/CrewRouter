use super::*;

impl Runtime {
    pub fn usage(&self, session_id: Option<&SessionId>) -> Result<blora_storage::UsageTotals> {
        self.store.usage_totals(session_id)
    }

    pub fn usage_activity(&self) -> Result<blora_storage::UsageActivity> {
        self.store.usage_activity()
    }

    pub fn usage_activity_for_user(
        &self,
        user_id: Option<&str>,
        limit: usize,
    ) -> Result<blora_storage::UsageActivity> {
        self.store.usage_activity_for_user(user_id, limit)
    }
}
