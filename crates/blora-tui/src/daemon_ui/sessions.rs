use super::*;
use super::{
    composer::Composer, editor::Workspace, git::GitWorkspace, recovery::EventFeed, state::InputMode,
};
use crossterm::event::KeyCode;

pub(super) struct SessionList {
    rows: Vec<ViewerSessionRow>,
    selected: usize,
    search: SessionSearch,
}

impl SessionList {
    pub(super) fn load(client: &DaemonClient) -> Result<Self, String> {
        Ok(Self::new(list_sessions_with_previews(client)?))
    }

    pub(super) fn new(rows: Vec<ViewerSessionRow>) -> Self {
        Self {
            rows,
            selected: 0,
            search: SessionSearch::default(),
        }
    }

    pub(super) fn clamp_selection(&mut self) {
        self.selected = clamp_selection(self.selected, self.rows.len());
    }

    pub(super) fn visible(&self) -> (&[ViewerSessionRow], usize) {
        (&self.rows, self.selected)
    }

    pub(super) fn search_active(&self) -> bool {
        self.search.active
    }

    pub(super) fn search_query(&self) -> &str {
        self.search.query()
    }

    pub(super) fn search_key(&mut self, client: &DaemonClient, key: KeyCode) -> Option<String> {
        self.search
            .handle_key(client, key, &mut self.rows, &mut self.selected)
    }

    pub(super) fn create_from_input(
        &mut self,
        client: &DaemonClient,
        mode: &mut InputMode,
        prompt: &mut String,
    ) -> String {
        let title = prompt.trim();
        let title = (!title.is_empty()).then(|| title.to_owned());
        create_session_from_input(
            client,
            title.as_deref(),
            &mut self.rows,
            &mut self.selected,
            &mut self.search,
            mode,
            prompt,
        )
    }

    pub(super) fn refresh(&mut self, client: &DaemonClient) -> String {
        refresh_session_list_action(client, &mut self.search, &mut self.rows, &mut self.selected)
    }

    pub(super) fn apply_monitor_transition(
        &mut self,
        update: super::run_monitor::MonitorUpdate,
        transcript: &mut Vec<ratatui::text::Line<'static>>,
        message: &mut String,
        redraw: &mut bool,
    ) {
        super::run_monitor::apply_monitor_transition(
            update,
            &mut self.rows,
            transcript,
            message,
            redraw,
        );
    }

    pub(super) fn handle_key(
        &mut self,
        client: &DaemonClient,
        key: KeyCode,
        has_lease: bool,
        recovery_required: bool,
        has_pending_approval: bool,
        run_pending: bool,
    ) -> ListKeyOutcome {
        let action = session_list_action_for(
            key,
            &SessionListContext {
                sessions: &self.rows,
                selected: self.selected,
                has_search_cursor: self.search.cursor().is_some(),
                has_lease,
                recovery_required,
                has_pending_approval,
                run_pending,
            },
        );
        self.apply_action(client, action)
    }

    fn apply_action(&mut self, client: &DaemonClient, action: SessionListAction) -> ListKeyOutcome {
        match action {
            SessionListAction::Select(next) => {
                self.selected = next;
                ListKeyOutcome::Handled(None)
            }
            SessionListAction::Search => {
                self.search.begin_new();
                ListKeyOutcome::Handled(None)
            }
            SessionListAction::Fork(id) => ListKeyOutcome::Handled(Some(fork_selected_session(
                client,
                &id,
                &mut self.rows,
                &mut self.selected,
                &mut self.search,
            ))),
            SessionListAction::Resume(row) => {
                ListKeyOutcome::Handled(Some(resume_and_select_session(
                    client,
                    &row,
                    &mut self.rows,
                    &mut self.selected,
                    &mut self.search,
                )))
            }
            SessionListAction::NextSearchPage => ListKeyOutcome::Handled(Some(
                self.search
                    .search_next_page_and_apply(client, &mut self.rows),
            )),
            SessionListAction::Consume | SessionListAction::Ignore => ListKeyOutcome::Handled(None),
            action => ListKeyOutcome::Dispatch(action),
        }
    }
}

pub(super) enum ListKeyOutcome {
    Handled(Option<String>),
    Dispatch(SessionListAction),
}

#[derive(Default)]
pub(super) struct SessionMode {
    current: Option<String>,
    picker: Option<usize>,
}

impl SessionMode {
    pub(super) fn current(&self) -> Option<&str> {
        self.current.as_deref()
    }

    pub(super) fn picker(&self) -> Option<usize> {
        self.picker
    }

    pub(super) fn open(&mut self, client: &DaemonClient, session_id: Option<&str>) -> String {
        use crate::session_actions::SessionModeBackend;
        let (selected, notice) =
            begin_mode_picker(session_id.and_then(|id| client.session_mode(id).ok()));
        self.picker = Some(selected);
        notice
    }

    pub(super) fn handle_key(
        &mut self,
        client: &DaemonClient,
        session_id: Option<&str>,
        key: KeyCode,
        width: impl FnOnce() -> usize,
        feed: &mut EventFeed,
    ) -> Option<String> {
        let selected = self.picker?;
        let options = crate::view::MODE_OPTIONS;
        let (transition, notice) = mode_picker_key_transition(
            selected,
            key,
            options.len(),
            session_id.is_some(),
            &mut self.picker,
        );
        if let ModePickerTransition::Submit(index) = transition {
            let result = change_session_mode(
                client,
                session_id?,
                options[index].mode,
                options[index].title,
                width(),
                &mut self.current,
                feed,
            );
            Some(apply_mode_picker_result(result, &mut self.picker))
        } else {
            notice
        }
    }
}

pub(super) enum ModeChangeResult {
    Updated(String),
    SnapshotFailed(String),
    Failed(String),
}

pub(super) struct ModeChangeProjection {
    pub(super) notice: String,
    pub(super) close_picker: bool,
}

pub(super) fn apply_mode_change_result(result: ModeChangeResult) -> ModeChangeProjection {
    match result {
        ModeChangeResult::Updated(notice) => ModeChangeProjection {
            notice,
            close_picker: true,
        },
        ModeChangeResult::SnapshotFailed(notice) | ModeChangeResult::Failed(notice) => {
            ModeChangeProjection {
                notice,
                close_picker: false,
            }
        }
    }
}

pub(super) enum ModePickerTransition {
    Continue,
    Submit(usize),
    LeaseExpired,
}

pub(super) fn mode_picker_key_transition(
    selected: usize,
    key: crossterm::event::KeyCode,
    count: usize,
    has_lease: bool,
    picker: &mut Option<usize>,
) -> (ModePickerTransition, Option<String>) {
    let (transition, notice) = mode_picker_transition(selected, key, count, picker);
    match transition {
        ModePickerTransition::Submit(_) if !has_lease => {
            *picker = None;
            (
                ModePickerTransition::LeaseExpired,
                Some("session lease 已失效；不能切换 mode。".to_owned()),
            )
        }
        other => (other, notice),
    }
}

pub(super) fn mode_picker_transition(
    selected: usize,
    key: crossterm::event::KeyCode,
    count: usize,
    picker: &mut Option<usize>,
) -> (ModePickerTransition, Option<String>) {
    match super::state::mode_picker_action(selected, key, count) {
        super::state::ModePickerAction::Cancel => {
            *picker = None;
            (
                ModePickerTransition::Continue,
                Some("已取消 session mode 切换。".to_owned()),
            )
        }
        super::state::ModePickerAction::Move(next) => {
            *picker = Some(next);
            (ModePickerTransition::Continue, None)
        }
        super::state::ModePickerAction::Submit(index) => {
            (ModePickerTransition::Submit(index), None)
        }
        super::state::ModePickerAction::Ignore => (ModePickerTransition::Continue, None),
    }
}

pub(super) fn apply_mode_picker_result(
    result: ModeChangeResult,
    picker: &mut Option<usize>,
) -> String {
    let projection = apply_mode_change_result(result);
    if projection.close_picker {
        *picker = None;
    }
    projection.notice
}

pub(super) fn begin_mode_picker(current_mode: Option<blora_types::Mode>) -> (usize, String) {
    let selected = current_mode
        .and_then(|mode| {
            crate::view::MODE_OPTIONS
                .iter()
                .position(|option| option.mode == mode)
        })
        .unwrap_or(0);
    (
        selected,
        "选择 session mode：↑/↓ 浏览，Enter 应用，Esc 取消。".to_owned(),
    )
}

pub(super) fn change_session_mode(
    client: &DaemonClient,
    session_id: &str,
    mode: blora_types::Mode,
    title: &str,
    width: usize,
    session_mode: &mut Option<String>,
    event_feed: &mut super::recovery::EventFeed,
) -> ModeChangeResult {
    if let Err(error) =
        crate::session_actions::SessionModeBackend::set_session_mode(client, session_id, mode)
    {
        return ModeChangeResult::Failed(format!("session mode 切换失败：{error}"));
    }
    match client.show_session(session_id) {
        Ok(snapshot) => {
            let sequence = snapshot.last_sequence;
            *session_mode = Some(snapshot.mode.clone());
            event_feed.lines = super::view::session_projection_lines(&snapshot, width);
            event_feed.subscribe(client, session_id.to_owned(), sequence);
            ModeChangeResult::Updated(format!("session mode 已切换为 {title}。"))
        }
        Err(error) => {
            ModeChangeResult::SnapshotFailed(format!("mode 已保存但快照刷新失败：{error}"))
        }
    }
}

pub(super) struct AttachmentState<'a> {
    pub(super) mode: &'a mut SessionMode,
    pub(super) workspace: &'a mut Workspace,
    pub(super) git: &'a mut GitWorkspace,
    pub(super) event_feed: &'a mut super::recovery::EventFeed,
    pub(super) composer: &'a mut Composer,
    pub(super) pending_approval: &'a mut Option<String>,
    pub(super) pending_request: &'a mut super::run_monitor::RunMonitor,
}

pub(super) fn reset_attachment(state: &mut AttachmentState<'_>) {
    *state.mode = SessionMode::default();
    state.workspace.reset_browser();
    *state.git = GitWorkspace::default();
    state.event_feed.clear_stream();
    state.event_feed.lines.clear();
    state.composer.clear_pending_answer();
    *state.pending_approval = None;
    state.pending_request.clear();
}

pub(super) fn apply_session_snapshot(
    client: &DaemonClient,
    session_id: &str,
    snapshot: &super::SessionSnapshot,
    width: usize,
    session_mode: &mut Option<String>,
    event_feed: &mut super::recovery::EventFeed,
    recovery: &mut super::recovery::RecoveryState,
) -> u64 {
    let cursor = snapshot.last_sequence;
    *session_mode = Some(snapshot.mode.clone());
    event_feed.lines = super::view::session_projection_lines(snapshot, width);
    event_feed.subscribe(client, session_id.to_owned(), cursor);
    recovery.restore_snapshot(snapshot);
    cursor
}

pub(super) enum RefreshCurrentResult {
    Refreshed {
        snapshot: SessionSnapshot,
        cursor: u64,
    },
    Failed(String),
}

pub(super) fn refresh_current_session(
    client: &DaemonClient,
    session_id: &str,
    width: usize,
    session_mode: &mut Option<String>,
    event_feed: &mut super::recovery::EventFeed,
) -> RefreshCurrentResult {
    match client.show_session(session_id) {
        Ok(snapshot) => {
            let cursor = snapshot.last_sequence;
            *session_mode = Some(snapshot.mode.clone());
            event_feed.lines = super::view::session_projection_lines(&snapshot, width);
            event_feed.subscribe(client, session_id.to_owned(), cursor);
            RefreshCurrentResult::Refreshed { snapshot, cursor }
        }
        Err(error) => RefreshCurrentResult::Failed(error.to_string()),
    }
}

pub(super) enum AttachSessionResult {
    Attached {
        lease: super::ClientLease,
        snapshot: SessionSnapshot,
        cursor: u64,
    },
    SnapshotFailed {
        lease: super::ClientLease,
        error: String,
    },
    AttachFailed(String),
}

pub(super) enum AttachSessionProjection {
    Attached {
        lease: super::ClientLease,
        notice: String,
    },
    SnapshotFailed {
        lease: super::ClientLease,
        notice: String,
    },
    Failed(String),
}

pub(super) fn project_attach_result(
    session_id: &str,
    result: AttachSessionResult,
) -> AttachSessionProjection {
    match result {
        AttachSessionResult::Attached {
            lease,
            snapshot,
            cursor,
        } => AttachSessionProjection::Attached {
            lease,
            notice: super::view::interrupted_run_notice(&snapshot)
                .map(str::to_owned)
                .unwrap_or_else(|| {
                    format!(
                        "已附着 {}；SSE cursor={}。r=run，a=审批，i=回答，s=steer，h=补历史，q=退出。",
                        session_id, cursor
                    )
                }),
        },
        AttachSessionResult::SnapshotFailed { lease, error } => {
            AttachSessionProjection::SnapshotFailed {
                lease,
                notice: format!("lease 已建立，但读取快照失败：{error}"),
            }
        }
        AttachSessionResult::AttachFailed(error) => {
            AttachSessionProjection::Failed(format!("附着失败：{error}"))
        }
    }
}

pub(super) fn attach_session(
    client: &DaemonClient,
    session_id: &str,
    width: usize,
    state: &mut AttachmentState<'_>,
    recovery: &mut super::recovery::RecoveryState,
) -> AttachSessionResult {
    reset_attachment(state);
    recovery.clear_for_session_switch();
    let lease = match client.connect_session(session_id) {
        Ok(lease) => lease,
        Err(error) => return AttachSessionResult::AttachFailed(error.to_string()),
    };
    let snapshot = match client.show_session(session_id) {
        Ok(snapshot) => snapshot,
        Err(error) => {
            return AttachSessionResult::SnapshotFailed {
                lease,
                error: error.to_string(),
            };
        }
    };
    let cursor = apply_session_snapshot(
        client,
        session_id,
        &snapshot,
        width,
        &mut state.mode.current,
        state.event_feed,
        recovery,
    );
    AttachSessionResult::Attached {
        lease,
        snapshot,
        cursor,
    }
}

pub(super) enum SessionSelectionOutcome {
    Refreshed(String),
    RefreshFailed(String),
    Attached(String),
    SwitchRejected(String),
}

pub(super) fn select_session(
    client: &DaemonClient,
    target_session_id: &str,
    current_lease: &mut Option<(String, ClientLease, std::time::Instant)>,
    width: usize,
    attachment: &mut AttachmentState<'_>,
    recovery: &mut super::recovery::RecoveryState,
) -> SessionSelectionOutcome {
    match attach_decision(
        current_lease
            .as_ref()
            .map(|(session_id, _, _)| session_id.as_str()),
        target_session_id,
    ) {
        AttachDecision::RefreshCurrent => {
            let result = refresh_current_session(
                client,
                target_session_id,
                width,
                &mut attachment.mode.current,
                attachment.event_feed,
            );
            return match result {
                RefreshCurrentResult::Refreshed { snapshot, cursor } => {
                    SessionSelectionOutcome::Refreshed(
                        super::view::interrupted_run_notice(&snapshot)
                            .map(str::to_owned)
                            .unwrap_or_else(|| format!("会话已刷新；SSE cursor={cursor}。")),
                    )
                }
                RefreshCurrentResult::Failed(error) => {
                    SessionSelectionOutcome::RefreshFailed(format!("刷新失败：{error}"))
                }
            };
        }
        AttachDecision::SwitchSession => {
            let Some((old_session_id, old_lease, _)) = current_lease.as_ref() else {
                return SessionSelectionOutcome::SwitchRejected(
                    "当前 session lease 已失效，无法切换。".to_owned(),
                );
            };
            if let Err(notice) = apply_session_switch_result(release_session_for_switch(
                client,
                old_session_id,
                old_lease,
            )) {
                return SessionSelectionOutcome::SwitchRejected(notice);
            }
        }
        AttachDecision::Attach => {}
    }
    *current_lease = None;
    let result = attach_session(client, target_session_id, width, attachment, recovery);
    match project_attach_result(target_session_id, result) {
        AttachSessionProjection::Attached { lease, notice }
        | AttachSessionProjection::SnapshotFailed { lease, notice } => {
            *current_lease = Some((
                target_session_id.to_owned(),
                lease,
                std::time::Instant::now(),
            ));
            SessionSelectionOutcome::Attached(notice)
        }
        AttachSessionProjection::Failed(notice) => SessionSelectionOutcome::Attached(notice),
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct ViewerSessionRow {
    pub(super) id: String,
    pub(super) title: Option<String>,
    pub(super) status: Option<String>,
    pub(super) run_status: Option<String>,
    pub(super) last_sequence: u64,
    pub(super) preview: Option<String>,
    pub(super) search_context: Option<String>,
}

#[derive(Default)]
pub(super) struct SessionSearch {
    pub(super) active: bool,
    query: String,
    cursor: Option<String>,
}

impl SessionSearch {
    fn edit_key(&mut self, key: crossterm::event::KeyCode) -> bool {
        use crossterm::event::KeyCode;
        match key {
            KeyCode::Backspace => {
                self.backspace();
                true
            }
            KeyCode::Char(character) => {
                self.append(character);
                true
            }
            _ => false,
        }
    }

    pub(super) fn handle_key(
        &mut self,
        client: &DaemonClient,
        key: crossterm::event::KeyCode,
        sessions: &mut Vec<ViewerSessionRow>,
        selected: &mut usize,
    ) -> Option<String> {
        use crossterm::event::KeyCode;
        match key {
            KeyCode::Esc => Some(self.stop_and_apply(client, sessions)),
            KeyCode::Enter => Some(self.search_first_page_and_apply(client, sessions, selected)),
            _ if self.edit_key(key) => None,
            _ => None,
        }
    }

    pub(super) fn stop_and_apply(
        &mut self,
        client: &DaemonClient,
        sessions: &mut Vec<ViewerSessionRow>,
    ) -> String {
        let rows = self.stop_and_refresh(client).ok();
        match rows {
            Some(rows) => {
                *sessions = rows;
                "已退出会话搜索。".to_owned()
            }
            None => "已退出会话搜索。".to_owned(),
        }
    }

    pub(super) fn search_first_page_and_apply(
        &mut self,
        client: &DaemonClient,
        sessions: &mut Vec<ViewerSessionRow>,
        selected: &mut usize,
    ) -> String {
        match self.query_first_page(client) {
            Ok(rows) => {
                let count = Self::apply_first_page(sessions, selected, rows);
                format!("搜索命中 {count} 项。")
            }
            Err(error) => format!("搜索失败：{error}"),
        }
    }

    pub(super) fn search_next_page_and_apply(
        &mut self,
        client: &DaemonClient,
        sessions: &mut Vec<ViewerSessionRow>,
    ) -> String {
        match self.query_next_page(client) {
            Ok(rows) => {
                let count = Self::apply_next_page(sessions, rows);
                format!("搜索结果累计 {count} 项。")
            }
            Err(error) => format!("读取下一搜索页失败：{error}"),
        }
    }

    pub(super) fn stop_and_refresh(
        &mut self,
        client: &DaemonClient,
    ) -> Result<Vec<ViewerSessionRow>, String> {
        self.stop();
        list_sessions(client)
    }

    pub(super) fn apply_first_page(
        sessions: &mut Vec<ViewerSessionRow>,
        selected: &mut usize,
        rows: Vec<ViewerSessionRow>,
    ) -> usize {
        let count = rows.len();
        *sessions = rows;
        *selected = 0;
        count
    }

    pub(super) fn apply_next_page(
        sessions: &mut Vec<ViewerSessionRow>,
        rows: Vec<ViewerSessionRow>,
    ) -> usize {
        sessions.extend(rows);
        sessions.len()
    }

    pub(super) fn query_first_page(
        &mut self,
        client: &DaemonClient,
    ) -> Result<Vec<ViewerSessionRow>, String> {
        let (hits, cursor) = crate::session_picker::SessionPickerBackend::session_search_page(
            client,
            self.query(),
            20,
            None,
        )?;
        let rows = search_rows(hits);
        self.complete_query(opaque_search_cursor(cursor));
        Ok(rows)
    }

    pub(super) fn query_next_page(
        &mut self,
        client: &DaemonClient,
    ) -> Result<Vec<ViewerSessionRow>, String> {
        let cursor = self
            .cursor()
            .map(|cursor| crate::session_picker::SearchCursor::Opaque(cursor.to_owned()));
        let (hits, next_cursor) = crate::session_picker::SessionPickerBackend::session_search_page(
            client,
            self.query(),
            20,
            cursor.as_ref(),
        )?;
        self.set_cursor(opaque_search_cursor(next_cursor));
        Ok(search_rows(hits))
    }

    pub(super) fn query(&self) -> &str {
        &self.query
    }

    pub(super) fn cursor(&self) -> Option<&str> {
        self.cursor.as_deref()
    }

    pub(super) fn set_cursor(&mut self, cursor: Option<String>) {
        self.cursor = cursor;
    }

    pub(super) fn begin_new(&mut self) {
        self.active = true;
        self.query.clear();
        self.cursor = None;
    }

    pub(super) fn complete_query(&mut self, cursor: Option<String>) {
        self.active = false;
        self.cursor = cursor;
    }

    pub(super) fn stop(&mut self) {
        self.active = false;
        self.clear();
    }

    pub(super) fn clear(&mut self) {
        self.query.clear();
        self.cursor = None;
    }

    pub(super) fn append(&mut self, character: char) {
        self.query.push(character);
    }

    pub(super) fn backspace(&mut self) {
        self.query.pop();
        self.cursor = None;
    }
}

#[cfg(test)]
pub(super) enum SessionSearchResult {
    Stopped {
        sessions: Option<Vec<ViewerSessionRow>>,
    },
    FirstPage {
        rows: Vec<ViewerSessionRow>,
    },
    Failed(String),
}

#[cfg(test)]
pub(super) fn apply_session_search_result(
    result: SessionSearchResult,
    sessions: &mut Vec<ViewerSessionRow>,
    selected: &mut usize,
) -> String {
    match result {
        SessionSearchResult::Stopped {
            sessions: Some(rows),
        } => {
            *sessions = rows;
            "已退出会话搜索。".to_owned()
        }
        SessionSearchResult::Stopped { sessions: None } => "已退出会话搜索。".to_owned(),
        SessionSearchResult::FirstPage { rows } => {
            let count = SessionSearch::apply_first_page(sessions, selected, rows);
            format!("搜索命中 {count} 项。")
        }
        SessionSearchResult::Failed(error) => format!("搜索失败：{error}"),
    }
}

#[cfg(test)]
pub(super) fn apply_session_search_page(
    result: Result<Vec<ViewerSessionRow>, String>,
    sessions: &mut Vec<ViewerSessionRow>,
) -> String {
    match result {
        Ok(rows) => {
            let count = SessionSearch::apply_next_page(sessions, rows);
            format!("搜索结果累计 {count} 项。")
        }
        Err(error) => format!("读取下一搜索页失败：{error}"),
    }
}

fn opaque_search_cursor(cursor: Option<crate::session_picker::SearchCursor>) -> Option<String> {
    match cursor {
        Some(crate::session_picker::SearchCursor::Opaque(cursor)) => Some(cursor),
        _ => None,
    }
}

impl ViewerSessionRow {
    fn from_search_hit(hit: blora_storage::SearchMatch) -> Self {
        Self {
            id: hit.session_id,
            title: hit.title,
            status: None,
            run_status: None,
            last_sequence: 0,
            preview: None,
            search_context: Some(format!("{}: {}", hit.kind, hit.snippet)),
        }
    }

    pub(super) fn displayed_status(&self) -> &str {
        if self.status.as_deref() == Some("archived") {
            "archived"
        } else if self.status.is_none() {
            "搜索命中"
        } else {
            self.run_status.as_deref().unwrap_or("idle")
        }
    }

    pub(super) fn displayed_preview(&self) -> &str {
        self.search_context
            .as_deref()
            .or(self.preview.as_deref())
            .unwrap_or("")
    }
}

pub(super) fn search_rows(hits: Vec<blora_storage::SearchMatch>) -> Vec<ViewerSessionRow> {
    hits.into_iter()
        .map(ViewerSessionRow::from_search_hit)
        .collect()
}

pub(super) fn hydrate_previews(client: &DaemonClient, sessions: &mut [ViewerSessionRow]) {
    let ids = sessions
        .iter()
        .filter_map(|session| blora_types::SessionId::parse(&session.id).ok())
        .take(50)
        .collect::<Vec<_>>();
    if let Ok(previews) =
        crate::session_picker::SessionPickerBackend::session_message_previews(client, &ids)
    {
        for (id, sequence, preview) in previews {
            if let Some(session) = sessions
                .iter_mut()
                .find(|session| session.id == id.as_str())
            {
                session.preview = preview;
                session.last_sequence = sequence;
            }
        }
    }
}

pub(super) fn list_sessions(client: &DaemonClient) -> Result<Vec<ViewerSessionRow>, String> {
    crate::session_picker::SessionPickerBackend::session_summaries(client).map(|sessions| {
        sessions
            .into_iter()
            .map(|summary| ViewerSessionRow {
                id: summary.id.to_string(),
                title: summary.title,
                status: Some(summary.status.as_str().to_owned()),
                run_status: summary.latest_run_status,
                last_sequence: summary.last_sequence,
                preview: None,
                search_context: None,
            })
            .collect()
    })
}

pub(super) fn list_sessions_with_previews(
    client: &DaemonClient,
) -> Result<Vec<ViewerSessionRow>, String> {
    let mut sessions = list_sessions(client)?;
    hydrate_previews(client, &mut sessions);
    Ok(sessions)
}

pub(super) fn refresh_session_list(
    client: &DaemonClient,
    search: &mut SessionSearch,
) -> Result<Vec<ViewerSessionRow>, String> {
    let sessions = list_sessions_with_previews(client)?;
    search.clear();
    Ok(sessions)
}

pub(super) fn refresh_session_list_into(
    client: &DaemonClient,
    search: &mut SessionSearch,
    sessions: &mut Vec<ViewerSessionRow>,
    selected: &mut usize,
) -> Result<(), String> {
    let refreshed = refresh_session_list(client, search)?;
    apply_session_list(sessions, selected, refreshed);
    Ok(())
}

pub(super) fn refresh_session_list_action(
    client: &DaemonClient,
    search: &mut SessionSearch,
    sessions: &mut Vec<ViewerSessionRow>,
    selected: &mut usize,
) -> String {
    match refresh_session_list_into(client, search, sessions, selected) {
        Ok(()) => "会话列表已刷新。".to_owned(),
        Err(error) => format!("刷新失败：{error}"),
    }
}

fn apply_session_list(
    sessions: &mut Vec<ViewerSessionRow>,
    selected: &mut usize,
    refreshed: Vec<ViewerSessionRow>,
) {
    *selected = clamp_selection(*selected, refreshed.len());
    *sessions = refreshed;
}

pub(super) fn created_session_index(
    sessions: &[ViewerSessionRow],
    created_id: &str,
) -> Option<usize> {
    sessions.iter().position(|session| session.id == created_id)
}

pub(super) fn refreshed_target_sessions(
    sessions: Vec<ViewerSessionRow>,
    target_id: &str,
) -> Option<(Vec<ViewerSessionRow>, usize)> {
    let index = created_session_index(&sessions, target_id)?;
    Some((sessions, index))
}

pub(super) enum RefreshTargetResult {
    Visible {
        sessions: Vec<ViewerSessionRow>,
        index: usize,
    },
    NotVisible,
    Failed(String),
}

pub(super) fn refresh_target_session(
    client: &DaemonClient,
    target_id: &str,
) -> RefreshTargetResult {
    let sessions = match list_sessions_with_previews(client) {
        Ok(sessions) => sessions,
        Err(error) => return RefreshTargetResult::Failed(error),
    };
    match refreshed_target_sessions(sessions, target_id) {
        Some((sessions, index)) => RefreshTargetResult::Visible { sessions, index },
        None => RefreshTargetResult::NotVisible,
    }
}

pub(super) enum CreateSessionResult {
    Created {
        sessions: Vec<ViewerSessionRow>,
        index: usize,
        id: String,
    },
    MissingId,
    RefreshFailed(String),
    NotVisible(String),
    CreateFailed(String),
}

pub(super) struct SessionMutationProjection {
    pub(super) notice: String,
    pub(super) refresh_search: bool,
    pub(super) finish_input: bool,
}

pub(super) fn apply_create_session_result(
    result: CreateSessionResult,
    sessions: &mut Vec<ViewerSessionRow>,
    selected: &mut usize,
) -> SessionMutationProjection {
    let (notice, refresh_search, finish_input) = match result {
        CreateSessionResult::Created {
            sessions: next,
            index,
            id,
        } => {
            apply_session_mutation_selection(sessions, selected, next, index);
            (format!("已在 daemon 创建并选中新会话 {id}。"), true, true)
        }
        CreateSessionResult::MissingId => (
            "会话已创建，但 daemon 响应缺少有效 session ID；保留当前选择。".to_owned(),
            false,
            true,
        ),
        CreateSessionResult::RefreshFailed(error) => {
            (format!("会话已创建，但刷新列表失败：{error}"), false, true)
        }
        CreateSessionResult::NotVisible(id) => (
            format!("会话 {id} 已创建，但刷新列表中暂不可见；保留当前选择。"),
            false,
            true,
        ),
        CreateSessionResult::CreateFailed(error) => {
            (format!("创建会话失败：{error}"), false, false)
        }
    };
    SessionMutationProjection {
        notice,
        refresh_search,
        finish_input,
    }
}

pub(super) fn create_session_from_input(
    client: &DaemonClient,
    title: Option<&str>,
    sessions: &mut Vec<ViewerSessionRow>,
    selected: &mut usize,
    search: &mut SessionSearch,
    input_mode: &mut super::state::InputMode,
    prompt: &mut String,
) -> String {
    let projection = apply_create_session_result(create_session(client, title), sessions, selected);
    if projection.refresh_search {
        search.clear();
    }
    if projection.finish_input {
        super::state::complete_session_input(input_mode, prompt);
    }
    projection.notice
}

pub(super) fn apply_fork_session_result(
    result: ForkSessionResult,
    sessions: &mut Vec<ViewerSessionRow>,
    selected: &mut usize,
) -> SessionMutationProjection {
    let (notice, refresh_search) = match result {
        ForkSessionResult::Created {
            sessions: next,
            index,
            id,
        } => {
            apply_session_mutation_selection(sessions, selected, next, index);
            (format!("已 fork 并选中新会话 {id}。"), true)
        }
        ForkSessionResult::NotVisible(id) => (
            format!("已创建 fork {id}，但刷新列表暂不可见；保留当前列表。"),
            false,
        ),
        ForkSessionResult::RefreshFailed { id, error } => {
            (format!("fork {id} 已创建，但刷新列表失败：{error}"), false)
        }
        ForkSessionResult::MissingId => (
            "fork 已提交，但响应缺少有效 session ID；保留当前列表。".to_owned(),
            false,
        ),
        ForkSessionResult::ForkFailed(error) => (format!("fork 会话失败：{error}"), false),
    };
    SessionMutationProjection {
        notice,
        refresh_search,
        finish_input: false,
    }
}

pub(super) fn apply_resume_session_result(
    result: ResumeSessionResult,
    session_id: &str,
    sessions: &mut Vec<ViewerSessionRow>,
    selected: &mut usize,
) -> SessionMutationProjection {
    let (notice, refresh_search) = match result {
        ResumeSessionResult::NotArchived => ("当前 session 未归档，无需恢复。".to_owned(), false),
        ResumeSessionResult::Resumed {
            sessions: next,
            index,
        } => {
            apply_session_mutation_selection(sessions, selected, next, index);
            (format!("已恢复会话 {session_id}。"), true)
        }
        ResumeSessionResult::NotVisible => (
            format!("会话 {session_id} 已恢复，但刷新列表暂不可见；保留当前列表。"),
            false,
        ),
        ResumeSessionResult::RefreshFailed(error) => {
            (format!("会话已恢复，但刷新列表失败：{error}"), false)
        }
        ResumeSessionResult::ResumeFailed(error) => (format!("恢复会话失败：{error}"), false),
    };
    SessionMutationProjection {
        notice,
        refresh_search,
        finish_input: false,
    }
}

pub(super) fn create_session(client: &DaemonClient, title: Option<&str>) -> CreateSessionResult {
    let created = match client.create_session(title) {
        Ok(created) => created,
        Err(error) => return CreateSessionResult::CreateFailed(error.to_string()),
    };
    let Some(id) = created["id"].as_str().map(str::to_owned) else {
        return CreateSessionResult::MissingId;
    };
    match refresh_target_session(client, &id) {
        RefreshTargetResult::Visible { sessions, index } => CreateSessionResult::Created {
            sessions,
            index,
            id,
        },
        RefreshTargetResult::NotVisible => CreateSessionResult::NotVisible(id),
        RefreshTargetResult::Failed(error) => CreateSessionResult::RefreshFailed(error),
    }
}

pub(super) enum ForkSessionResult {
    Created {
        sessions: Vec<ViewerSessionRow>,
        index: usize,
        id: String,
    },
    NotVisible(String),
    RefreshFailed {
        id: String,
        error: String,
    },
    MissingId,
    ForkFailed(String),
}

fn mutation_session_id(response: &serde_json::Value) -> Option<String> {
    response
        .get("id")
        .and_then(serde_json::Value::as_str)
        .map(str::to_owned)
}

pub(super) fn fork_session(client: &DaemonClient, source_id: &str) -> ForkSessionResult {
    let forked = match client.fork_session(source_id) {
        Ok(forked) => forked,
        Err(error) => return ForkSessionResult::ForkFailed(error.to_string()),
    };
    let Some(id) = mutation_session_id(&forked) else {
        return ForkSessionResult::MissingId;
    };
    match refresh_target_session(client, &id) {
        RefreshTargetResult::Visible { sessions, index } => ForkSessionResult::Created {
            sessions,
            index,
            id,
        },
        RefreshTargetResult::NotVisible => ForkSessionResult::NotVisible(id),
        RefreshTargetResult::Failed(error) => ForkSessionResult::RefreshFailed { id, error },
    }
}

pub(super) fn fork_selected_session(
    client: &DaemonClient,
    source_id: &str,
    sessions: &mut Vec<ViewerSessionRow>,
    selected: &mut usize,
    search: &mut SessionSearch,
) -> String {
    let projection = apply_fork_session_result(fork_session(client, source_id), sessions, selected);
    if projection.refresh_search {
        search.clear();
    }
    projection.notice
}

pub(super) enum ResumeSessionResult {
    NotArchived,
    Resumed {
        sessions: Vec<ViewerSessionRow>,
        index: usize,
    },
    NotVisible,
    RefreshFailed(String),
    ResumeFailed(String),
}

pub(super) fn resume_selected_session(
    client: &DaemonClient,
    session: &ViewerSessionRow,
) -> ResumeSessionResult {
    if session.status.as_deref() != Some("archived") {
        return ResumeSessionResult::NotArchived;
    }
    resume_session(client, &session.id)
}

pub(super) fn resume_and_select_session(
    client: &DaemonClient,
    session: &ViewerSessionRow,
    sessions: &mut Vec<ViewerSessionRow>,
    selected: &mut usize,
    search: &mut SessionSearch,
) -> String {
    let projection = apply_resume_session_result(
        resume_selected_session(client, session),
        &session.id,
        sessions,
        selected,
    );
    if projection.refresh_search {
        search.clear();
    }
    projection.notice
}

pub(super) fn apply_session_mutation_selection(
    current_sessions: &mut Vec<ViewerSessionRow>,
    selected: &mut usize,
    next_sessions: Vec<ViewerSessionRow>,
    index: usize,
) {
    *current_sessions = next_sessions;
    *selected = clamp_selection(index, current_sessions.len());
}

pub(super) fn resume_session(client: &DaemonClient, session_id: &str) -> ResumeSessionResult {
    if let Err(error) = client.resume_session(session_id) {
        return ResumeSessionResult::ResumeFailed(error.to_string());
    }
    match refresh_target_session(client, session_id) {
        RefreshTargetResult::Visible { sessions, index } => {
            ResumeSessionResult::Resumed { sessions, index }
        }
        RefreshTargetResult::NotVisible => ResumeSessionResult::NotVisible,
        RefreshTargetResult::Failed(error) => ResumeSessionResult::RefreshFailed(error),
    }
}

pub(super) fn clamp_selection(selected: usize, session_count: usize) -> usize {
    selected.min(session_count.saturating_sub(1))
}

pub(super) fn move_selection(selected: usize, session_count: usize, forward: bool) -> usize {
    let selected = clamp_selection(selected, session_count);
    if forward {
        selected
            .saturating_add(1)
            .min(session_count.saturating_sub(1))
    } else {
        selected.saturating_sub(1)
    }
}

pub(super) fn move_selection_for_key(
    selected: usize,
    session_count: usize,
    key: crossterm::event::KeyCode,
) -> Option<usize> {
    let forward = match key {
        crossterm::event::KeyCode::Up if selected > 0 => false,
        crossterm::event::KeyCode::Down if selected.saturating_add(1) < session_count => true,
        _ => return None,
    };
    Some(move_selection(selected, session_count, forward))
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum SessionListAction {
    Exit(crossterm::event::KeyCode),
    Select(usize),
    Consume,
    Fork(String),
    Resume(ViewerSessionRow),
    Create,
    Search,
    NextSearchPage,
    Refresh,
    Attach(String),
    ModePicker,
    Usage,
    Git,
    Workspace,
    CheckRequest,
    RecoveryChecklist,
    ReviewHistory,
    QueryApproval,
    ResolveApproval(bool),
    AnswerQuestion,
    Steer,
    Run,
    Ignore,
}

pub(super) struct SessionListContext<'a> {
    pub(super) sessions: &'a [ViewerSessionRow],
    pub(super) selected: usize,
    pub(super) has_search_cursor: bool,
    pub(super) has_lease: bool,
    pub(super) recovery_required: bool,
    pub(super) has_pending_approval: bool,
    pub(super) run_pending: bool,
}

pub(super) fn session_list_action_for(
    key: crossterm::event::KeyCode,
    context: &SessionListContext<'_>,
) -> SessionListAction {
    use crossterm::event::KeyCode;
    let SessionListContext {
        sessions,
        selected,
        has_search_cursor,
        has_lease,
        recovery_required,
        has_pending_approval,
        run_pending,
    } = *context;
    let selected_session = sessions.get(selected);

    match key {
        KeyCode::Esc | KeyCode::Char('q') => SessionListAction::Exit(key),
        KeyCode::Up | KeyCode::Down => move_selection_for_key(selected, sessions.len(), key)
            .map(SessionListAction::Select)
            .unwrap_or(SessionListAction::Consume),
        KeyCode::Char('f') if !has_lease => selected_session
            .map(|session| SessionListAction::Fork(session.id.clone()))
            .unwrap_or(SessionListAction::Consume),
        KeyCode::Char('u') if !has_lease => selected_session
            .cloned()
            .map(SessionListAction::Resume)
            .unwrap_or(SessionListAction::Consume),
        KeyCode::Char('c') if !has_lease => SessionListAction::Create,
        KeyCode::Char('/') if !has_lease => SessionListAction::Search,
        KeyCode::Char('n') if !has_lease && has_search_cursor => SessionListAction::NextSearchPage,
        KeyCode::Char('R') => SessionListAction::Refresh,
        KeyCode::Enter => selected_session
            .map(|session| SessionListAction::Attach(session.id.clone()))
            .unwrap_or(SessionListAction::Consume),
        KeyCode::Char('M') if has_lease => SessionListAction::ModePicker,
        KeyCode::Char('U') => SessionListAction::Usage,
        KeyCode::Char('g') if has_lease => SessionListAction::Git,
        KeyCode::Char('f') if has_lease => SessionListAction::Workspace,
        KeyCode::Char('u') if has_lease => SessionListAction::CheckRequest,
        KeyCode::Char('!') if has_lease && recovery_required => {
            SessionListAction::RecoveryChecklist
        }
        KeyCode::Char('h') if has_lease => SessionListAction::ReviewHistory,
        KeyCode::Char('a') if has_lease => SessionListAction::QueryApproval,
        KeyCode::Char('y') if has_pending_approval => SessionListAction::ResolveApproval(true),
        KeyCode::Char('n') if has_pending_approval => SessionListAction::ResolveApproval(false),
        KeyCode::Char('i') if has_lease => SessionListAction::AnswerQuestion,
        KeyCode::Char('s') if has_lease => SessionListAction::Steer,
        KeyCode::Char('r') if has_lease && !run_pending => SessionListAction::Run,
        _ => SessionListAction::Ignore,
    }
}

#[cfg(test)]
fn session_list_action(
    key: crossterm::event::KeyCode,
    sessions: &[ViewerSessionRow],
    selected: usize,
    has_search_cursor: bool,
    has_lease: bool,
    recovery_required: bool,
    has_pending_approval: bool,
    run_pending: bool,
) -> SessionListAction {
    session_list_action_for(
        key,
        &SessionListContext {
            sessions,
            selected,
            has_search_cursor,
            has_lease,
            recovery_required,
            has_pending_approval,
            run_pending,
        },
    )
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum AttachDecision {
    RefreshCurrent,
    SwitchSession,
    Attach,
}

pub(super) fn attach_decision(
    current_session_id: Option<&str>,
    target_session_id: &str,
) -> AttachDecision {
    match current_session_id {
        Some(current) if current == target_session_id => AttachDecision::RefreshCurrent,
        Some(_) => AttachDecision::SwitchSession,
        None => AttachDecision::Attach,
    }
}

pub(super) fn switch_released_lease(result: &serde_json::Value) -> bool {
    result
        .get("lease_released")
        .and_then(serde_json::Value::as_bool)
        == Some(true)
}

pub(super) enum SessionSwitchResult {
    Released,
    Busy,
    SnapshotFailed(String),
    ReleaseFailed(String),
    ReleaseUnconfirmed,
}

pub(super) fn apply_session_switch_result(result: SessionSwitchResult) -> Result<(), String> {
    match result {
        SessionSwitchResult::Released => Ok(()),
        SessionSwitchResult::Busy => Err(
            "当前 session 仍有工作或状态未知；请先按 q 处理退出三选项，再切换 session。".to_owned(),
        ),
        SessionSwitchResult::SnapshotFailed(error) => {
            Err(format!("无法确认当前 session 状态，已取消切换：{error}"))
        }
        SessionSwitchResult::ReleaseUnconfirmed => {
            Err("服务端未释放当前 session lease，已取消切换。".to_owned())
        }
        SessionSwitchResult::ReleaseFailed(error) => {
            Err(format!("释放当前 session lease 失败，已取消切换：{error}"))
        }
    }
}

pub(super) enum ExitSessionResult {
    Cancelled,
    Exited,
    Failed(String),
}

fn exit_was_cancelled(result: &serde_json::Value) -> bool {
    result
        .get("exit_cancelled")
        .and_then(serde_json::Value::as_bool)
        == Some(true)
}

pub(super) fn submit_exit_decision(
    client: &DaemonClient,
    session_id: &str,
    client_id: &str,
    decision: super::ExitDecision,
    lease: &mut Option<(String, super::ClientLease, std::time::Instant)>,
    now: std::time::Instant,
) -> ExitSessionResult {
    match client.exit_session(session_id, client_id, decision.as_str()) {
        Ok(result) if exit_was_cancelled(&result) => {
            if let Some((_, _, renewed_at)) = lease.as_mut() {
                *renewed_at = now;
            }
            ExitSessionResult::Cancelled
        }
        Ok(_) => {
            *lease = None;
            ExitSessionResult::Exited
        }
        Err(error) => ExitSessionResult::Failed(error.to_string()),
    }
}

pub(super) fn release_session_for_switch(
    client: &DaemonClient,
    session_id: &str,
    lease: &super::ClientLease,
) -> SessionSwitchResult {
    let snapshot = match client.show_session(session_id) {
        Ok(snapshot) => snapshot,
        Err(error) => return SessionSwitchResult::SnapshotFailed(error.to_string()),
    };
    if super::state::session_is_busy(&snapshot) {
        return SessionSwitchResult::Busy;
    }
    match client.exit_session(session_id, &lease.client_id, "continue") {
        Ok(result) if switch_released_lease(&result) => SessionSwitchResult::Released,
        Ok(_) => SessionSwitchResult::ReleaseUnconfirmed,
        Err(error) => SessionSwitchResult::ReleaseFailed(error.to_string()),
    }
}

pub(super) fn session_may_exit(client: &DaemonClient, session_id: &str) -> bool {
    client
        .show_session(session_id)
        .map(|snapshot| !super::state::session_is_busy(&snapshot))
        .unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn list_clamps_selection_after_monitor_replaces_rows() {
        use super::run_monitor::{FinishedRunUpdate, MonitorUpdate};

        let row = |id: &str| ViewerSessionRow {
            id: id.to_owned(),
            title: None,
            status: None,
            run_status: None,
            last_sequence: 0,
            preview: None,
            search_context: None,
        };
        let mut list = SessionList::new(vec![row("first"), row("second")]);
        list.selected = 1;
        let mut transcript = Vec::new();
        let mut message = String::new();
        let mut redraw = false;

        list.apply_monitor_transition(
            MonitorUpdate::Changed(FinishedRunUpdate {
                message: "finished".to_owned(),
                sessions: Some(vec![row("first")]),
                transcript: None,
                redraw: true,
            }),
            &mut transcript,
            &mut message,
            &mut redraw,
        );
        list.clamp_selection();

        let (rows, selected) = list.visible();
        assert_eq!(rows[selected].id, "first");
        assert_eq!(message, "finished");
        assert!(redraw);
    }

    #[test]
    fn mode_picker_transition_owns_move_cancel_ignore_and_submit_routing() {
        use crossterm::event::KeyCode;

        let mut picker = Some(1);
        let (transition, notice) = mode_picker_transition(1, KeyCode::Down, 3, &mut picker);
        assert!(matches!(transition, ModePickerTransition::Continue));
        assert!(notice.is_none());
        assert_eq!(picker, Some(2));

        let (transition, notice) = mode_picker_transition(2, KeyCode::Enter, 3, &mut picker);
        assert!(matches!(transition, ModePickerTransition::Submit(2)));
        assert!(notice.is_none());
        assert_eq!(picker, Some(2));

        let (transition, notice) = mode_picker_transition(2, KeyCode::Esc, 3, &mut picker);
        assert!(matches!(transition, ModePickerTransition::Continue));
        assert_eq!(notice.as_deref(), Some("已取消 session mode 切换。"));
        assert!(picker.is_none());

        picker = Some(0);
        let (transition, notice) = mode_picker_transition(0, KeyCode::Char('x'), 3, &mut picker);
        assert!(matches!(transition, ModePickerTransition::Continue));
        assert!(notice.is_none());
        assert_eq!(picker, Some(0));
    }

    #[test]
    fn mode_picker_key_transition_consumes_submit_when_lease_is_missing() {
        use crossterm::event::KeyCode;

        let mut picker = Some(1);
        let (transition, notice) =
            mode_picker_key_transition(1, KeyCode::Enter, 3, false, &mut picker);
        assert!(matches!(transition, ModePickerTransition::LeaseExpired));
        assert_eq!(
            notice.as_deref(),
            Some("session lease 已失效；不能切换 mode。")
        );
        assert!(picker.is_none());

        picker = Some(1);
        let (transition, notice) =
            mode_picker_key_transition(1, KeyCode::Enter, 3, true, &mut picker);
        assert!(matches!(transition, ModePickerTransition::Submit(1)));
        assert!(notice.is_none());
        assert_eq!(picker, Some(1));
    }

    #[test]
    fn applying_mode_picker_result_closes_only_after_update() {
        let mut picker = Some(1);
        assert_eq!(
            apply_mode_picker_result(ModeChangeResult::Updated("updated".to_owned()), &mut picker),
            "updated"
        );
        assert!(picker.is_none());

        picker = Some(1);
        assert_eq!(
            apply_mode_picker_result(
                ModeChangeResult::SnapshotFailed("snapshot failed".to_owned()),
                &mut picker,
            ),
            "snapshot failed"
        );
        assert_eq!(picker, Some(1));
    }

    #[test]
    fn begin_mode_picker_selects_current_option_or_defaults_to_first() {
        let (first, notice) = begin_mode_picker(Some(blora_types::Mode::Code));
        assert_eq!(first, 0);
        assert_eq!(
            notice,
            "选择 session mode：↑/↓ 浏览，Enter 应用，Esc 取消。"
        );
        let (last, _) = begin_mode_picker(Some(blora_types::Mode::Imagine));
        assert_eq!(last, crate::view::MODE_OPTIONS.len() - 1);
        let (default, _) = begin_mode_picker(None);
        assert_eq!(default, 0);
    }

    #[test]
    fn mode_change_projection_closes_picker_only_after_snapshot_refresh() {
        let updated = apply_mode_change_result(ModeChangeResult::Updated("updated".to_owned()));
        assert_eq!(updated.notice, "updated");
        assert!(updated.close_picker);

        for result in [
            ModeChangeResult::SnapshotFailed("snapshot failed".to_owned()),
            ModeChangeResult::Failed("change failed".to_owned()),
        ] {
            let failed = apply_mode_change_result(result);
            assert!(!failed.close_picker);
            assert!(failed.notice.ends_with("failed"));
        }
    }

    #[test]
    fn attach_result_projection_preserves_lease_ownership_and_notices() {
        let lease = || super::super::ClientLease {
            client_id: "client".to_owned(),
            lease_seconds: 30,
        };
        let snapshot = crate::daemon_client::SessionSnapshot {
            id: "ses_one".to_owned(),
            title: None,
            workspace_path: "/workspace".to_owned(),
            mode: "default".to_owned(),
            status: "idle".to_owned(),
            last_sequence: 4,
            run_status: None,
            interrupted_request_id: None,
            recovery_replacement_request_id: None,
            transcript: Vec::new(),
            pending_input: None,
        };
        match project_attach_result(
            "ses_one",
            AttachSessionResult::Attached {
                lease: lease(),
                snapshot,
                cursor: 4,
            },
        ) {
            AttachSessionProjection::Attached { lease, notice } => {
                assert_eq!(lease.client_id, "client");
                assert!(notice.contains("已附着 ses_one；SSE cursor=4"));
            }
            _ => panic!("expected attached projection"),
        }
        match project_attach_result(
            "ses_one",
            AttachSessionResult::SnapshotFailed {
                lease: lease(),
                error: "offline".to_owned(),
            },
        ) {
            AttachSessionProjection::SnapshotFailed { lease, notice } => {
                assert_eq!(lease.client_id, "client");
                assert_eq!(notice, "lease 已建立，但读取快照失败：offline");
            }
            _ => panic!("expected snapshot failure projection"),
        }
        assert!(matches!(
            project_attach_result(
                "ses_one",
                AttachSessionResult::AttachFailed("offline".to_owned())
            ),
            AttachSessionProjection::Failed(notice) if notice == "附着失败：offline"
        ));
    }

    #[test]
    fn session_switch_projection_only_allows_confirmed_release() {
        assert!(apply_session_switch_result(SessionSwitchResult::Released).is_ok());
        assert_eq!(
            apply_session_switch_result(SessionSwitchResult::Busy),
            Err(
                "当前 session 仍有工作或状态未知；请先按 q 处理退出三选项，再切换 session。"
                    .to_owned()
            )
        );
        assert_eq!(
            apply_session_switch_result(SessionSwitchResult::SnapshotFailed("offline".to_owned())),
            Err("无法确认当前 session 状态，已取消切换：offline".to_owned())
        );
        assert_eq!(
            apply_session_switch_result(SessionSwitchResult::ReleaseUnconfirmed),
            Err("服务端未释放当前 session lease，已取消切换。".to_owned())
        );
        assert_eq!(
            apply_session_switch_result(SessionSwitchResult::ReleaseFailed("offline".to_owned())),
            Err("释放当前 session lease 失败，已取消切换：offline".to_owned())
        );
    }

    #[test]
    fn search_result_projection_replaces_only_successful_rows() {
        let make_row = |id: &str| ViewerSessionRow {
            id: id.to_owned(),
            title: Some(id.to_owned()),
            status: None,
            run_status: None,
            last_sequence: 0,
            preview: None,
            search_context: None,
        };
        let mut sessions = vec![make_row("existing")];
        let mut selected = 4;
        assert_eq!(
            apply_session_search_result(
                SessionSearchResult::Failed("offline".to_owned()),
                &mut sessions,
                &mut selected,
            ),
            "搜索失败：offline"
        );
        assert_eq!(sessions[0].id, "existing");
        assert_eq!(selected, 4);

        assert_eq!(
            apply_session_search_result(
                SessionSearchResult::Stopped { sessions: None },
                &mut sessions,
                &mut selected,
            ),
            "已退出会话搜索。"
        );
        assert_eq!(sessions[0].id, "existing");

        assert_eq!(
            apply_session_search_result(
                SessionSearchResult::FirstPage {
                    rows: vec![make_row("match")],
                },
                &mut sessions,
                &mut selected,
            ),
            "搜索命中 1 项。"
        );
        assert_eq!(sessions[0].id, "match");
        assert_eq!(selected, 0);
    }

    #[test]
    fn next_search_page_appends_on_success_and_preserves_rows_on_failure() {
        let make_row = |id: &str| ViewerSessionRow {
            id: id.to_owned(),
            title: Some(id.to_owned()),
            status: None,
            run_status: None,
            last_sequence: 0,
            preview: None,
            search_context: None,
        };
        let mut sessions = vec![make_row("first")];
        assert_eq!(
            apply_session_search_page(Err("offline".to_owned()), &mut sessions),
            "读取下一搜索页失败：offline"
        );
        assert_eq!(sessions.len(), 1);
        assert_eq!(
            apply_session_search_page(Ok(vec![make_row("second")]), &mut sessions),
            "搜索结果累计 2 项。"
        );
        assert_eq!(sessions.len(), 2);
        assert_eq!(sessions[1].id, "second");
    }

    #[test]
    fn applying_session_mutation_replaces_rows_and_clamps_selection() {
        let mut rows = Vec::new();
        let mut selected = 9;
        apply_session_mutation_selection(
            &mut rows,
            &mut selected,
            vec![ViewerSessionRow {
                id: "ses_one".to_owned(),
                title: Some("one".to_owned()),
                status: None,
                run_status: None,
                last_sequence: 0,
                preview: None,
                search_context: None,
            }],
            7,
        );
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].id, "ses_one");
        assert_eq!(selected, 0);
    }

    #[test]
    fn create_fork_and_resume_projections_commit_only_visible_mutations() {
        let row = |id: &str| ViewerSessionRow {
            id: id.to_owned(),
            title: Some(id.to_owned()),
            status: None,
            run_status: None,
            last_sequence: 0,
            preview: None,
            search_context: None,
        };
        let mut rows = vec![row("existing")];
        let mut selected = 0;

        let create = apply_create_session_result(
            CreateSessionResult::Created {
                sessions: vec![row("created")],
                index: 0,
                id: "created".to_owned(),
            },
            &mut rows,
            &mut selected,
        );
        assert_eq!(create.notice, "已在 daemon 创建并选中新会话 created。");
        assert!(create.refresh_search && create.finish_input);
        assert_eq!(rows[0].id, "created");

        let fork = apply_fork_session_result(
            ForkSessionResult::RefreshFailed {
                id: "forked".to_owned(),
                error: "offline".to_owned(),
            },
            &mut rows,
            &mut selected,
        );
        assert_eq!(fork.notice, "fork forked 已创建，但刷新列表失败：offline");
        assert!(!fork.refresh_search && !fork.finish_input);
        assert_eq!(rows[0].id, "created");

        let resume = apply_resume_session_result(
            ResumeSessionResult::Resumed {
                sessions: vec![row("resumed")],
                index: 0,
            },
            "resumed",
            &mut rows,
            &mut selected,
        );
        assert_eq!(resume.notice, "已恢复会话 resumed。");
        assert!(resume.refresh_search && !resume.finish_input);
        assert_eq!(rows[0].id, "resumed");
    }

    #[test]
    fn mutation_session_id_accepts_only_a_string_id() {
        assert_eq!(
            mutation_session_id(&serde_json::json!({"id": "ses_forked"})),
            Some("ses_forked".to_owned())
        );
        assert_eq!(mutation_session_id(&serde_json::json!({})), None);
        assert_eq!(mutation_session_id(&serde_json::json!({"id": 7})), None);
        assert_eq!(mutation_session_id(&serde_json::json!({"id": null})), None);
    }

    #[test]
    fn exit_cancellation_requires_an_explicit_boolean_true() {
        assert!(exit_was_cancelled(
            &serde_json::json!({"exit_cancelled": true})
        ));
        assert!(!exit_was_cancelled(
            &serde_json::json!({"exit_cancelled": false})
        ));
        assert!(!exit_was_cancelled(
            &serde_json::json!({"exit_cancelled": "true"})
        ));
        assert!(!exit_was_cancelled(&serde_json::json!({})));
    }

    #[test]
    fn daemon_search_keeps_only_opaque_page_cursors() {
        assert_eq!(
            opaque_search_cursor(Some(crate::session_picker::SearchCursor::Opaque(
                "next".to_owned()
            ))),
            Some("next".to_owned())
        );
        assert_eq!(
            opaque_search_cursor(Some(crate::session_picker::SearchCursor::Runtime {
                at: "time".to_owned(),
                rowid: 7,
            })),
            None
        );
        assert_eq!(opaque_search_cursor(None), None);
    }

    #[test]
    fn session_search_edits_and_lifecycle_reset_query_and_cursor_consistently() {
        let mut search = SessionSearch::default();
        search.begin_new();
        assert!(search.active);
        search.append('a');
        search.append('b');
        assert_eq!(search.query(), "ab");
        search.complete_query(Some("next-page".to_owned()));
        assert!(!search.active);
        assert_eq!(search.cursor(), Some("next-page"));
        search.begin_new();
        assert!(search.active);
        assert_eq!(search.cursor(), None);
        search.set_cursor(Some("next-page".to_owned()));
        search.backspace();
        assert_eq!(search.query(), "");
        assert_eq!(search.cursor(), None);
        search.set_cursor(Some("next-page".to_owned()));
        search.stop();
        assert!(!search.active);
        assert_eq!(search.query(), "");
        assert_eq!(search.cursor(), None);

        search.begin_new();
        search.append('r');
        search.complete_query(None);
        assert!(!search.active);
        assert_eq!(search.query(), "r");
        assert_eq!(search.cursor(), None);
    }

    #[test]
    fn session_search_edit_key_appends_characters_and_invalidates_cursor_on_backspace() {
        use crossterm::event::KeyCode;

        let mut search = SessionSearch::default();
        search.begin_new();
        assert!(search.edit_key(KeyCode::Char('x')));
        assert_eq!(search.query(), "x");
        search.set_cursor(Some("next".to_owned()));
        assert!(search.edit_key(KeyCode::Backspace));
        assert_eq!(search.query(), "");
        assert_eq!(search.cursor(), None);
        assert!(!search.edit_key(KeyCode::Esc));
    }

    #[test]
    fn stopping_search_clears_search_state_before_refresh_outcome() {
        let mut search = SessionSearch::default();
        search.begin_new();
        search.append('x');
        search.set_cursor(Some("cursor".to_owned()));
        search.stop();
        assert!(!search.active);
        assert_eq!(search.query(), "");
        assert_eq!(search.cursor(), None);
    }

    #[test]
    fn session_search_page_apply_replaces_or_appends_and_resets_selection() {
        let row = |id: &str| ViewerSessionRow {
            id: id.to_owned(),
            title: None,
            status: None,
            run_status: None,
            last_sequence: 0,
            preview: None,
            search_context: None,
        };
        let mut sessions = vec![row("old")];
        let mut selected = 7;
        let count = SessionSearch::apply_first_page(
            &mut sessions,
            &mut selected,
            vec![row("first"), row("second")],
        );
        assert_eq!(count, 2);
        assert_eq!(selected, 0);
        assert_eq!(
            sessions
                .iter()
                .map(|session| session.id.as_str())
                .collect::<Vec<_>>(),
            vec!["first", "second"]
        );

        let total = SessionSearch::apply_next_page(&mut sessions, vec![row("third")]);
        assert_eq!(total, 3);
        assert_eq!(sessions[2].id, "third");
    }

    #[test]
    fn session_selection_movement_respects_empty_and_list_boundaries() {
        assert_eq!(move_selection(0, 0, true), 0);
        assert_eq!(move_selection(0, 3, false), 0);
        assert_eq!(move_selection(0, 3, true), 1);
        assert_eq!(move_selection(2, 3, true), 2);
        assert_eq!(move_selection(usize::MAX, 3, true), 2);
        assert_eq!(move_selection(usize::MAX, 3, false), 1);
    }

    #[test]
    fn session_navigation_key_routing_only_emits_valid_moves() {
        use crossterm::event::KeyCode;

        assert_eq!(move_selection_for_key(0, 3, KeyCode::Up), None);
        assert_eq!(move_selection_for_key(0, 3, KeyCode::Down), Some(1));
        assert_eq!(move_selection_for_key(2, 3, KeyCode::Down), None);
        assert_eq!(move_selection_for_key(2, 3, KeyCode::Up), Some(1));
        assert_eq!(move_selection_for_key(0, 0, KeyCode::Down), None);
        assert_eq!(move_selection_for_key(1, 3, KeyCode::Enter), None);
    }

    #[test]
    fn session_list_action_respects_attachment_and_exit_priority() {
        use crossterm::event::KeyCode;
        let sessions = (1..=3)
            .map(|index| ViewerSessionRow {
                id: format!("ses_{index}"),
                title: Some(format!("session {index}")),
                status: None,
                run_status: None,
                last_sequence: 0,
                preview: None,
                search_context: None,
            })
            .collect::<Vec<_>>();

        assert_eq!(
            session_list_action(KeyCode::Esc, &sessions, 0, true, true, false, false, false),
            SessionListAction::Exit(KeyCode::Esc)
        );
        assert_eq!(
            session_list_action(
                KeyCode::Char('f'),
                &sessions,
                0,
                false,
                true,
                false,
                false,
                false
            ),
            SessionListAction::Workspace
        );
        assert_eq!(
            session_list_action(
                KeyCode::Char('f'),
                &sessions,
                0,
                false,
                false,
                false,
                false,
                false
            ),
            SessionListAction::Fork("ses_1".to_owned())
        );
        assert_eq!(
            session_list_action(
                KeyCode::Char('n'),
                &sessions,
                0,
                false,
                false,
                false,
                false,
                false
            ),
            SessionListAction::Ignore
        );
        assert_eq!(
            session_list_action(
                KeyCode::Char('n'),
                &sessions,
                0,
                true,
                false,
                false,
                false,
                false
            ),
            SessionListAction::NextSearchPage
        );
        assert_eq!(
            session_list_action(KeyCode::Enter, &[], 0, false, false, false, false, false),
            SessionListAction::Consume
        );
        assert_eq!(
            session_list_action(
                KeyCode::Down,
                &sessions,
                0,
                false,
                false,
                false,
                false,
                false
            ),
            SessionListAction::Select(1)
        );
        assert_eq!(
            session_list_action(KeyCode::Up, &sessions, 0, false, false, false, false, false),
            SessionListAction::Consume
        );
        assert_eq!(
            session_list_action(KeyCode::Down, &[], 0, false, false, false, false, false),
            SessionListAction::Consume
        );
        assert_eq!(
            session_list_action(
                KeyCode::Enter,
                &sessions,
                9,
                false,
                false,
                false,
                false,
                false
            ),
            SessionListAction::Consume
        );
        assert_eq!(
            session_list_action(
                KeyCode::Char('u'),
                &sessions,
                0,
                false,
                false,
                false,
                false,
                false
            ),
            SessionListAction::Resume(sessions[0].clone())
        );
        assert_eq!(
            session_list_action(
                KeyCode::Enter,
                &sessions,
                0,
                false,
                false,
                false,
                false,
                false
            ),
            SessionListAction::Attach("ses_1".to_owned())
        );
        assert_eq!(
            session_list_action(
                KeyCode::Char('M'),
                &sessions,
                0,
                false,
                true,
                false,
                false,
                false
            ),
            SessionListAction::ModePicker
        );
        assert_eq!(
            session_list_action(
                KeyCode::Char('!'),
                &sessions,
                0,
                false,
                true,
                true,
                false,
                false
            ),
            SessionListAction::RecoveryChecklist
        );
        assert_eq!(
            session_list_action(
                KeyCode::Char('y'),
                &sessions,
                0,
                false,
                false,
                false,
                true,
                false
            ),
            SessionListAction::ResolveApproval(true)
        );
        assert_eq!(
            session_list_action(
                KeyCode::Char('r'),
                &sessions,
                0,
                false,
                true,
                false,
                false,
                true
            ),
            SessionListAction::Ignore
        );
    }

    #[test]
    fn refreshed_session_list_clamps_selection_before_replacing_rows() {
        let row = |id: &str| ViewerSessionRow {
            id: id.to_owned(),
            title: None,
            status: None,
            run_status: None,
            last_sequence: 0,
            preview: None,
            search_context: None,
        };
        let mut sessions = vec![row("old")];
        let mut selected = 8;
        apply_session_list(&mut sessions, &mut selected, vec![row("new")]);
        assert_eq!(selected, 0);
        assert_eq!(sessions[0].id, "new");

        selected = 4;
        apply_session_list(&mut sessions, &mut selected, Vec::new());
        assert_eq!(selected, 0);
        assert!(sessions.is_empty());
    }

    #[test]
    fn typed_session_rows_preserve_lifecycle_preview_and_search_context() {
        let mut row = ViewerSessionRow {
            id: "ses_typed".to_owned(),
            title: Some("typed session".to_owned()),
            status: Some("archived".to_owned()),
            run_status: Some("running".to_owned()),
            last_sequence: 12,
            preview: None,
            search_context: None,
        };
        assert_eq!(row.displayed_status(), "archived");
        row.status = Some("active".to_owned());
        assert_eq!(row.displayed_status(), "running");
        row.run_status = Some("completed".to_owned());
        row.preview = Some("last assistant preview".to_owned());
        assert_eq!(row.displayed_preview(), "last assistant preview");
        row.status = Some("active".to_owned());
        assert_eq!(row.displayed_status(), "completed");

        let rows = search_rows(vec![blora_storage::SearchMatch {
            session_id: "ses_search".to_owned(),
            title: Some("matched session".to_owned()),
            kind: "user".to_owned(),
            at: "2026-11-26T01:00:00Z".to_owned(),
            snippet: "matching text".to_owned(),
        }]);
        let [row] = rows.as_slice() else {
            panic!("one search hit produces one typed row");
        };
        assert_eq!(row.id, "ses_search");
        assert_eq!(row.displayed_status(), "搜索命中");
        assert_eq!(row.displayed_preview(), "user: matching text");
    }

    #[test]
    fn created_session_selection_never_falls_back_to_an_unrelated_session() {
        let sessions = vec![
            ViewerSessionRow {
                id: "ses_old".to_owned(),
                title: None,
                status: Some("active".to_owned()),
                run_status: None,
                last_sequence: 0,
                preview: None,
                search_context: None,
            },
            ViewerSessionRow {
                id: "ses_created".to_owned(),
                title: None,
                status: Some("active".to_owned()),
                run_status: None,
                last_sequence: 0,
                preview: None,
                search_context: None,
            },
        ];
        assert_eq!(created_session_index(&sessions, "ses_created"), Some(1));
        assert_eq!(created_session_index(&sessions, "ses_missing"), None);
        assert_eq!(
            refreshed_target_sessions(sessions.clone(), "ses_created").map(|(_, index)| index),
            Some(1)
        );
        assert!(refreshed_target_sessions(sessions, "ses_missing").is_none());
    }

    #[test]
    fn session_selection_stays_in_bounds_when_list_changes() {
        assert_eq!(clamp_selection(4, 2), 1);
        assert_eq!(clamp_selection(1, 0), 0);
        assert_eq!(clamp_selection(1, 3), 1);
    }

    #[test]
    fn attach_decision_distinguishes_refresh_switch_and_new_attach() {
        assert_eq!(
            attach_decision(Some("ses_current"), "ses_current"),
            AttachDecision::RefreshCurrent
        );
        assert_eq!(
            attach_decision(Some("ses_current"), "ses_other"),
            AttachDecision::SwitchSession
        );
        assert_eq!(attach_decision(None, "ses_target"), AttachDecision::Attach);
    }

    #[test]
    fn session_switch_requires_explicit_lease_release_confirmation() {
        assert!(switch_released_lease(
            &serde_json::json!({"lease_released": true})
        ));
        assert!(!switch_released_lease(
            &serde_json::json!({"lease_released": false})
        ));
        assert!(!switch_released_lease(&serde_json::json!({})));
        assert!(!switch_released_lease(
            &serde_json::json!({"lease_released": "true"})
        ));
    }

    #[test]
    fn resetting_attachment_clears_session_owned_transient_state() {
        let (sender, receiver) = std::sync::mpsc::channel();
        drop(sender);
        let mut mode = SessionMode {
            current: Some("code".to_owned()),
            picker: Some(2),
        };
        let mut workspace = Workspace::browser_fixture();
        let mut git = GitWorkspace::fixture();
        let mut event_feed = super::recovery::EventFeed {
            cursor: Some(("session".to_owned(), 9, std::time::Instant::now())),
            stream: Some(("session".to_owned(), receiver)),
            lines: vec![ratatui::text::Line::raw("old event")],
        };
        let mut composer = Composer::default();
        composer.apply_question(super::requests::PendingQuestionResult::Pending {
            id: "answer".to_owned(),
            question: "Continue?".to_owned(),
        });
        let mut pending_approval = Some("approval".to_owned());
        let mut pending_request = super::run_monitor::RunMonitor::default();
        pending_request.start(
            "session".to_owned(),
            "request".to_owned(),
            std::time::Instant::now(),
        );

        reset_attachment(&mut AttachmentState {
            mode: &mut mode,
            workspace: &mut workspace,
            git: &mut git,
            event_feed: &mut event_feed,
            composer: &mut composer,
            pending_approval: &mut pending_approval,
            pending_request: &mut pending_request,
        });

        assert_eq!(mode.current(), None);
        assert_eq!(mode.picker(), None);
        workspace.assert_browser_reset();
        assert_eq!(git, GitWorkspace::default());
        assert!(event_feed.cursor.is_none());
        assert!(event_feed.stream.is_none());
        assert!(event_feed.lines.is_empty());
        assert!(!composer.has_pending_answer());
        assert_eq!(composer.mode(), InputMode::Answer);
        assert!(pending_approval.is_none());
        assert!(!pending_request.is_pending());
    }
}
