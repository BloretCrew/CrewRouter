// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use super::DaemonClient;
use super::recovery::{EventFeed, RecoveryState};
use super::requests::apply_lease_renewal_transition;
use super::run_monitor::RunMonitor;
use super::sessions::SessionList;
use super::state::{LeaseRenewal, renew_lease_if_due};
use std::time::{Duration, Instant};

const REATTACH_RETRY: Duration = Duration::from_secs(2);

/// Re-attach to `session_id` after the previous lease was lost (daemon
/// restart, suspend). Retries are throttled so a downed daemon is not
/// hammered by the UI thread.
fn try_reattach(
    client: &DaemonClient,
    lease: &mut Option<(String, super::ClientLease, Instant)>,
    pending_attach: &mut Option<String>,
    reattach_after: &mut Instant,
    now: Instant,
) -> bool {
    let Some(session_id) = pending_attach.clone() else {
        return false;
    };
    if now < *reattach_after {
        return false;
    }
    match client.connect_session(&session_id) {
        Ok(next) => {
            *lease = Some((session_id, next, now));
            *pending_attach = None;
            true
        }
        Err(_) => {
            *reattach_after = now + REATTACH_RETRY;
            false
        }
    }
}

#[allow(clippy::too_many_arguments)]
pub(super) fn tick(
    client: &DaemonClient,
    lease: &mut Option<(String, super::ClientLease, Instant)>,
    pending_attach: &mut Option<String>,
    reattach_after: &mut Instant,
    event_feed: &mut EventFeed,
    run_monitor: &mut RunMonitor,
    recovery: &mut RecoveryState,
    sessions: &mut SessionList,
    message: &mut String,
    redraw: &mut bool,
    now: Instant,
    width: usize,
) {
    let leased_session = lease.as_ref().map(|(session_id, _, _)| session_id.clone());
    let renewal = renew_lease_if_due(client, lease, now);
    if let Some(LeaseRenewal::Expired(notice)) = renewal.as_ref() {
        // Leases live in daemon memory, so a restart or a long suspend loses
        // them. Re-attach silently and keep the canonical history cursor: it
        // belongs to the session, not the lease, so the transcript resumes
        // from the last delivered sequence once the daemon is back. If the
        // daemon is still down, keep retrying on a timer instead of asking
        // the user to reselect the session.
        if let Some(session_id) = leased_session {
            *pending_attach = Some(session_id);
        }
        if try_reattach(client, lease, pending_attach, reattach_after, now) {
            *message = "daemon 连接已恢复，已自动重新附着".to_owned();
        } else {
            *message = format!("daemon 连接中断（{notice}），正在自动重新附着…");
        }
        *redraw = true;
    } else if renewal.is_some() {
        apply_lease_renewal_transition(LeaseRenewal::Renewed, event_feed, message, redraw);
    } else if lease.is_none() && try_reattach(client, lease, pending_attach, reattach_after, now) {
        *message = "daemon 连接已恢复，已自动重新附着".to_owned();
        *redraw = true;
    }

    let feed_update = event_feed.sync(client, message);
    EventFeed::apply_update(feed_update, message, redraw);

    let session_id = lease.as_ref().map(|(session_id, _, _)| session_id.as_str());
    let monitor_update = run_monitor.update(client, recovery, now, session_id, width);
    sessions.apply_monitor_transition(monitor_update, &mut event_feed.lines, message, redraw);
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;

    const HEALTH: &str = r#"{"service":"blora-daemon","protocol_version":1,"status":"ready","capabilities":["sessions.read","sessions.create","sessions.search","sessions.previews","events.history","clients.lease","runs.recovery_checklist"]}"#;

    fn read_request(stream: &mut std::net::TcpStream) -> String {
        let mut bytes = Vec::new();
        while !bytes.ends_with(b"\r\n\r\n") {
            let mut byte = [0u8; 1];
            stream.read_exact(&mut byte).unwrap();
            bytes.push(byte[0]);
        }
        let headers = String::from_utf8_lossy(&bytes).into_owned();
        let content_length = headers
            .lines()
            .find_map(|line| {
                let (name, value) = line.split_once(':')?;
                name.eq_ignore_ascii_case("content-length")
                    .then(|| value.trim().parse::<usize>().ok())
                    .flatten()
            })
            .unwrap_or(0);
        // Drain the body: closing with unread input can reset the connection
        // before the client reads the response.
        let body_start = bytes.len();
        bytes.resize(body_start + content_length, 0);
        stream.read_exact(&mut bytes[body_start..]).unwrap();
        String::from_utf8_lossy(&bytes).into_owned()
    }

    fn respond(stream: &mut std::net::TcpStream, status: &str, body: &str) {
        write!(
            stream,
            "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        )
        .unwrap();
    }

    #[test]
    fn lost_lease_reaattaches_and_throttles_failed_retries() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let endpoint = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let request = read_request(&mut stream);
            assert!(request.starts_with("GET /health HTTP/1.1"), "{request}");
            respond(&mut stream, "200 OK", HEALTH);

            let (mut stream, _) = listener.accept().unwrap();
            let request = read_request(&mut stream);
            assert!(
                request.starts_with("POST /api/sessions/ses_x/clients HTTP/1.1"),
                "{request}"
            );
            respond(
                &mut stream,
                "200 OK",
                r#"{"client_id":"client-new","lease_seconds":30}"#,
            );
        });
        let client = DaemonClient::connect_with_token(endpoint, None).unwrap();

        let now = Instant::now();
        let mut lease = None;
        let mut pending = Some("ses_x".to_owned());
        let mut reattach_after = now;
        assert!(try_reattach(
            &client,
            &mut lease,
            &mut pending,
            &mut reattach_after,
            now
        ));
        let (session_id, restored, _) = lease.as_ref().expect("reattached lease");
        assert_eq!(session_id, "ses_x");
        assert_eq!(restored.client_id, "client-new");
        assert!(pending.is_none());

        // A failed attempt must back off instead of hammering the UI thread.
        let mut pending = Some("ses_x".to_owned());
        let mut reattach_after = now + REATTACH_RETRY;
        assert!(!try_reattach(
            &client,
            &mut lease,
            &mut pending,
            &mut reattach_after,
            now
        ));
        assert!(pending.is_some());
        server.join().unwrap();
    }
}
