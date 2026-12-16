// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use blora_types::CancelToken;
use std::thread;

pub(super) fn join_finished<'scope>(
    job: &mut Option<thread::ScopedJoinHandle<'scope, blora_types::Result<blora_types::RunId>>>,
) -> Option<String> {
    let handle = job.take_if(|handle| handle.is_finished())?;
    Some(match handle.join() {
        Ok(Ok(_)) => "done".to_owned(),
        Ok(Err(error)) => error.to_string(),
        Err(_) => "run thread panicked".to_owned(),
    })
}

pub(super) fn apply_finished<'scope>(
    job: &mut Option<thread::ScopedJoinHandle<'scope, blora_types::Result<blora_types::RunId>>>,
    cancel: &mut CancelToken,
) -> Option<String> {
    let status = join_finished(job)?;
    *cancel = CancelToken::new();
    Some(status)
}

pub(super) fn finish_into<'scope>(
    job: &mut Option<thread::ScopedJoinHandle<'scope, blora_types::Result<blora_types::RunId>>>,
    cancel: &mut CancelToken,
    status: &mut String,
) -> bool {
    let Some(completion_status) = apply_finished(job, cancel) else {
        return false;
    };
    *status = completion_status;
    true
}

#[cfg(test)]
mod tests {
    use super::{apply_finished, finish_into, join_finished};
    use blora_types::CancelToken;
    use std::thread;

    #[test]
    fn joins_completed_result_and_keeps_running_job() {
        thread::scope(|scope| {
            let (sender, receiver) = std::sync::mpsc::channel();
            let mut job = Some(scope.spawn(move || {
                let _ = receiver.recv();
                Ok(blora_types::RunId::generate())
            }));
            assert_eq!(join_finished(&mut job), None);
            assert!(job.is_some());
            sender.send(()).unwrap();
            while !job.as_ref().unwrap().is_finished() {
                thread::yield_now();
            }
            assert_eq!(join_finished(&mut job).as_deref(), Some("done"));
            assert!(job.is_none());
        });
    }

    #[test]
    fn converts_run_errors_and_panics_to_status_messages() {
        thread::scope(|scope| {
            let mut failed =
                Some(scope.spawn(|| Err(blora_types::BloraError::Other("failed run".to_owned()))));
            while !failed.as_ref().unwrap().is_finished() {
                thread::yield_now();
            }
            assert_eq!(join_finished(&mut failed).as_deref(), Some("failed run"));

            let mut panic = Some(
                scope.spawn(|| -> blora_types::Result<blora_types::RunId> { panic!("run panic") }),
            );
            while !panic.as_ref().unwrap().is_finished() {
                thread::yield_now();
            }
            assert_eq!(
                join_finished(&mut panic).as_deref(),
                Some("run thread panicked")
            );
        });
    }

    #[test]
    fn resets_cancel_token_only_after_run_completion() {
        thread::scope(|scope| {
            let (sender, receiver) = std::sync::mpsc::channel();
            let mut job = Some(scope.spawn(move || {
                let _ = receiver.recv();
                Ok(blora_types::RunId::generate())
            }));
            let mut cancel = CancelToken::new();
            cancel.cancel();
            assert!(apply_finished(&mut job, &mut cancel).is_none());
            assert!(cancel.is_cancelled());
            sender.send(()).unwrap();
            while !job.as_ref().unwrap().is_finished() {
                thread::yield_now();
            }
            assert_eq!(
                apply_finished(&mut job, &mut cancel).as_deref(),
                Some("done")
            );
            assert!(!cancel.is_cancelled());
        });
    }

    #[test]
    fn finish_into_commits_worker_status_only_after_completion() {
        thread::scope(|scope| {
            let mut status = "running".to_owned();
            let mut cancel = CancelToken::new();
            let mut job =
                Some(scope.spawn(|| Err(blora_types::BloraError::Other("failed".to_owned()))));
            while !job.as_ref().unwrap().is_finished() {
                thread::yield_now();
            }
            assert!(finish_into(&mut job, &mut cancel, &mut status));
            assert_eq!(status, "failed");
            assert!(job.is_none());
        });
    }
}
