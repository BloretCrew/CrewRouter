use std::time::{Duration, Instant};

#[derive(Default)]
pub(super) struct TransitionState {
    page_started: std::cell::Cell<Option<Instant>>,
    editor_started: std::cell::Cell<Option<Instant>>,
    editor_from: std::cell::Cell<f64>,
    editor_progress: std::cell::Cell<f64>,
}

impl TransitionState {
    pub(super) fn start_page(&self, reduce_motion: bool, now: Instant) {
        if !reduce_motion {
            self.page_started.set(Some(now));
        }
    }

    pub(super) fn page_started(&self) -> Option<Instant> {
        self.page_started.get()
    }

    pub(super) fn editor_active(&self) -> bool {
        self.editor_started.get().is_some()
    }

    pub(super) fn clear_page(&self) {
        self.page_started.set(None);
    }

    pub(super) fn editor_started(&self) -> Option<Instant> {
        self.editor_started.get()
    }

    pub(super) fn editor_value(&self, reduce_motion: bool, focused: bool, now: Instant) -> f64 {
        editor_value(
            reduce_motion,
            focused,
            self.editor_started(),
            self.editor_from.get(),
            now,
        )
    }

    pub(super) fn toggle_editor(&self, reduce_motion: bool, focused: &mut bool, now: Instant) {
        self.editor_from
            .set(self.editor_value(reduce_motion, *focused, now));
        *focused = !*focused;
        self.editor_started.set((!reduce_motion).then_some(now));
    }

    pub(super) fn set_editor_progress(&self, progress: f64) {
        self.editor_progress.set(progress);
    }

    pub(super) fn finish_editor_if_due(&self, now: Instant) {
        if self
            .editor_started()
            .is_some_and(|start| now.saturating_duration_since(start) >= EDITOR_TRANSITION_DURATION)
        {
            self.editor_started.set(None);
        }
    }
}

pub(super) const EDITOR_TRANSITION_DURATION: Duration = Duration::from_millis(240);
pub(super) const PAGE_TRANSITION_DURATION: Duration = Duration::from_millis(180);

pub(super) fn editor_value(
    reduce_motion: bool,
    focused: bool,
    started: Option<Instant>,
    from: f64,
    now: Instant,
) -> f64 {
    if reduce_motion {
        return f64::from(focused);
    }
    let Some(started) = started else {
        return f64::from(focused);
    };
    let t = (now.saturating_duration_since(started).as_secs_f64()
        / EDITOR_TRANSITION_DURATION.as_secs_f64())
    .clamp(0.0, 1.0);
    let eased = t * t * t * (t * (t * 6.0 - 15.0) + 10.0);
    let to = f64::from(focused);
    from + (to - from) * eased
}

pub(super) fn page_dim(reduce_motion: bool, started: Instant, now: Instant) -> Option<f64> {
    if reduce_motion {
        return None;
    }
    let t = (now.saturating_duration_since(started).as_secs_f64()
        / PAGE_TRANSITION_DURATION.as_secs_f64())
    .clamp(0.0, 1.0);
    let eased = t * t * t * (t * (t * 6.0 - 15.0) + 10.0);
    (t < 1.0).then_some((1.0 - eased) * 0.55)
}

#[cfg(test)]
mod tests {
    use super::{
        EDITOR_TRANSITION_DURATION, PAGE_TRANSITION_DURATION, TransitionState, editor_value,
        page_dim,
    };
    use std::time::Instant;

    #[test]
    fn editor_transition_respects_reduced_motion_and_interpolates() {
        let start = Instant::now();
        assert_eq!(editor_value(true, true, Some(start), 0.0, start), 1.0);
        assert_eq!(editor_value(false, true, None, 0.0, start), 1.0);
        assert_eq!(editor_value(false, true, Some(start), 0.0, start), 0.0);
        assert_eq!(
            editor_value(
                false,
                true,
                Some(start),
                0.0,
                start + EDITOR_TRANSITION_DURATION
            ),
            1.0
        );
    }

    #[test]
    fn page_dim_expires_and_obeys_reduced_motion() {
        let start = Instant::now();
        assert_eq!(page_dim(true, start, start), None);
        assert_eq!(page_dim(false, start, start), Some(0.55));
        assert_eq!(
            page_dim(false, start, start + PAGE_TRANSITION_DURATION),
            None
        );
    }

    #[test]
    fn transition_state_retargets_editor_and_expires_both_animations() {
        let start = Instant::now();
        let state = TransitionState::default();
        let mut focused = false;
        state.toggle_editor(false, &mut focused, start);
        assert!(focused);
        assert_eq!(state.editor_value(false, focused, start), 0.0);
        let mid = start + EDITOR_TRANSITION_DURATION / 2;
        let current = state.editor_value(false, focused, mid);
        state.toggle_editor(false, &mut focused, mid);
        assert!(!focused);
        assert_eq!(state.editor_value(false, focused, mid), current);
        state.finish_editor_if_due(mid + EDITOR_TRANSITION_DURATION);
        assert!(!state.editor_active());

        state.start_page(false, start);
        assert_eq!(state.page_started(), Some(start));
        state.start_page(true, mid);
        assert_eq!(state.page_started(), Some(start));
        state.clear_page();
        assert_eq!(state.page_started(), None);
        state.toggle_editor(true, &mut focused, mid);
        assert_eq!(state.editor_started(), None);
        assert_eq!(state.editor_value(true, focused, mid), 1.0);
    }
}
