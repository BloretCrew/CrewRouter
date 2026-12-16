// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Safety gates and state restoration for interrupted daemon runs.

use super::{SessionSnapshot, event_display_line};
use crate::daemon_client::{DaemonClient, DaemonClientError, DaemonEvent, EventStreamMessage};
use crossterm::event::KeyCode;
use ratatui::text::Line;
use std::sync::mpsc::{self, Receiver};

pub(super) struct EventFeed {
    pub(super) cursor: Option<(String, u64, std::time::Instant)>,
    pub(super) stream: Option<(String, Receiver<EventStreamMessage>)>,
    pub(super) lines: Vec<Line<'static>>,
}

pub(super) struct FeedUpdate {
    pub(super) redraw: bool,
    pub(super) message: Option<String>,
}

impl EventFeed {
    pub(super) fn apply_update(update: FeedUpdate, message: &mut String, redraw: &mut bool) {
        if let Some(next_message) = update.message {
            *redraw |= update.redraw || *message != next_message;
            *message = next_message;
        } else {
            *redraw |= update.redraw;
        }
    }

    pub(super) fn review_history_action(
        &mut self,
        client: &DaemonClient,
        session_id: &str,
        recovery: &mut RecoveryState,
    ) -> String {
        if self.cursor.is_none() {
            return "session history cursor 尚未初始化，请重新附着。".to_owned();
        }
        let restart = recovery.is_required() && !recovery.history_reviewed();
        let result = self.review_history(client, session_id, recovery, restart);
        history_review_notice(result, recovery.is_required())
    }

    pub(super) fn history_load_failed(&self, recovery: &mut RecoveryState) {
        if recovery.is_required() {
            recovery.reset_review();
        }
    }

    pub(super) fn clear_stream(&mut self) {
        self.cursor = None;
        self.stream = None;
    }

    pub(super) fn subscribe(&mut self, client: &DaemonClient, session_id: String, cursor: u64) {
        self.cursor = Some((session_id.clone(), cursor, std::time::Instant::now()));
        self.stream = Some((
            session_id.clone(),
            client.subscribe_events(session_id, cursor),
        ));
    }

    pub(super) fn load_history(
        &mut self,
        client: &DaemonClient,
        session_id: &str,
        restart: bool,
    ) -> Result<HistoryUpdate, DaemonClientError> {
        let Some((cursor_session, cursor, _)) = &mut self.cursor else {
            return Ok(HistoryUpdate {
                loaded: 0,
                gap: false,
                complete: false,
            });
        };
        if cursor_session != session_id {
            return Ok(HistoryUpdate {
                loaded: 0,
                gap: false,
                complete: false,
            });
        }
        if restart {
            *cursor = 0;
            self.lines.clear();
        }
        let mut update = HistoryUpdate {
            loaded: 0,
            gap: false,
            complete: false,
        };
        loop {
            let page = client.event_page(session_id, *cursor, 200)?;
            let (loaded, gap) = append_history_page(cursor, &page.events, &mut self.lines);
            update.loaded += loaded;
            update.gap |= gap;
            if !page.has_more || page.next_after == page.after {
                update.complete = true;
                break;
            }
        }
        Ok(update)
    }

    pub(super) fn finish_history_review(
        &mut self,
        client: &DaemonClient,
        session_id: &str,
        recovery: &mut RecoveryState,
        update: &HistoryUpdate,
    ) -> Option<u64> {
        if !update.complete {
            if recovery.is_required() {
                recovery.reset_review();
            }
            return None;
        }
        let history_cursor = self.cursor.as_ref()?.1;
        self.subscribe(client, session_id.to_owned(), history_cursor);
        if recovery.is_required() {
            recovery.mark_history_review(update.complete, update.gap);
        }
        Some(history_cursor)
    }

    pub(super) fn review_history(
        &mut self,
        client: &DaemonClient,
        session_id: &str,
        recovery: &mut RecoveryState,
        restart: bool,
    ) -> HistoryReviewResult {
        let update = match self.load_history(client, session_id, restart) {
            Ok(update) => update,
            Err(error) => {
                self.history_load_failed(recovery);
                return HistoryReviewResult::Failed(error);
            }
        };
        let Some(cursor) = self.finish_history_review(client, session_id, recovery, &update) else {
            return HistoryReviewResult::Incomplete;
        };
        HistoryReviewResult::Complete { update, cursor }
    }

    pub(super) fn sync(&mut self, client: &DaemonClient, message: &str) -> FeedUpdate {
        let Some((session_id, cursor, _)) = &mut self.cursor else {
            return FeedUpdate {
                redraw: false,
                message: None,
            };
        };
        if self
            .stream
            .as_ref()
            .is_none_or(|(stream_session, _)| stream_session != session_id)
        {
            self.stream = Some((
                session_id.clone(),
                client.subscribe_events(session_id.clone(), *cursor),
            ));
        }
        let mut update = FeedUpdate {
            redraw: false,
            message: None,
        };
        let mut needs_replay = false;
        if let Some((_, receiver)) = &self.stream {
            loop {
                match receiver.try_recv() {
                    Ok(EventStreamMessage::Event(item)) => {
                        let kind = item["type"].as_str().unwrap_or("event");
                        if kind == "resync_required" {
                            needs_replay = true;
                            break;
                        }
                        if matches!(kind, "heartbeat" | "snapshot") {
                            continue;
                        }
                        let sequence = item["sequence"].as_u64().unwrap_or(0);
                        if sequence > cursor.saturating_add(1) {
                            needs_replay = true;
                            break;
                        }
                        if sequence > *cursor {
                            update.redraw = true;
                            *cursor = sequence;
                            self.lines
                                .push(Line::raw(event_display_line(sequence, &item)));
                            update.message =
                                Some(format!("daemon 新事件：{kind}，cursor={sequence}"));
                        }
                    }
                    Ok(EventStreamMessage::Disconnected(error)) => {
                        update.redraw = true;
                        update.message = Some(format!("SSE 断开，正在按 cursor 重连：{error}"));
                        self.stream = None;
                        break;
                    }
                    Err(mpsc::TryRecvError::Empty) => break,
                    Err(mpsc::TryRecvError::Disconnected) => {
                        self.stream = None;
                        break;
                    }
                }
            }
        }
        if needs_replay || self.stream.is_none() {
            self.stream = None;
            let mut replayed = 0usize;
            let mut replay_error = None;
            'replay: loop {
                match client.event_page(session_id, *cursor, 200) {
                    Ok(page) => {
                        match replay_contiguous_page(cursor, &page.events, &mut self.lines) {
                            Ok(count) => replayed += count,
                            Err((count, sequence)) => {
                                replayed += count;
                                replay_error =
                                    Some(format!("历史序号不连续：{cursor} → {sequence}"));
                                break 'replay;
                            }
                        }
                        if page.next_after != *cursor || (page.has_more && page.events.is_empty()) {
                            replay_error = Some("历史分页游标不一致".to_owned());
                            break;
                        }
                        if !page.has_more {
                            break;
                        }
                    }
                    Err(error) => {
                        replay_error = Some(error.to_string());
                        break;
                    }
                }
            }
            if let Some(error) = replay_error {
                let notice = format!("历史事件同步失败：{error}");
                update.redraw |= replayed > 0 || message != notice;
                update.message = Some(notice);
            } else {
                if replayed > 0 {
                    update.redraw = true;
                    update.message = Some(format!(
                        "已从 canonical history 补放 {replayed} 项，cursor={}",
                        *cursor
                    ));
                }
                self.stream = Some((
                    session_id.clone(),
                    client.subscribe_events(session_id.clone(), *cursor),
                ));
            }
        }
        update
    }
}

pub(super) struct HistoryUpdate {
    pub(super) loaded: usize,
    pub(super) gap: bool,
    pub(super) complete: bool,
}

pub(super) enum HistoryReviewResult {
    Complete { update: HistoryUpdate, cursor: u64 },
    Incomplete,
    Failed(DaemonClientError),
}

pub(super) fn history_review_notice(
    result: HistoryReviewResult,
    recovery_required: bool,
) -> String {
    match result {
        HistoryReviewResult::Failed(DaemonClientError::Http { status: 409, .. }) => {
            "daemon 报告状态冲突，请刷新会话。".to_owned()
        }
        HistoryReviewResult::Failed(error) => format!("读取事件失败：{error}"),
        HistoryReviewResult::Incomplete => checklist_history_incomplete_notice().to_owned(),
        HistoryReviewResult::Complete { update, cursor } => format!(
            "已从 canonical history 补入 {} 项事件，cursor={}{}{}；SSE 已续接。",
            update.loaded,
            cursor,
            if update.gap {
                "；检测到序号缺口"
            } else {
                ""
            },
            if recovery_required && update.gap {
                "；历史不完整，不能确认恢复"
            } else {
                ""
            }
        ),
    }
}

#[derive(Default)]
pub(super) struct RecoveryState {
    pub(super) required: bool,
    pub(super) confirmed: bool,
    pub(super) history_reviewed: bool,
    pub(super) checklist_pending: bool,
    pub(super) interrupted_request_id: Option<String>,
    pub(super) confirmed_replacement_id: Option<String>,
    pub(super) pending_replacement_id: Option<String>,
}

pub(super) enum AcknowledgeResult {
    Confirmed,
    IncompleteReceipt,
    Failed(String),
    MissingRequestId,
}

pub(super) enum ChecklistStart {
    Started,
    ReviewRequired,
    MissingRequestId,
}

pub(super) enum ChecklistKeyAction {
    Confirm,
    Cancel,
    Explain,
}

pub(super) fn checklist_key_action(key: KeyCode) -> ChecklistKeyAction {
    match key {
        KeyCode::Char('y') => ChecklistKeyAction::Confirm,
        KeyCode::Char('n') | KeyCode::Esc => ChecklistKeyAction::Cancel,
        _ => ChecklistKeyAction::Explain,
    }
}

pub(super) fn checklist_start_notice(start: ChecklistStart) -> &'static str {
    match start {
        ChecklistStart::ReviewRequired => {
            "请先按 h 补放并检查 canonical history；若发现序号缺口，将保持禁止恢复。"
        }
        ChecklistStart::MissingRequestId => "缺少 interrupted request ID，无法记录恢复确认。",
        ChecklistStart::Started => {
            "请确认已逐项检查：1 canonical history；2 recorded tool evidence（仅事件，不代表副作用）；3 workspace changes；4 affected external systems。按 y 将这些项目作为你的声明写入审计事件，按 n/Esc 取消；这不证明副作用安全。"
        }
    }
}

pub(super) fn checklist_ack_notice(result: &AcknowledgeResult) -> String {
    match result {
        AcknowledgeResult::Confirmed => "已记录你声明检查过的 history/tools/workspace/external systems。该记录不证明副作用安全；下一次 run 使用新 request ID。".to_owned(),
        AcknowledgeResult::IncompleteReceipt => "daemon 未返回完整核对回执；仍禁止提交新 run。".to_owned(),
        AcknowledgeResult::Failed(error) => {
            format!("恢复核对清单未持久化，仍禁止提交新 run：{error}")
        }
        AcknowledgeResult::MissingRequestId => {
            "缺少 interrupted request ID，无法记录恢复确认。".to_owned()
        }
    }
}

pub(super) fn checklist_history_incomplete_notice() -> &'static str {
    "history 分页未能完整前进，不能确认恢复核对清单。"
}

fn complete_acknowledgement_receipt(response: &serde_json::Value) -> bool {
    response["acknowledged"] == true
        && response["side_effects_verified"] == false
        && response["history_reviewed"] == true
        && response["tool_evidence_reviewed"] == true
        && response["workspace_reviewed"] == true
        && response["external_systems_reviewed"] == true
}

impl RecoveryState {
    pub(super) fn begin_checklist_notice(&mut self) -> String {
        checklist_start_notice(self.begin_checklist()).to_owned()
    }

    pub(super) fn handle_checklist_key(
        &mut self,
        key: KeyCode,
        client: &DaemonClient,
        lease: Option<(&str, &str)>,
    ) -> String {
        match checklist_key_action(key) {
            ChecklistKeyAction::Confirm => {
                let Some((session_id, client_id)) = lease else {
                    self.cancel_confirmation_without_lease();
                    return "session lease 已失效，未写入恢复核对清单。".to_owned();
                };
                checklist_ack_notice(&self.acknowledge(client, session_id, client_id))
            }
            ChecklistKeyAction::Cancel => {
                self.cancel_recovery_confirmation();
                "已取消恢复核对确认；不会提交 replacement run。".to_owned()
            }
            ChecklistKeyAction::Explain => "按 y 确认四类已检查项，或按 n/Esc 取消。".to_owned(),
        }
    }

    pub(super) fn begin_checklist(&mut self) -> ChecklistStart {
        if !self.can_acknowledge_review() {
            return ChecklistStart::ReviewRequired;
        }
        if self.interrupted_request_id.is_none() {
            return ChecklistStart::MissingRequestId;
        }
        self.checklist_pending = true;
        ChecklistStart::Started
    }

    pub(super) fn is_required(&self) -> bool {
        self.required
    }

    pub(super) fn checklist_is_pending(&self) -> bool {
        self.checklist_pending
    }

    pub(super) fn history_reviewed(&self) -> bool {
        self.history_reviewed
    }

    pub(super) fn acknowledge(
        &mut self,
        client: &DaemonClient,
        session_id: &str,
        client_id: &str,
    ) -> AcknowledgeResult {
        self.checklist_pending = false;
        let Some(interrupted_request_id) = self.interrupted_request_id.clone() else {
            return AcknowledgeResult::MissingRequestId;
        };
        let replacement_request_id = self.replacement_request_id().to_owned();
        match client.acknowledge_interrupted_run(
            session_id,
            &interrupted_request_id,
            client_id,
            &replacement_request_id,
            true,
            true,
            true,
            true,
        ) {
            Ok(response) if complete_acknowledgement_receipt(&response) => {
                self.confirm_recovery(replacement_request_id);
                AcknowledgeResult::Confirmed
            }
            Ok(_) => AcknowledgeResult::IncompleteReceipt,
            Err(error) => AcknowledgeResult::Failed(error.to_string()),
        }
    }

    pub(super) fn restore_interrupted(
        &mut self,
        request_id: &str,
        replacement_request_id: Option<&str>,
    ) {
        restore_interrupted_request(
            request_id,
            replacement_request_id,
            &mut self.required,
            &mut self.confirmed,
            &mut self.interrupted_request_id,
            &mut self.confirmed_replacement_id,
            &mut self.history_reviewed,
        );
    }

    pub(super) fn restore_snapshot(&mut self, snapshot: &SessionSnapshot) {
        restore_snapshot_recovery_state(
            snapshot,
            &mut self.required,
            &mut self.confirmed,
            &mut self.interrupted_request_id,
            &mut self.confirmed_replacement_id,
            &mut self.history_reviewed,
        );
    }

    pub(super) fn can_submit_run(&self) -> bool {
        can_submit_run(self.required, self.confirmed)
    }

    pub(super) fn request_id_for_submission(&self) -> String {
        self.confirmed_replacement_id
            .clone()
            .unwrap_or_else(|| blora_types::SessionId::generate().to_string())
    }

    pub(super) fn submission_succeeded(&mut self) {
        if self.confirmed {
            self.clear_after_submission();
        }
    }

    pub(super) fn can_acknowledge_review(&self) -> bool {
        can_acknowledge_recovery_review(self.required, self.history_reviewed, self.confirmed)
    }

    pub(super) fn replacement_request_id(&mut self) -> &str {
        recovery_replacement_request_id(&mut self.pending_replacement_id)
    }

    pub(super) fn confirm_recovery(&mut self, replacement_request_id: String) {
        self.confirmed = true;
        self.confirmed_replacement_id = Some(replacement_request_id);
        self.pending_replacement_id = None;
    }

    pub(super) fn cancel_recovery_confirmation(&mut self) {
        self.checklist_pending = false;
        self.pending_replacement_id = None;
    }

    pub(super) fn cancel_confirmation_without_lease(&mut self) {
        self.cancel_recovery_confirmation();
    }

    pub(super) fn clear_for_session_switch(&mut self) {
        self.required = false;
        self.confirmed = false;
        self.interrupted_request_id = None;
        self.confirmed_replacement_id = None;
        self.pending_replacement_id = None;
    }

    pub(super) fn clear_after_submission(&mut self) {
        self.required = false;
        self.confirmed = false;
        self.interrupted_request_id = None;
        self.confirmed_replacement_id = None;
        self.pending_replacement_id = None;
    }

    pub(super) fn reset_review(&mut self) {
        self.history_reviewed = false;
    }

    pub(super) fn mark_history_review(&mut self, complete: bool, gap: bool) {
        self.history_reviewed = recovery_history_is_reviewable(complete, gap);
    }
}

pub(super) fn restore_interrupted_request(
    request_id: &str,
    replacement_request_id: Option<&str>,
    recovery_required: &mut bool,
    recovery_confirmed: &mut bool,
    interrupted_request_id: &mut Option<String>,
    confirmed_replacement_id: &mut Option<String>,
    recovery_history_reviewed: &mut bool,
) {
    *recovery_required = true;
    *interrupted_request_id = Some(request_id.to_owned());
    *confirmed_replacement_id = replacement_request_id.map(str::to_owned);
    *recovery_confirmed = confirmed_replacement_id.is_some();
    *recovery_history_reviewed = *recovery_confirmed;
}

pub(super) fn can_submit_run(recovery_required: bool, recovery_confirmed: bool) -> bool {
    !recovery_required || recovery_confirmed
}

pub(super) fn recovery_replacement_request_id(pending: &mut Option<String>) -> &str {
    pending.get_or_insert_with(|| blora_types::SessionId::generate().to_string())
}

pub(super) fn recovery_history_is_reviewable(complete: bool, gap: bool) -> bool {
    complete && !gap
}

pub(super) fn append_history_page(
    cursor: &mut u64,
    events: &[DaemonEvent],
    lines: &mut Vec<Line<'static>>,
) -> (usize, bool) {
    let gap = events
        .first()
        .is_some_and(|event| event.sequence != cursor.saturating_add(1));
    let mut loaded = 0;
    for event in events {
        if event.sequence <= *cursor {
            continue;
        }
        *cursor = event.sequence;
        loaded += 1;
        lines.push(Line::raw(super::event_display_line(
            event.sequence,
            &serde_json::json!({"type":event.event_type,"payload":event.payload}),
        )));
    }
    (loaded, gap)
}

pub(super) fn replay_contiguous_page(
    cursor: &mut u64,
    events: &[DaemonEvent],
    lines: &mut Vec<Line<'static>>,
) -> std::result::Result<usize, (usize, u64)> {
    let mut replayed = 0;
    for event in events {
        if cursor.checked_add(1) != Some(event.sequence) {
            return Err((replayed, event.sequence));
        }
        *cursor = event.sequence;
        replayed += 1;
        lines.push(Line::raw(super::event_display_line(
            event.sequence,
            &serde_json::json!({"type":event.event_type,"payload":event.payload}),
        )));
    }
    Ok(replayed)
}

pub(super) fn can_acknowledge_recovery_review(
    recovery_required: bool,
    history_reviewed: bool,
    recovery_confirmed: bool,
) -> bool {
    recovery_required && history_reviewed && !recovery_confirmed
}

pub(super) fn restore_snapshot_recovery_state(
    snapshot: &SessionSnapshot,
    recovery_required: &mut bool,
    recovery_confirmed: &mut bool,
    interrupted_request_id: &mut Option<String>,
    confirmed_replacement_id: &mut Option<String>,
    recovery_history_reviewed: &mut bool,
) {
    if snapshot.run_status.as_deref() == Some("interrupted")
        && let Some(request_id) = snapshot.interrupted_request_id.as_deref()
    {
        restore_interrupted_request(
            request_id,
            snapshot.recovery_replacement_request_id.as_deref(),
            recovery_required,
            recovery_confirmed,
            interrupted_request_id,
            confirmed_replacement_id,
            recovery_history_reviewed,
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn feed_update_commits_notice_and_redraw_together() {
        let mut message = "old".to_owned();
        let mut redraw = false;
        EventFeed::apply_update(
            FeedUpdate {
                redraw: false,
                message: Some("new".to_owned()),
            },
            &mut message,
            &mut redraw,
        );
        assert_eq!(message, "new");
        assert!(redraw);

        redraw = false;
        EventFeed::apply_update(
            FeedUpdate {
                redraw: true,
                message: None,
            },
            &mut message,
            &mut redraw,
        );
        assert_eq!(message, "new");
        assert!(redraw);
    }

    #[test]
    fn history_review_notice_preserves_conflict_gap_and_success_messages() {
        assert_eq!(
            history_review_notice(
                HistoryReviewResult::Failed(DaemonClientError::Http {
                    status: 409,
                    message: "conflict".to_owned(),
                }),
                false,
            ),
            "daemon 报告状态冲突，请刷新会话。"
        );
        assert_eq!(
            history_review_notice(HistoryReviewResult::Incomplete, true),
            checklist_history_incomplete_notice()
        );
        let notice = history_review_notice(
            HistoryReviewResult::Complete {
                update: HistoryUpdate {
                    loaded: 3,
                    gap: true,
                    complete: true,
                },
                cursor: 8,
            },
            true,
        );
        assert!(notice.contains("补入 3 项事件，cursor=8"));
        assert!(notice.contains("检测到序号缺口"));
        assert!(notice.contains("不能确认恢复"));
    }

    #[test]
    fn history_load_failure_invalidates_recovery_review_only_when_required() {
        let mut recovery = RecoveryState::default();
        recovery.history_reviewed = true;
        EventFeed {
            cursor: None,
            stream: None,
            lines: Vec::new(),
        }
        .history_load_failed(&mut recovery);
        assert!(recovery.history_reviewed);

        recovery.required = true;
        EventFeed {
            cursor: None,
            stream: None,
            lines: Vec::new(),
        }
        .history_load_failed(&mut recovery);
        assert!(!recovery.history_reviewed);
    }

    #[test]
    fn checklist_keys_preserve_explicit_confirmation_gate() {
        assert!(matches!(
            checklist_key_action(KeyCode::Char('y')),
            ChecklistKeyAction::Confirm
        ));
        assert!(matches!(
            checklist_key_action(KeyCode::Char('n')),
            ChecklistKeyAction::Cancel
        ));
        assert!(matches!(
            checklist_key_action(KeyCode::Esc),
            ChecklistKeyAction::Cancel
        ));
        assert!(matches!(
            checklist_key_action(KeyCode::Enter),
            ChecklistKeyAction::Explain
        ));
    }

    #[test]
    fn checklist_notice_mapping_preserves_safety_and_failure_feedback() {
        assert!(
            checklist_start_notice(ChecklistStart::ReviewRequired).contains("canonical history")
        );
        assert!(
            checklist_start_notice(ChecklistStart::MissingRequestId)
                .contains("interrupted request ID")
        );
        assert!(checklist_start_notice(ChecklistStart::Started).contains("这不证明副作用安全"));
        assert!(checklist_ack_notice(&AcknowledgeResult::Confirmed).contains("不证明副作用安全"));
        assert!(
            checklist_ack_notice(&AcknowledgeResult::IncompleteReceipt)
                .contains("仍禁止提交新 run")
        );
        assert!(
            checklist_ack_notice(&AcknowledgeResult::Failed("offline".to_owned()))
                .contains("offline")
        );
        assert!(
            checklist_ack_notice(&AcknowledgeResult::MissingRequestId)
                .contains("interrupted request ID")
        );
        assert!(checklist_history_incomplete_notice().contains("不能确认恢复核对清单"));
    }

    fn snapshot(
        run_status: &str,
        interrupted: Option<&str>,
        replacement: Option<&str>,
    ) -> SessionSnapshot {
        serde_json::from_value(serde_json::json!({
            "id":"ses_test",
            "title":"test",
            "workspace_path":"/workspace",
            "mode":"code",
            "status":"active",
            "last_sequence":0,
            "run_status":run_status,
            "interrupted_request_id":interrupted,
            "recovery_replacement_request_id":replacement
        }))
        .unwrap()
    }

    #[test]
    fn recovery_state_restores_confirmation_only_with_replacement_id() {
        let mut confirmed = RecoveryState::default();
        confirmed.restore_snapshot(&snapshot(
            "interrupted",
            Some("req_interrupted"),
            Some("req_replacement"),
        ));
        assert!(confirmed.required);
        assert!(confirmed.confirmed);
        assert!(confirmed.history_reviewed);
        assert_eq!(
            confirmed.interrupted_request_id.as_deref(),
            Some("req_interrupted")
        );
        assert_eq!(
            confirmed.confirmed_replacement_id.as_deref(),
            Some("req_replacement")
        );
        assert!(confirmed.can_submit_run());

        let mut unconfirmed = RecoveryState::default();
        unconfirmed.restore_snapshot(&snapshot("interrupted", Some("req_unreviewed"), None));
        assert!(unconfirmed.required);
        assert!(!unconfirmed.confirmed);
        assert!(!unconfirmed.history_reviewed);
        assert!(!unconfirmed.can_submit_run());
    }

    #[test]
    fn recovery_state_requires_complete_gap_free_history_and_explicit_ack() {
        let mut state = RecoveryState::default();
        state.restore_interrupted("req_interrupted", None);
        assert!(!state.can_acknowledge_review());
        state.mark_history_review(true, true);
        assert!(!state.can_acknowledge_review());
        state.mark_history_review(true, false);
        assert!(state.can_acknowledge_review());
        let first = state.replacement_request_id().to_owned();
        assert_eq!(state.replacement_request_id(), first);
        state.confirm_recovery(first.clone());
        assert!(state.confirmed);
        assert!(!state.can_acknowledge_review());
        assert!(state.can_submit_run());
    }

    #[test]
    fn missing_lease_cancellation_clears_pending_replacement_without_confirming() {
        let mut state = RecoveryState::default();
        state.restore_interrupted("req_interrupted", None);
        state.mark_history_review(true, false);
        assert!(matches!(state.begin_checklist(), ChecklistStart::Started));
        let _ = state.replacement_request_id();
        state.cancel_confirmation_without_lease();
        assert!(!state.checklist_is_pending());
        assert!(state.pending_replacement_id.is_none());
        assert!(!state.confirmed);
        assert!(!state.can_submit_run());
    }

    #[test]
    fn session_switch_and_run_submission_clear_recovery_state() {
        let mut switched = RecoveryState::default();
        switched.restore_interrupted("req_old", Some("req_new"));
        switched.checklist_pending = true;
        switched.clear_for_session_switch();
        assert!(!switched.required);
        assert!(!switched.confirmed);
        assert!(switched.checklist_pending);
        assert_eq!(switched.interrupted_request_id, None);

        switched.restore_interrupted("req_next", Some("req_replacement"));
        switched.clear_after_submission();
        assert!(!switched.required);
        assert!(!switched.confirmed);
        assert_eq!(switched.interrupted_request_id, None);
    }

    #[test]
    fn submission_uses_confirmed_replacement_and_clears_only_after_success() {
        let mut recovery = RecoveryState::default();
        recovery.restore_interrupted("req_interrupted", None);
        recovery.mark_history_review(true, false);
        let replacement = recovery.replacement_request_id().to_owned();
        recovery.confirm_recovery(replacement.clone());

        assert_eq!(recovery.request_id_for_submission(), replacement);
        assert_eq!(recovery.request_id_for_submission(), replacement);
        recovery.submission_succeeded();
        assert!(!recovery.required);
        assert!(!recovery.confirmed);
        assert!(recovery.confirmed_replacement_id.is_none());

        let mut unconfirmed = RecoveryState::default();
        unconfirmed.restore_interrupted("req_interrupted", None);
        let request_id = unconfirmed.request_id_for_submission();
        assert_ne!(request_id, "req_interrupted");
        unconfirmed.submission_succeeded();
        assert!(unconfirmed.required);
        assert!(!unconfirmed.can_submit_run());
    }

    #[test]
    fn history_pages_skip_replayed_events_and_report_sequence_gaps() {
        let event = |sequence| DaemonEvent {
            sequence,
            event_type: "assistant.message.completed".to_owned(),
            payload: serde_json::json!({"text": format!("event {sequence}")}),
        };
        let mut cursor = 2;
        let mut lines = Vec::new();
        let (loaded, gap) = append_history_page(&mut cursor, &[event(2), event(3)], &mut lines);
        assert_eq!((loaded, gap, cursor), (1, true, 3));
        assert_eq!(lines.len(), 1);
        assert!(lines[0].to_string().contains("event 3"));

        let (loaded, gap) = append_history_page(&mut cursor, &[event(5)], &mut lines);
        assert_eq!((loaded, gap, cursor), (1, true, 5));
        assert!(lines[1].to_string().contains("event 5"));
    }

    #[test]
    fn contiguous_replay_stops_at_first_gap_without_advancing_past_it() {
        let event = |sequence| DaemonEvent {
            sequence,
            event_type: "assistant.message.completed".to_owned(),
            payload: serde_json::json!({"text": format!("event {sequence}")}),
        };
        let mut cursor = 4;
        let mut lines = Vec::new();
        assert_eq!(
            replay_contiguous_page(&mut cursor, &[event(5), event(6)], &mut lines),
            Ok(2)
        );
        assert_eq!(cursor, 6);
        assert_eq!(lines.len(), 2);

        assert_eq!(
            replay_contiguous_page(&mut cursor, &[event(7), event(9), event(10)], &mut lines),
            Err((1, 9))
        );
        assert_eq!(cursor, 7);
        assert_eq!(lines.len(), 3);
    }

    #[test]
    fn replacement_request_id_is_stable_until_cleared() {
        let mut pending = None;
        let first = recovery_replacement_request_id(&mut pending).to_owned();
        assert_eq!(recovery_replacement_request_id(&mut pending), first);
        pending = None;
        assert_ne!(recovery_replacement_request_id(&mut pending), first);
    }

    #[test]
    fn run_submission_requires_confirmation_after_interruption() {
        assert!(can_submit_run(false, false));
        assert!(!can_submit_run(true, false));
        assert!(can_submit_run(true, true));
    }

    #[test]
    fn history_must_be_complete_and_gap_free_before_review() {
        assert!(recovery_history_is_reviewable(true, false));
        assert!(!recovery_history_is_reviewable(true, true));
        assert!(!recovery_history_is_reviewable(false, false));
    }

    #[test]
    fn review_ack_requires_required_review_and_no_prior_ack() {
        assert!(!can_acknowledge_recovery_review(true, false, false));
        assert!(can_acknowledge_recovery_review(true, true, false));
        assert!(!can_acknowledge_recovery_review(true, true, true));
    }

    #[test]
    fn checklist_can_begin_only_after_review_and_with_interrupted_request() {
        let mut state = RecoveryState::default();
        state.required = true;
        assert!(matches!(
            state.begin_checklist(),
            ChecklistStart::ReviewRequired
        ));
        assert!(!state.checklist_is_pending());

        state.history_reviewed = true;
        assert!(matches!(
            state.begin_checklist(),
            ChecklistStart::MissingRequestId
        ));
        assert!(!state.checklist_is_pending());

        state.interrupted_request_id = Some("req_interrupted".to_owned());
        assert!(matches!(state.begin_checklist(), ChecklistStart::Started));
        assert!(state.checklist_is_pending());
    }

    #[test]
    fn recovery_ack_requires_complete_receipt_and_never_claims_side_effect_safety() {
        let complete = serde_json::json!({
            "acknowledged": true,
            "side_effects_verified": false,
            "history_reviewed": true,
            "tool_evidence_reviewed": true,
            "workspace_reviewed": true,
            "external_systems_reviewed": true
        });
        assert!(complete_acknowledgement_receipt(&complete));

        for incomplete in [
            serde_json::json!({}),
            serde_json::json!({"acknowledged": true}),
            serde_json::json!({
                "acknowledged": true,
                "side_effects_verified": true,
                "history_reviewed": true,
                "tool_evidence_reviewed": true,
                "workspace_reviewed": true,
                "external_systems_reviewed": true
            }),
            serde_json::json!({
                "acknowledged": true,
                "side_effects_verified": false,
                "history_reviewed": true,
                "tool_evidence_reviewed": true,
                "workspace_reviewed": true,
                "external_systems_reviewed": false
            }),
        ] {
            assert!(!complete_acknowledgement_receipt(&incomplete));
        }
    }
}
