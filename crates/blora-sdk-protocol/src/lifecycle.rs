// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Run and subscription shutdown lifecycle for the protocol server.

use super::*;
use std::time::{Duration, Instant};

impl Server {
    pub(super) fn cancel_all(&self) {
        self.runs.cancel_all();
    }

    pub(super) fn stop_subscriptions(&self) {
        let subscriptions = self
            .subscriptions
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        for subscription in subscriptions.values() {
            subscription
                .stop
                .store(true, std::sync::atomic::Ordering::SeqCst);
        }
    }

    pub(super) fn cleanup(&mut self, timeout: Duration) -> std::result::Result<(), String> {
        self.cancel_all();
        self.stop_subscriptions();
        let started = Instant::now();
        loop {
            let active = self.runs.has_active();
            if !active {
                if let Some(agent) = &self.agent {
                    agent
                        .shutdown_timeout(timeout.saturating_sub(started.elapsed()))
                        .map_err(|error| error.to_string())?;
                }
                return Ok(());
            }
            if started.elapsed() >= timeout {
                return Err("active run shutdown timed out".to_owned());
            }
            std::thread::sleep(Duration::from_millis(10));
        }
    }
}
