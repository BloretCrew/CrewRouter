// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use std::cell::Cell;
use std::collections::{HashMap, HashSet};
use std::time::{Duration, Instant};

use blora_storage::SessionSummary;
use blora_types::SessionId;
use crossterm::event::{KeyCode, KeyEvent, KeyModifiers};

#[derive(Clone, Debug)]
pub struct PickerRow {
    pub id: SessionId,
    pub content: Option<String>,
}

#[derive(Clone, Debug)]
pub struct SessionPicker {
    pub fullscreen: bool,
    pub minimized: bool,
    pub selected: usize,
    pub query: String,
    pub searching: bool,
    pub error: Option<String>,
    pub rows: Vec<PickerRow>,
    pub previews: HashMap<String, (u64, String)>,
    pub scroll: Cell<usize>,
    pub generation: u64,
    pub pending_at: Option<Instant>,
    content: Vec<PickerRow>,
    preview_requested: HashMap<String, u64>,
    search_requested: bool,
    preview_retry_at: Option<Instant>,
}

impl SessionPicker {
    pub fn target_session_index(
        &self,
        row_index: usize,
        sessions: &[SessionSummary],
    ) -> Option<usize> {
        let row = self.rows.get(row_index)?;
        sessions.iter().position(|session| session.id == row.id)
    }

    pub fn selected_session_index(&self, sessions: &[SessionSummary]) -> Option<usize> {
        self.target_session_index(self.selected, sessions)
    }

    pub fn new(sessions: &[SessionSummary], current: Option<&SessionId>, generation: u64) -> Self {
        let mut picker = Self {
            fullscreen: false,
            minimized: false,
            selected: 0,
            query: String::new(),
            searching: false,
            error: None,
            rows: Vec::new(),
            previews: HashMap::new(),
            scroll: Cell::new(0),
            generation,
            pending_at: None,
            content: Vec::new(),
            preview_requested: HashMap::new(),
            search_requested: false,
            preview_retry_at: None,
        };
        picker.refresh(sessions);
        picker.selected = current
            .and_then(|id| picker.rows.iter().position(|row| &row.id == id))
            .unwrap_or(0);
        picker
    }

    pub fn edit(&mut self, sessions: &[SessionSummary], generation: u64) {
        self.generation = generation;
        self.content.clear();
        self.search_requested = false;
        self.preview_requested.clear();
        self.selected = 0;
        self.scroll.set(0);
        self.error = None;
        self.searching = !self.query.trim().is_empty();
        self.pending_at = self
            .searching
            .then(|| Instant::now() + Duration::from_millis(150));
        self.rows.clear();
        self.refresh(sessions);
    }

    pub fn append_query(&mut self, text: &str) {
        self.query.push_str(text);
    }

    pub fn backspace_query(&mut self) {
        self.query.pop();
    }

    pub fn refresh(&mut self, sessions: &[SessionSummary]) {
        self.preview_requested.retain(|id, sequence| {
            sessions
                .iter()
                .any(|session| session.id.as_str() == id && session.last_sequence == *sequence)
        });
        let selected = self
            .rows
            .get(self.selected)
            .map(|row| (row.id.clone(), row.content.is_some()));
        let needle = self.query.trim().to_lowercase();
        let hide_empty = crate::settings::hide_empty_sessions();
        self.rows = sessions
            .iter()
            .filter(|session| {
                if hide_empty && crate::view::is_empty_session(None, Some(session)) {
                    return false;
                }
                let project = std::path::Path::new(&session.workspace_path)
                    .file_name()
                    .unwrap_or_default()
                    .to_string_lossy();
                needle.is_empty()
                    || format!(
                        "{} {} {}",
                        session.id,
                        session.title.as_deref().unwrap_or(""),
                        project
                    )
                    .to_lowercase()
                    .contains(&needle)
            })
            .map(|session| PickerRow {
                id: session.id.clone(),
                content: None,
            })
            .collect();
        let visible: HashSet<_> = sessions.iter().map(|session| &session.id).collect();
        self.rows.extend(
            self.content
                .iter()
                .filter(|row| visible.contains(&row.id))
                .cloned(),
        );
        self.selected = selected
            .and_then(|(id, content)| {
                self.rows
                    .iter()
                    .position(|row| row.id == id && row.content.is_some() == content)
            })
            .unwrap_or(self.selected)
            .min(self.rows.len().saturating_sub(1));
    }

    pub fn batch(
        &mut self,
        generation: u64,
        hits: Vec<blora_storage::SearchMatch>,
        sessions: &[SessionSummary],
    ) {
        if generation != self.generation {
            return;
        }
        for hit in hits {
            if self
                .content
                .iter()
                .any(|row| row.id.as_str() == hit.session_id)
            {
                continue;
            }
            if let Some(session) = sessions
                .iter()
                .find(|session| session.id.as_str() == hit.session_id)
            {
                self.content.push(PickerRow {
                    id: session.id.clone(),
                    content: Some(hit.snippet),
                });
            }
        }
        self.refresh(sessions);
    }

    pub fn ready(&self) -> bool {
        if self.preview_retry_at.is_some_and(|at| Instant::now() < at) && !self.searching {
            return false;
        }
        !self.minimized
            && ((!self.search_requested && self.pending_at.is_some_and(|at| Instant::now() >= at))
                || self
                    .rows
                    .iter()
                    .skip(self.selected.saturating_sub(8))
                    .take(24)
                    .any(|row| !self.preview_requested.contains_key(row.id.as_str())))
    }

    pub fn request(&mut self, sessions: &[SessionSummary]) -> Request {
        let query =
            if !self.search_requested && self.pending_at.is_some_and(|at| Instant::now() >= at) {
                self.search_requested = true;
                Some(self.query.clone())
            } else {
                None
            };
        let ids = self
            .rows
            .iter()
            .skip(self.selected.saturating_sub(8))
            .take(24)
            .filter_map(|row| {
                let session = sessions.iter().find(|session| session.id == row.id)?;
                if self.preview_requested.get(row.id.as_str()) == Some(&session.last_sequence) {
                    return None;
                }
                self.preview_requested
                    .insert(row.id.to_string(), session.last_sequence);
                Some(row.id.clone())
            })
            .collect();
        Request {
            generation: self.generation,
            query,
            ids,
        }
    }

    pub fn apply(&mut self, update: Update, sessions: &[SessionSummary]) {
        match update {
            Update::Batch(generation, hits) => self.batch(generation, hits, sessions),
            Update::Finished(generation, error) if generation == self.generation => {
                self.searching = false;
                self.error = error;
            }
            Update::Previews(generation, rows) if generation == self.generation => {
                for (id, sequence, preview) in rows {
                    self.previews
                        .insert(id.to_string(), (sequence, preview.unwrap_or_default()));
                }
            }
            Update::PreviewFailed(generation, ids) if generation == self.generation => {
                for id in ids {
                    self.preview_requested.remove(id.as_str());
                }
                self.preview_retry_at = Some(Instant::now() + Duration::from_secs(2));
            }
            _ => {}
        }
    }

    pub fn move_selection(&mut self, down: bool) {
        self.selected = if down {
            self.selected
                .saturating_add(1)
                .min(self.rows.len().saturating_sub(1))
        } else {
            self.selected.saturating_sub(1)
        };
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use blora_storage::{CreateSession, SqliteStore};
    use blora_types::Mode;

    #[test]
    fn session_key_gates_consume_only_their_original_edit_and_navigation_keys() {
        let sessions = Vec::new();
        let coordinator = PickerCoordinator::new(1);
        let mut picker = Some(coordinator.open(&sessions, None));
        let mut index = 0;
        let mut cached = None;
        let key = |code| KeyEvent::new(code, KeyModifiers::NONE);
        assert!(!coordinator.dispatch_edit_key(
            None,
            picker.as_mut(),
            &sessions,
            key(KeyCode::Char('x')),
        ));
        assert!(coordinator.dispatch_edit_key(
            Some(crate::dialogs::DialogId::Session),
            picker.as_mut(),
            &sessions,
            key(KeyCode::Char('x')),
        ));
        assert_eq!(picker.as_ref().unwrap().query, "x");
        assert!(!coordinator.dispatch_navigation_key(
            Some(crate::dialogs::DialogId::Session),
            &mut picker,
            &sessions,
            PickerSelection {
                index: &mut index,
                cached: &mut cached,
            },
            KeyCode::Char('x'),
        ));
        assert!(coordinator.dispatch_navigation_key(
            Some(crate::dialogs::DialogId::Session),
            &mut picker,
            &sessions,
            PickerSelection {
                index: &mut index,
                cached: &mut cached,
            },
            KeyCode::Down,
        ));
        assert!(!coordinator.dispatch_navigation_key(
            Some(crate::dialogs::DialogId::Git),
            &mut picker,
            &sessions,
            PickerSelection {
                index: &mut index,
                cached: &mut cached,
            },
            KeyCode::Esc,
        ));
    }

    #[test]
    fn query_edits_advance_generation_and_reset_search_state() {
        let sessions = Vec::new();
        let coordinator = PickerCoordinator::new(1);
        let mut picker = coordinator.open(&sessions, None);
        picker.error = Some("stale".to_owned());
        picker.searching = true;
        picker.selected = 4;
        picker.rows.push(PickerRow {
            id: SessionId::generate(),
            content: Some("old result".to_owned()),
        });
        let generation = picker.generation;

        coordinator.edit_query(&mut picker, &sessions, QueryEdit::Append("needle"));

        assert!(picker.generation > generation);
        assert_eq!(picker.query, "needle");
        assert!(picker.error.is_none());
        assert!(picker.searching);
        assert!(picker.pending_at.is_some());
        assert!(picker.rows.is_empty());
        assert_eq!(picker.selected, 0);

        coordinator.edit_query(&mut picker, &sessions, QueryEdit::Backspace);
        assert_eq!(picker.query, "needl");
        assert!(picker.generation > generation + 1);
    }

    #[test]
    fn pasted_query_normalizes_line_breaks_and_uses_query_edit_lifecycle() {
        let sessions = Vec::new();
        let coordinator = PickerCoordinator::new(1);
        let mut picker = coordinator.open(&sessions, None);
        picker.query = "before".to_owned();

        coordinator.paste_query(&mut picker, &sessions, " line one\r\nline two ");

        assert_eq!(picker.query, "before line one  line two ");
        assert!(picker.generation > 0);
        assert!(picker.pending_at.is_some());
    }

    #[test]
    fn keyboard_and_pointer_rows_resolve_to_the_same_session() {
        let sessions = (0..2)
            .map(|index| SessionSummary {
                id: SessionId::generate(),
                parent_session_id: None,
                title: Some(format!("session-{index}")),
                workspace_path: format!("/workspace/{index}"),
                mode: Mode::Code,
                status: blora_types::SessionStatus::Active,
                last_sequence: 2,
                updated_at: chrono::Utc::now(),
                latest_run_status: None,
            })
            .collect::<Vec<_>>();
        let mut picker = PickerCoordinator::new(1).open(&sessions, None);
        picker.rows.push(PickerRow {
            id: sessions[1].id.clone(),
            content: Some("matching content".to_owned()),
        });

        picker.selected = 1;
        let keyboard_target = picker.selected_session_index(&sessions);
        let pointer_target = picker.target_session_index(1, &sessions);
        assert_eq!(keyboard_target, Some(1));
        assert_eq!(pointer_target, keyboard_target);
        assert_eq!(picker.target_session_index(usize::MAX, &sessions), None);
    }

    #[test]
    fn selection_navigation_saturates_for_empty_and_extreme_indices() {
        let mut picker = PickerCoordinator::new(1).open(&[], None);
        picker.selected = usize::MAX;
        picker.move_selection(true);
        assert_eq!(picker.selected, 0);
        picker.move_selection(false);
        assert_eq!(picker.selected, 0);

        picker.rows.push(PickerRow {
            id: SessionId::generate(),
            content: None,
        });
        picker.selected = usize::MAX;
        picker.move_selection(true);
        assert_eq!(picker.selected, 0);
    }

    #[test]
    fn refresh_preserves_selected_session_then_clamps_removed_row() {
        let sessions = (0..3)
            .map(|index| SessionSummary {
                id: SessionId::generate(),
                parent_session_id: None,
                title: Some(format!("session-{index}")),
                workspace_path: format!("/workspace/{index}"),
                mode: Mode::Code,
                status: blora_types::SessionStatus::Active,
                last_sequence: 2,
                updated_at: chrono::Utc::now(),
                latest_run_status: None,
            })
            .collect::<Vec<_>>();
        let mut picker = SessionPicker::new(&sessions, None, 1);
        picker.selected = 1;
        picker.refresh(&sessions);
        assert_eq!(picker.rows[picker.selected].id, sessions[1].id);

        let remaining = vec![sessions[0].clone()];
        picker.refresh(&remaining);
        assert_eq!(picker.selected, 0);
        assert_eq!(picker.rows[picker.selected].id, sessions[0].id);

        picker.refresh(&[]);
        assert_eq!(picker.selected, 0);
        assert!(picker.rows.is_empty());
    }

    #[test]
    fn runtime_picker_session_backend_returns_runtime_owned_rows() {
        let store = SqliteStore::open_in_memory().unwrap();
        let session_id = store
            .create_session(CreateSession {
                title: Some("runtime-row".to_owned()),
                workspace_path: "/runtime/workspace".to_owned(),
                mode: Mode::Code,
                parent_session_id: None,
            })
            .unwrap();
        let runtime = blora_runtime::Runtime::new(store);
        let rows = SessionPickerBackend::session_summaries(&runtime).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].id, session_id);
        assert_eq!(rows[0].workspace_path, "/runtime/workspace");
    }

    #[test]
    fn daemon_picker_session_backend_decodes_all_rows_or_fails_as_a_whole() {
        use std::io::Write;
        use std::net::TcpListener;
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let endpoint = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            for body in [
                r#"{"service":"blora-daemon","protocol_version":1,"status":"ready","capabilities":["sessions.read","sessions.create","sessions.search","sessions.previews","events.history","clients.lease","runs.recovery_checklist"]}"#,
                r#"[{"id":"ses_picker","title":"picker","workspace_path":"/workspace/picker","mode":"code","status":"active","updated_at":"2026-11-26T01:00:00Z","last_sequence":9,"run_status":"running"}]"#,
            ] {
                let (mut stream, _) = listener.accept().unwrap();
                let request = read_picker_http_request(&mut stream);
                if request.starts_with("GET /api/sessions ") {
                    assert!(
                        request
                            .to_ascii_lowercase()
                            .contains("authorization: bearer picker-token")
                    );
                }
                write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
            }
        });
        let daemon = blora_tui_daemon_client_fixture(endpoint);
        let rows = SessionPickerBackend::session_summaries(&daemon).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].id.as_str(), "ses_picker");
        assert_eq!(rows[0].workspace_path, "/workspace/picker");
        assert_eq!(rows[0].mode, blora_types::Mode::Code);
        assert_eq!(rows[0].status, blora_types::SessionStatus::Active);
        assert_eq!(rows[0].last_sequence, 9);
        assert_eq!(rows[0].latest_run_status.as_deref(), Some("running"));
        server.join().unwrap();

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let endpoint = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            for body in [
                r#"{"service":"blora-daemon","protocol_version":1,"status":"ready","capabilities":["sessions.read","sessions.create","sessions.search","sessions.previews","events.history","clients.lease","runs.recovery_checklist"]}"#,
                r#"[{"id":"ses_picker","title":"picker","workspace_path":"/workspace/picker","mode":"future_mode","status":"active","updated_at":"2026-11-26T01:00:00Z","last_sequence":9}]"#,
            ] {
                let (mut stream, _) = listener.accept().unwrap();
                let _request = read_picker_http_request(&mut stream);
                write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
            }
        });
        let daemon = blora_tui_daemon_client_fixture(endpoint);
        assert!(SessionPickerBackend::session_summaries(&daemon).is_err());
        server.join().unwrap();
    }

    fn blora_tui_daemon_client_fixture(
        endpoint: std::net::SocketAddr,
    ) -> crate::daemon_client::DaemonClient {
        crate::daemon_client::DaemonClient::connect_with_token(
            endpoint,
            Some("picker-token".to_owned()),
        )
        .unwrap()
    }

    fn read_picker_http_request(stream: &mut std::net::TcpStream) -> String {
        use std::io::Read;
        let mut bytes = Vec::new();
        while !bytes.ends_with(b"\r\n\r\n") {
            let mut byte = [0u8; 1];
            stream.read_exact(&mut byte).unwrap();
            bytes.push(byte[0]);
        }
        String::from_utf8(bytes).unwrap()
    }

    #[test]
    fn worker_delivers_real_batches_and_cancels_a_full_queue() {
        let store = SqliteStore::open_in_memory().unwrap();
        let id = store
            .create_session(CreateSession {
                title: Some("target".into()),
                workspace_path: "/tmp/project".into(),
                mode: Mode::Code,
                parent_session_id: None,
            })
            .unwrap();
        for _ in 0..45 {
            store
                .append(blora_events::NewEvent::new(
                    id.clone(),
                    blora_events::KnownPayload::UserInput(blora_events::UserInput {
                        text: "batchneedle 部署".into(),
                        ..Default::default()
                    }),
                ))
                .unwrap();
        }
        let runtime = blora_runtime::Runtime::new(store);
        let epoch = std::sync::atomic::AtomicU64::new(1);
        std::thread::scope(|scope| {
            let (tx, rx) = std::sync::mpsc::sync_channel(2);
            let epoch_ref = &epoch;
            let runtime_ref = &runtime;
            let job = scope.spawn(move || {
                work(
                    runtime_ref,
                    Request {
                        generation: 1,
                        query: Some("batchneedle".into()),
                        ids: vec![],
                    },
                    epoch_ref,
                    tx,
                )
            });
            let mut sizes = Vec::new();
            loop {
                match rx.recv_timeout(Duration::from_secs(5)).unwrap() {
                    Update::Batch(1, hits) => sizes.push(hits.len()),
                    Update::Finished(1, None) => break,
                    _ => panic!("unexpected worker update"),
                }
            }
            job.join().unwrap();
            assert_eq!(sizes, vec![20, 20, 5]);
            let (tx, _rx) = std::sync::mpsc::sync_channel(1);
            let job = scope.spawn(move || {
                work(
                    runtime_ref,
                    Request {
                        generation: 1,
                        query: Some("batchneedle".into()),
                        ids: vec![],
                    },
                    epoch_ref,
                    tx,
                )
            });
            std::thread::sleep(Duration::from_millis(30));
            epoch.store(2, std::sync::atomic::Ordering::Relaxed);
            job.join().unwrap();
        });
    }

    #[test]
    fn query_lifecycle_and_preview_versions_are_isolated() {
        let store = SqliteStore::open_in_memory().unwrap();
        let id = store
            .create_session(CreateSession {
                title: Some("target".into()),
                workspace_path: "/tmp/project".into(),
                mode: Mode::Code,
                parent_session_id: None,
            })
            .unwrap();
        let mut sessions = store.list_sessions().unwrap();
        let mut picker = SessionPicker::new(&sessions, Some(&id), 10);
        assert!(picker.ready());
        let request = picker.request(&sessions);
        assert_eq!(request.ids.len(), 1);
        assert!(!picker.ready());
        picker.apply(
            Update::Previews(10, vec![(id.clone(), 0, Some("preview".into()))]),
            &sessions,
        );
        assert_eq!(picker.previews[id.as_str()].1, "preview");
        picker.apply(Update::PreviewFailed(10, vec![id.clone()]), &sessions);
        assert!(!picker.preview_requested.contains_key(id.as_str()));
        assert!(!picker.ready());
        picker.preview_retry_at = None;
        sessions[0].last_sequence += 1;
        picker.refresh(&sessions);
        assert!(picker.ready());
        picker.query = "target".into();
        picker.edit(&sessions, 11);
        picker.apply(Update::Finished(10, Some("old error".into())), &sessions);
        assert!(picker.error.is_none());
        assert!(picker.searching);
        picker.apply(
            Update::Finished(11, Some("current error".into())),
            &sessions,
        );
        assert!(!picker.searching);
        assert_eq!(picker.error.as_deref(), Some("current error"));
        picker.minimized = true;
        assert!(!picker.ready());
        picker.query.clear();
        picker.edit(&sessions, 12);
        assert!(!picker.searching);
        assert!(picker.error.is_none());
    }

    #[test]
    fn runtime_backend_rejects_daemon_opaque_cursor() {
        let runtime = blora_runtime::Runtime::new(SqliteStore::open_in_memory().unwrap());
        let cursor = SearchCursor::Opaque("daemon-cursor".to_owned());
        assert!(
            SessionPickerBackend::session_search_page(&runtime, "needle", 20, Some(&cursor),)
                .is_err()
        );
    }

    #[test]
    fn staged_results_preserve_selection_and_ignore_old_queries() {
        let store = SqliteStore::open_in_memory().unwrap();
        let a = store
            .create_session(CreateSession {
                title: Some("标题测试".into()),
                workspace_path: "/tmp/project".into(),
                mode: Mode::Code,
                parent_session_id: None,
            })
            .unwrap();
        let b = store
            .create_session(CreateSession {
                title: Some("other".into()),
                workspace_path: "/tmp/project".into(),
                mode: Mode::Code,
                parent_session_id: None,
            })
            .unwrap();
        let sessions = store.list_sessions().unwrap();
        let mut picker = SessionPicker::new(&sessions, Some(&a), 1);
        picker.query = "测试".into();
        picker.edit(&sessions, 2);
        assert_eq!(picker.rows.len(), 1);
        assert!(picker.searching);
        let hit = blora_storage::SearchMatch {
            session_id: b.to_string(),
            title: None,
            kind: "user".into(),
            at: String::new(),
            snippet: "内容测试".into(),
        };
        picker.batch(1, vec![hit.clone()], &sessions);
        assert_eq!(picker.rows.len(), 1);
        picker.batch(2, vec![hit.clone(), hit], &sessions);
        assert_eq!(picker.rows.len(), 2);
        assert_eq!(picker.rows[picker.selected].id, a);
        picker.move_selection(true);
        picker.refresh(&sessions);
        assert_eq!(picker.rows[picker.selected].id, b);
        picker.query.clear();
        picker.edit(&sessions, 3);
        assert!(!picker.searching);
        assert!(picker.rows.iter().all(|row| row.content.is_none()));
    }
}

#[derive(Clone, Debug)]
pub enum SearchCursor {
    Runtime { at: String, rowid: i64 },
    Opaque(String),
}

pub trait SessionPickerBackend: Send + Sync {
    fn session_summaries(&self) -> Result<Vec<SessionSummary>, String>;

    fn session_message_previews(
        &self,
        session_ids: &[SessionId],
    ) -> Result<Vec<(SessionId, u64, Option<String>)>, String>;

    fn session_search_page(
        &self,
        query: &str,
        limit: usize,
        cursor: Option<&SearchCursor>,
    ) -> Result<(Vec<blora_storage::SearchMatch>, Option<SearchCursor>), String>;
}

impl SessionPickerBackend for blora_runtime::Runtime {
    fn session_summaries(&self) -> Result<Vec<SessionSummary>, String> {
        blora_runtime::Runtime::list_sessions(self).map_err(|error| error.to_string())
    }

    fn session_message_previews(
        &self,
        session_ids: &[SessionId],
    ) -> Result<Vec<(SessionId, u64, Option<String>)>, String> {
        blora_runtime::Runtime::session_message_previews(self, session_ids)
            .map_err(|error| error.to_string())
    }

    fn session_search_page(
        &self,
        query: &str,
        limit: usize,
        cursor: Option<&SearchCursor>,
    ) -> Result<(Vec<blora_storage::SearchMatch>, Option<SearchCursor>), String> {
        let runtime_cursor = match cursor {
            Some(SearchCursor::Runtime { at, rowid }) => Some((at.clone(), *rowid)),
            Some(SearchCursor::Opaque(_)) => {
                return Err("opaque daemon cursor cannot be used with local Runtime".to_owned());
            }
            None => None,
        };
        let (hits, next) = blora_runtime::Runtime::session_search_page(
            self,
            query,
            limit,
            runtime_cursor.as_ref(),
        )
        .map_err(|error| error.to_string())?;
        Ok((
            hits,
            next.map(|(at, rowid)| SearchCursor::Runtime { at, rowid }),
        ))
    }
}

impl SessionPickerBackend for crate::daemon_client::DaemonClient {
    fn session_summaries(&self) -> Result<Vec<SessionSummary>, String> {
        self.list_session_summaries()
            .map_err(|error| error.to_string())?
            .into_iter()
            .map(|summary| {
                Ok(SessionSummary {
                    id: SessionId::parse(&summary.id).map_err(|error| error.to_string())?,
                    parent_session_id: summary
                        .parent_session_id
                        .as_deref()
                        .map(SessionId::parse)
                        .transpose()
                        .map_err(|error| error.to_string())?,
                    title: summary.title,
                    workspace_path: summary.workspace_path,
                    mode: blora_types::Mode::parse(&summary.mode)
                        .map_err(|error| error.to_string())?,
                    status: blora_types::SessionStatus::parse(&summary.status)
                        .map_err(|error| error.to_string())?,
                    updated_at: chrono::DateTime::parse_from_rfc3339(&summary.updated_at)
                        .map_err(|error| error.to_string())?
                        .with_timezone(&chrono::Utc),
                    last_sequence: summary.last_sequence,
                    latest_run_status: summary.run_status,
                })
            })
            .collect()
    }

    fn session_message_previews(
        &self,
        session_ids: &[SessionId],
    ) -> Result<Vec<(SessionId, u64, Option<String>)>, String> {
        let ids = session_ids
            .iter()
            .map(ToString::to_string)
            .collect::<Vec<_>>();
        crate::daemon_client::DaemonClient::session_previews(self, &ids)
            .map_err(|error| error.to_string())?
            .into_iter()
            .map(|item| {
                Ok((
                    SessionId::parse(item.id).map_err(|error| error.to_string())?,
                    item.last_sequence,
                    item.preview,
                ))
            })
            .collect()
    }

    fn session_search_page(
        &self,
        query: &str,
        limit: usize,
        cursor: Option<&SearchCursor>,
    ) -> Result<(Vec<blora_storage::SearchMatch>, Option<SearchCursor>), String> {
        let opaque = match cursor {
            Some(SearchCursor::Opaque(value)) => Some(value.as_str()),
            Some(SearchCursor::Runtime { .. }) => {
                return Err("local Runtime cursor cannot be used with daemon".to_owned());
            }
            None => None,
        };
        let page =
            crate::daemon_client::DaemonClient::search_sessions_page(self, query, limit, opaque)
                .map_err(|error| error.to_string())?;
        Ok((page.hits, page.next_cursor.map(SearchCursor::Opaque)))
    }
}

pub struct Request {
    generation: u64,
    query: Option<String>,
    ids: Vec<SessionId>,
}

pub enum Update {
    PreviewFailed(u64, Vec<SessionId>),
    Batch(u64, Vec<blora_storage::SearchMatch>),
    Finished(u64, Option<String>),
    Previews(u64, Vec<(SessionId, u64, Option<String>)>),
}

pub fn work<B: SessionPickerBackend + ?Sized>(
    runtime: &B,
    request: Request,
    epoch: &std::sync::atomic::AtomicU64,
    tx: std::sync::mpsc::SyncSender<Update>,
) {
    let send = |mut update| {
        loop {
            if epoch.load(std::sync::atomic::Ordering::Relaxed) != request.generation {
                return false;
            }
            match tx.try_send(update) {
                Ok(()) => return true,
                Err(std::sync::mpsc::TrySendError::Full(value)) => {
                    update = value;
                    std::thread::sleep(Duration::from_millis(10));
                }
                Err(std::sync::mpsc::TrySendError::Disconnected(_)) => return false,
            }
        }
    };
    let current = || epoch.load(std::sync::atomic::Ordering::Relaxed) == request.generation;
    if !current() {
        return;
    }
    if !request.ids.is_empty() {
        match runtime.session_message_previews(&request.ids) {
            Ok(previews) if current() => {
                let _ = send(Update::Previews(request.generation, previews));
            }
            Err(_) if current() => {
                let _ = send(Update::PreviewFailed(
                    request.generation,
                    request.ids.clone(),
                ));
            }
            _ => {}
        }
    }
    let Some(query) = request.query else {
        return;
    };
    let mut cursor: Option<SearchCursor> = None;
    while current() {
        match runtime.session_search_page(&query, 20, cursor.as_ref()) {
            Ok((hits, next)) => {
                if !current() {
                    return;
                }
                if !send(Update::Batch(request.generation, hits)) {
                    return;
                }
                if next.is_none() {
                    let _ = send(Update::Finished(request.generation, None));
                    return;
                }
                cursor = next;
                std::thread::yield_now();
            }
            Err(error) => {
                let _ = send(Update::Finished(
                    request.generation,
                    Some(error.to_string()),
                ));
                return;
            }
        }
    }
}

pub struct PickerCoordinator {
    epoch: std::sync::atomic::AtomicU64,
    tx: std::sync::mpsc::SyncSender<Update>,
    rx: std::sync::mpsc::Receiver<Update>,
}

pub(super) struct PickerJob<'scope> {
    handle: Option<std::thread::ScopedJoinHandle<'scope, ()>>,
}

impl PickerJob<'_> {
    pub(super) fn pending(&self) -> bool {
        self.handle.is_some()
    }
}

impl<'scope> PickerJob<'scope> {
    pub(super) fn new() -> Self {
        Self { handle: None }
    }
}

impl Drop for PickerCoordinator {
    fn drop(&mut self) {
        self.invalidate();
    }
}

impl PickerCoordinator {
    pub(super) fn route_pointer(
        &self,
        hit: Option<&crate::view::Hit>,
        stack: &mut crate::dialogs::DialogStack,
        picker: &mut Option<SessionPicker>,
        sessions: &[SessionSummary],
        current: Option<&SessionId>,
    ) -> Option<PointerRoute> {
        match pointer_action(hit)? {
            PointerAction::Open => {
                stack.activate(crate::dialogs::DialogId::Session);
                *picker = Some(self.open(sessions, current));
                Some(PointerRoute::Opened)
            }
            PointerAction::Submit(row) => Some(PointerRoute::Submit(row)),
        }
    }

    pub(super) fn dispatch_edit_key(
        &self,
        top: Option<crate::dialogs::DialogId>,
        picker: Option<&mut SessionPicker>,
        sessions: &[SessionSummary],
        key: KeyEvent,
    ) -> bool {
        top == Some(crate::dialogs::DialogId::Session)
            && picker.is_some_and(|picker| self.edit_key(picker, sessions, key))
    }

    pub(super) fn dispatch_navigation_key(
        &self,
        top: Option<crate::dialogs::DialogId>,
        picker: &mut Option<SessionPicker>,
        sessions: &[SessionSummary],
        selection: PickerSelection<'_>,
        key: KeyCode,
    ) -> bool {
        if top != Some(crate::dialogs::DialogId::Session)
            || picker.is_none()
            || !matches!(
                key,
                KeyCode::Enter | KeyCode::Esc | KeyCode::Up | KeyCode::Down
            )
        {
            return false;
        }
        self.navigation_key(picker, sessions, selection, key);
        true
    }

    pub(super) fn edit_key(
        &self,
        picker: &mut SessionPicker,
        sessions: &[SessionSummary],
        key: KeyEvent,
    ) -> bool {
        let edit = match key.code {
            KeyCode::Char(character)
                if !key
                    .modifiers
                    .intersects(KeyModifiers::CONTROL | KeyModifiers::ALT) =>
            {
                QueryEdit::AppendCharacter(character)
            }
            KeyCode::Backspace => QueryEdit::Backspace,
            _ => return false,
        };
        self.edit_query(picker, sessions, edit);
        true
    }

    pub(super) fn navigation_key(
        &self,
        picker: &mut Option<SessionPicker>,
        sessions: &[SessionSummary],
        selection: PickerSelection<'_>,
        key: KeyCode,
    ) {
        match key {
            KeyCode::Enter => self.submit(picker, sessions, selection, None),
            KeyCode::Esc => {
                self.finish(picker.take(), sessions);
            }
            KeyCode::Up | KeyCode::Down => {
                if let Some(picker) = picker {
                    picker.move_selection(key == KeyCode::Down);
                }
            }
            _ => {}
        }
    }

    pub(super) fn submit(
        &self,
        picker: &mut Option<SessionPicker>,
        sessions: &[SessionSummary],
        selection: PickerSelection<'_>,
        row: Option<usize>,
    ) {
        if let (Some(picker), Some(row)) = (picker.as_mut(), row) {
            picker.selected = row;
        }
        if self.finish_into(picker.take(), sessions, selection.index) {
            *selection.cached = None;
        }
    }

    pub fn new(queue_capacity: usize) -> Self {
        let (tx, rx) = std::sync::mpsc::sync_channel(queue_capacity.max(1));
        Self {
            epoch: std::sync::atomic::AtomicU64::new(0),
            tx,
            rx,
        }
    }

    pub fn next_generation(&self) -> u64 {
        let current = self.epoch.load(std::sync::atomic::Ordering::Relaxed);
        let next = current.wrapping_add(1).max(1);
        self.epoch.store(next, std::sync::atomic::Ordering::Relaxed);
        next
    }

    pub fn open(&self, sessions: &[SessionSummary], current: Option<&SessionId>) -> SessionPicker {
        SessionPicker::new(sessions, current, self.next_generation())
    }

    pub fn finish(
        &self,
        picker: Option<SessionPicker>,
        sessions: &[SessionSummary],
    ) -> Option<usize> {
        self.invalidate();
        picker.and_then(|picker| picker.selected_session_index(sessions))
    }

    pub fn finish_into(
        &self,
        picker: Option<SessionPicker>,
        sessions: &[SessionSummary],
        selected: &mut usize,
    ) -> bool {
        let Some(target) = self.finish(picker, sessions) else {
            return false;
        };
        let changed = *selected != target;
        *selected = target;
        changed
    }

    pub fn edit(&self, picker: &mut SessionPicker, sessions: &[SessionSummary]) {
        picker.edit(sessions, self.next_generation());
    }

    pub fn edit_query(
        &self,
        picker: &mut SessionPicker,
        sessions: &[SessionSummary],
        edit: QueryEdit<'_>,
    ) {
        match edit {
            QueryEdit::Append(text) => picker.append_query(text),
            QueryEdit::AppendCharacter(character) => {
                picker.append_query(&character.to_string());
            }
            QueryEdit::Backspace => picker.backspace_query(),
        }
        self.edit(picker, sessions);
    }

    pub fn paste_query(&self, picker: &mut SessionPicker, sessions: &[SessionSummary], text: &str) {
        let text = text.replace(['\r', '\n'], " ");
        self.edit_query(picker, sessions, QueryEdit::Append(&text));
    }

    pub fn invalidate(&self) {
        self.epoch
            .store(u64::MAX, std::sync::atomic::Ordering::Relaxed);
    }

    pub fn drain(&self) -> impl Iterator<Item = Update> + '_ {
        std::iter::from_fn(|| self.rx.try_recv().ok())
    }

    pub fn spawn<'scope, B: SessionPickerBackend + ?Sized>(
        &'scope self,
        scope: &'scope std::thread::Scope<'scope, '_>,
        backend: &'scope B,
        request: Request,
    ) -> std::thread::ScopedJoinHandle<'scope, ()> {
        let epoch = &self.epoch;
        let tx = self.tx.clone();
        scope.spawn(move || work(backend, request, epoch, tx))
    }
}

pub(super) struct PickerSelection<'a> {
    pub index: &'a mut usize,
    pub cached: &'a mut Option<(SessionId, blora_session::SessionProjection)>,
}

pub(super) enum PointerAction {
    Open,
    Submit(usize),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum PointerRoute {
    Opened,
    Submit(usize),
}

pub(super) fn pointer_action(hit: Option<&crate::view::Hit>) -> Option<PointerAction> {
    match hit {
        Some(crate::view::Hit::SessionPicker) => Some(PointerAction::Open),
        Some(crate::view::Hit::SessionPickerRow(index)) => Some(PointerAction::Submit(*index)),
        _ => None,
    }
}

pub enum QueryEdit<'a> {
    Append(&'a str),
    AppendCharacter(char),
    Backspace,
}

pub(crate) fn poll_picker<'scope, B: SessionPickerBackend + ?Sized>(
    coordinator: &'scope PickerCoordinator,
    scope: &'scope std::thread::Scope<'scope, '_>,
    backend: &'scope B,
    picker: Option<&mut SessionPicker>,
    sessions: &[SessionSummary],
    job_running: bool,
) -> Option<std::thread::ScopedJoinHandle<'scope, ()>> {
    let Some(picker) = picker else {
        coordinator.invalidate();
        return None;
    };
    for update in coordinator.drain() {
        picker.apply(update, sessions);
    }
    picker.refresh(sessions);
    if !job_running && picker.ready() {
        let request = picker.request(sessions);
        Some(coordinator.spawn(scope, backend, request))
    } else {
        None
    }
}

pub(crate) fn poll_picker_job<'scope, B: SessionPickerBackend + ?Sized>(
    coordinator: &'scope PickerCoordinator,
    scope: &'scope std::thread::Scope<'scope, '_>,
    backend: &'scope B,
    picker: Option<&mut SessionPicker>,
    sessions: &[SessionSummary],
    job: &mut PickerJob<'scope>,
) {
    if job
        .handle
        .as_ref()
        .is_some_and(std::thread::ScopedJoinHandle::is_finished)
        && let Some(handle) = job.handle.take()
    {
        let _ = handle.join();
    }
    let Some(picker) = picker else {
        coordinator.invalidate();
        return;
    };
    if let Some(next_job) = poll_picker(
        coordinator,
        scope,
        backend,
        Some(picker),
        sessions,
        job.handle.is_some(),
    ) {
        job.handle = Some(next_job);
    }
}

#[cfg(test)]
mod coordinator_tests {
    use super::*;

    #[test]
    fn session_pointer_action_maps_only_picker_open_and_row_hits() {
        assert!(matches!(
            pointer_action(Some(&crate::view::Hit::SessionPicker)),
            Some(PointerAction::Open)
        ));
        assert!(matches!(
            pointer_action(Some(&crate::view::Hit::SessionPickerRow(4))),
            Some(PointerAction::Submit(4))
        ));
        assert!(pointer_action(Some(&crate::view::Hit::ProviderTarget)).is_none());
    }

    #[test]
    fn coordinator_pointer_route_commits_open_and_returns_row_submission() {
        let coordinator = PickerCoordinator::new(2);
        let sessions = Vec::new();
        let mut stack = crate::dialogs::DialogStack::default();
        let mut picker = None;
        assert_eq!(
            coordinator.route_pointer(
                Some(&crate::view::Hit::SessionPicker),
                &mut stack,
                &mut picker,
                &sessions,
                None,
            ),
            Some(PointerRoute::Opened)
        );
        assert_eq!(stack.top(), Some(crate::dialogs::DialogId::Session));
        assert!(picker.is_some());
        assert_eq!(
            coordinator.route_pointer(
                Some(&crate::view::Hit::SessionPickerRow(3)),
                &mut stack,
                &mut picker,
                &sessions,
                None,
            ),
            Some(PointerRoute::Submit(3))
        );
        assert_eq!(
            coordinator.route_pointer(
                Some(&crate::view::Hit::Notice),
                &mut stack,
                &mut picker,
                &sessions,
                None,
            ),
            None
        );
    }

    #[test]
    fn picker_submit_invalidates_cache_only_when_selection_changes() {
        let coordinator = PickerCoordinator::new(2);
        let sessions: Vec<_> = (0..2)
            .map(|_| SessionSummary {
                id: SessionId::generate(),
                parent_session_id: None,
                title: None,
                workspace_path: "/workspace".to_owned(),
                mode: blora_types::Mode::Code,
                status: blora_types::SessionStatus::Active,
                last_sequence: 2,
                updated_at: chrono::Utc::now(),
                latest_run_status: None,
            })
            .collect();
        let mut index = 0;
        let mut cached = Some((
            sessions[0].id.clone(),
            blora_session::SessionProjection::new(),
        ));
        let mut picker = Some(coordinator.open(&sessions, Some(&sessions[0].id)));
        coordinator.navigation_key(
            &mut picker,
            &sessions,
            PickerSelection {
                index: &mut index,
                cached: &mut cached,
            },
            KeyCode::Enter,
        );
        assert_eq!(index, 0);
        assert!(cached.is_some());
        assert!(picker.is_none());
        picker = Some(coordinator.open(&sessions, Some(&sessions[0].id)));
        let row = picker
            .as_ref()
            .unwrap()
            .rows
            .iter()
            .position(|row| row.id == sessions[1].id)
            .unwrap();
        assert_eq!(
            coordinator.route_pointer(
                Some(&crate::view::Hit::SessionPickerRow(row)),
                &mut crate::dialogs::DialogStack::default(),
                &mut picker,
                &sessions,
                Some(&sessions[0].id),
            ),
            Some(PointerRoute::Submit(row))
        );
        coordinator.submit(
            &mut picker,
            &sessions,
            PickerSelection {
                index: &mut index,
                cached: &mut cached,
            },
            Some(row),
        );
        assert_eq!(index, 1);
        assert!(cached.is_none());
        assert!(picker.is_none());
    }

    #[test]
    fn coordinator_generations_are_monotonic_and_invalidation_cancels_old_work() {
        let coordinator = PickerCoordinator::new(2);
        let first = coordinator.next_generation();
        let second = coordinator.next_generation();
        assert!(second > first);
        coordinator.invalidate();
        assert_eq!(
            coordinator.epoch.load(std::sync::atomic::Ordering::Relaxed),
            u64::MAX
        );
    }

    #[test]
    fn coordinator_open_and_edit_own_picker_generation_lifecycle() {
        let coordinator = PickerCoordinator::new(2);
        let sessions = vec![SessionSummary {
            id: SessionId::generate(),
            parent_session_id: None,
            title: Some("first".to_owned()),
            workspace_path: "/workspace".to_owned(),
            mode: blora_types::Mode::Code,
            status: blora_types::SessionStatus::Active,
            last_sequence: 0,
            updated_at: chrono::Utc::now(),
            latest_run_status: None,
        }];
        let mut picker = coordinator.open(&sessions, None);
        let opened = picker.generation;
        picker.query = "needle".to_owned();
        picker.error = Some("stale".to_owned());
        coordinator.edit(&mut picker, &sessions);
        assert!(picker.generation > opened);
        assert_eq!(picker.query, "needle");
        assert!(picker.error.is_none());
        assert!(picker.searching);
    }

    #[test]
    fn coordinator_finish_resolves_selection_and_invalidates_pending_work() {
        let coordinator = PickerCoordinator::new(2);
        let sessions = vec![SessionSummary {
            id: SessionId::generate(),
            parent_session_id: None,
            title: Some("first".to_owned()),
            workspace_path: "/workspace".to_owned(),
            mode: blora_types::Mode::Code,
            status: blora_types::SessionStatus::Active,
            last_sequence: 0,
            updated_at: chrono::Utc::now(),
            latest_run_status: None,
        }];
        let picker = coordinator.open(&sessions, None);
        let generation = picker.generation;
        let mut selected = 9;
        assert!(coordinator.finish_into(Some(picker), &sessions, &mut selected));
        assert_eq!(selected, 0);
        assert_eq!(
            coordinator.epoch.load(std::sync::atomic::Ordering::Relaxed),
            u64::MAX
        );
        assert!(!coordinator.finish_into(None, &sessions, &mut selected));
        assert_eq!(selected, 0);
        assert_ne!(
            coordinator.epoch.load(std::sync::atomic::Ordering::Relaxed),
            generation
        );
    }

    struct FakeBackend {
        sessions: Vec<SessionSummary>,
    }

    impl SessionPickerBackend for FakeBackend {
        fn session_summaries(&self) -> Result<Vec<SessionSummary>, String> {
            Ok(self.sessions.clone())
        }

        fn session_message_previews(
            &self,
            session_ids: &[SessionId],
        ) -> Result<Vec<(SessionId, u64, Option<String>)>, String> {
            Ok(session_ids
                .iter()
                .cloned()
                .map(|id| (id, 1, Some("coordinator preview".to_owned())))
                .collect())
        }

        fn session_search_page(
            &self,
            _query: &str,
            _limit: usize,
            _cursor: Option<&SearchCursor>,
        ) -> Result<(Vec<blora_storage::SearchMatch>, Option<SearchCursor>), String> {
            Ok((
                vec![blora_storage::SearchMatch {
                    session_id: self.sessions[0].id.to_string(),
                    title: self.sessions[0].title.clone(),
                    kind: "user".to_owned(),
                    at: String::new(),
                    snippet: "needle in message".to_owned(),
                }],
                None,
            ))
        }
    }

    #[test]
    fn coordinator_drives_backend_search_without_owning_ui_state() {
        let backend = FakeBackend {
            sessions: vec![SessionSummary {
                id: SessionId::generate(),
                parent_session_id: None,
                title: Some("coordinator session".to_owned()),
                workspace_path: "/tmp/coordinator".to_owned(),
                mode: blora_types::Mode::Code,
                status: blora_types::SessionStatus::Active,
                updated_at: chrono::Utc::now(),
                last_sequence: 0,
                latest_run_status: None,
            }],
        };
        let coordinator = PickerCoordinator::new(2);
        let generation = coordinator.next_generation();
        let mut picker = SessionPicker::new(&backend.sessions, None, generation);
        picker.edit(&backend.sessions, generation);
        let request = picker.request(&backend.sessions);
        std::thread::scope(|scope| {
            let job = coordinator.spawn(scope, &backend, request);
            job.join().unwrap();
        });
        for update in coordinator.drain() {
            picker.apply(update, &backend.sessions);
        }
        assert_eq!(picker.rows.len(), 1);
        assert_eq!(
            picker.previews[backend.sessions[0].id.as_str()].1,
            "coordinator preview"
        );
    }

    #[test]
    fn poll_picker_invalidates_closed_picker_and_starts_ready_work_once() {
        let backend = FakeBackend {
            sessions: vec![SessionSummary {
                id: SessionId::generate(),
                parent_session_id: None,
                title: Some("poll session".to_owned()),
                workspace_path: "/tmp/poll-picker".to_owned(),
                mode: blora_types::Mode::Code,
                status: blora_types::SessionStatus::Active,
                updated_at: chrono::Utc::now(),
                last_sequence: 0,
                latest_run_status: None,
            }],
        };
        let coordinator = PickerCoordinator::new(8);
        std::thread::scope(|scope| {
            let no_picker_job = poll_picker(
                &coordinator,
                scope,
                &backend,
                None,
                &backend.sessions,
                false,
            );
            assert!(no_picker_job.is_none());
            assert_eq!(
                coordinator.epoch.load(std::sync::atomic::Ordering::Relaxed),
                u64::MAX
            );

            let generation = coordinator.next_generation();
            let mut picker = SessionPicker::new(&backend.sessions, None, generation);
            picker.edit(&backend.sessions, generation);
            picker.pending_at = Some(Instant::now() - Duration::from_millis(1));
            let mut job = poll_picker(
                &coordinator,
                scope,
                &backend,
                Some(&mut picker),
                &backend.sessions,
                false,
            );
            assert!(job.is_some());
            assert!(picker.search_requested);
            let next_job = poll_picker(
                &coordinator,
                scope,
                &backend,
                Some(&mut picker),
                &backend.sessions,
                job.is_some(),
            );
            assert!(next_job.is_none());
            assert!(job.is_some());
            job.take().unwrap().join().unwrap();
            for update in coordinator.drain() {
                picker.apply(update, &backend.sessions);
            }
            assert_eq!(picker.rows.len(), 2);
            assert!(picker.rows.iter().any(|row| row.content.is_some()));
        });
    }

    #[test]
    fn poll_picker_job_owns_join_and_drains_completed_updates() {
        let backend = FakeBackend {
            sessions: vec![SessionSummary {
                id: SessionId::generate(),
                parent_session_id: None,
                title: Some("managed picker".to_owned()),
                workspace_path: "/tmp/managed-picker".to_owned(),
                mode: blora_types::Mode::Code,
                status: blora_types::SessionStatus::Active,
                updated_at: chrono::Utc::now(),
                last_sequence: 1,
                latest_run_status: None,
            }],
        };
        let coordinator = PickerCoordinator::new(8);
        let generation = coordinator.next_generation();
        let mut picker = SessionPicker::new(&backend.sessions, None, generation);
        picker.query = "needle".to_owned();
        picker.edit(&backend.sessions, generation);
        picker.pending_at = Some(Instant::now() - Duration::from_millis(1));
        std::thread::scope(|scope| {
            let mut job = PickerJob::new();
            poll_picker_job(
                &coordinator,
                scope,
                &backend,
                Some(&mut picker),
                &backend.sessions,
                &mut job,
            );
            assert!(job.pending());
            while !job.handle.as_ref().unwrap().is_finished() {
                std::thread::yield_now();
            }
            poll_picker_job(
                &coordinator,
                scope,
                &backend,
                Some(&mut picker),
                &backend.sessions,
                &mut job,
            );
            assert!(!picker.searching);
            assert_eq!(picker.rows[0].content.as_deref(), Some("needle in message"));
            assert!(
                !job.pending()
                    || job
                        .handle
                        .as_ref()
                        .is_some_and(|handle| !handle.is_finished())
            );
        });
    }
}
