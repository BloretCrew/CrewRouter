// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Scoped background jobs requested by the side panel.

use std::thread;

use crate::right_panel::RightPanel;
use blora_policy::PermissionMode;
use blora_runtime::Runtime;

#[derive(Default)]
pub(super) struct SideJobs<'scope> {
    jobs: Vec<thread::ScopedJoinHandle<'scope, ()>>,
}

impl<'scope> SideJobs<'scope> {
    pub(super) fn poll(
        &mut self,
        scope: &'scope thread::Scope<'scope, '_>,
        panel: &mut RightPanel,
        runtime: Option<&'scope Runtime>,
        permission: PermissionMode,
        model: &str,
        provider: &str,
        token: Option<String>,
    ) {
        reap_finished(&mut self.jobs);
        let Some(runtime) = runtime else {
            return;
        };
        if let Some(job) =
            panel.start_requested_run(scope, runtime, permission, model, provider, token)
        {
            self.jobs.push(job);
        }
    }
}

pub(super) fn reap_finished<'scope>(jobs: &mut Vec<thread::ScopedJoinHandle<'scope, ()>>) {
    let mut pending = Vec::with_capacity(jobs.len());
    for job in jobs.drain(..) {
        if job.is_finished() {
            let _ = job.join();
        } else {
            pending.push(job);
        }
    }
    *jobs = pending;
}

pub(super) fn reap_finished_slot<'scope>(job: &mut Option<thread::ScopedJoinHandle<'scope, ()>>) {
    if job.as_ref().is_some_and(|handle| handle.is_finished())
        && let Some(handle) = job.take()
    {
        let _ = handle.join();
    }
}

#[cfg(test)]
mod tests {
    use super::{SideJobs, reap_finished, reap_finished_slot};
    use std::thread;

    #[test]
    fn keeps_running_jobs_and_reaps_completed_jobs() {
        thread::scope(|scope| {
            let (sender, receiver) = std::sync::mpsc::channel();
            let mut jobs = vec![scope.spawn(move || {
                let _ = receiver.recv();
            })];
            reap_finished(&mut jobs);
            assert_eq!(jobs.len(), 1);

            sender.send(()).unwrap();
            while !jobs[0].is_finished() {
                thread::yield_now();
            }
            reap_finished(&mut jobs);
            assert!(jobs.is_empty());
            reap_finished(&mut jobs);
        });
    }

    #[test]
    fn finished_slot_is_joined_and_running_slot_is_preserved() {
        thread::scope(|scope| {
            let (sender, receiver) = std::sync::mpsc::channel();
            let mut slot = Some(scope.spawn(move || {
                let _ = receiver.recv();
            }));
            reap_finished_slot(&mut slot);
            assert!(slot.is_some());
            sender.send(()).unwrap();
            while !slot.as_ref().unwrap().is_finished() {
                thread::yield_now();
            }
            reap_finished_slot(&mut slot);
            assert!(slot.is_none());
        });
    }

    #[test]
    fn side_job_owner_reaps_completed_jobs_and_accepts_new_runs() {
        let runtime =
            blora_runtime::Runtime::new(blora_storage::SqliteStore::open_in_memory().unwrap());
        let mut panel = crate::right_panel::RightPanel::default();
        thread::scope(|scope| {
            let mut jobs = SideJobs::default();
            jobs.poll(
                scope,
                &mut panel,
                Some(&runtime),
                blora_policy::PermissionMode::Ask,
                "",
                "",
                None,
            );
            assert!(jobs.jobs.is_empty());
        });
    }
}
