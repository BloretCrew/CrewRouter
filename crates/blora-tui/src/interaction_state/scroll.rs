use crossterm::event::KeyCode;
use std::time::{Duration, Instant};

pub const SCROLL_ANIMATION_DURATION: Duration = Duration::from_millis(220);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ScrollAction {
    Nudge(isize),
    JumpToTop,
    JumpToBottom,
}

pub fn key_action(key: KeyCode) -> Option<ScrollAction> {
    match key {
        KeyCode::PageUp => Some(ScrollAction::Nudge(8)),
        KeyCode::PageDown => Some(ScrollAction::Nudge(-8)),
        KeyCode::Home => Some(ScrollAction::JumpToTop),
        KeyCode::End => Some(ScrollAction::JumpToBottom),
        _ => None,
    }
}

#[derive(Default)]
pub struct ScrollAnimation {
    from: usize,
    pub to: usize,
    started: Option<Instant>,
}

impl ScrollAnimation {
    pub fn apply(&mut self, current: usize, action: ScrollAction, now: Instant) -> usize {
        let target = match action {
            ScrollAction::Nudge(delta) => current.saturating_add_signed(delta),
            ScrollAction::JumpToTop => usize::MAX / 4,
            ScrollAction::JumpToBottom => 0,
        };
        self.set_target(current, target, now);
        target
    }

    pub fn set_target(&mut self, current: usize, target: usize, now: Instant) {
        self.from = self.value(current, now);
        self.to = target;
        self.started = Some(now);
    }

    pub fn value(&self, fallback: usize, now: Instant) -> usize {
        let Some(started) = self.started else {
            return fallback;
        };
        let t = (now.saturating_duration_since(started).as_secs_f64()
            / SCROLL_ANIMATION_DURATION.as_secs_f64())
        .clamp(0.0, 1.0);
        let eased = 1.0 - (1.0 - t).powi(4);
        (self.from as f64 + (self.to as f64 - self.from as f64) * eased)
            .round()
            .max(0.0) as usize
    }

    pub fn active(&self, now: Instant) -> bool {
        self.started.is_some_and(|started| {
            now.saturating_duration_since(started) < SCROLL_ANIMATION_DURATION
                && self.from != self.to
        })
    }
}

#[cfg(test)]
mod tests {
    use super::{SCROLL_ANIMATION_DURATION, ScrollAction, ScrollAnimation, key_action};
    use crossterm::event::KeyCode;
    use std::time::{Duration, Instant};

    #[test]
    fn scroll_interpolates_and_finishes_at_target() {
        let start = Instant::now();
        let mut animation = ScrollAnimation::default();
        animation.set_target(0, 12, start);
        assert_eq!(animation.value(12, start), 0);
        assert!(animation.value(12, start + SCROLL_ANIMATION_DURATION / 2) > 0);
        assert_eq!(animation.value(12, start + SCROLL_ANIMATION_DURATION), 12);
        assert!(!animation.active(start + SCROLL_ANIMATION_DURATION));
    }

    #[test]
    fn retarget_starts_from_current_interpolated_position() {
        let start = Instant::now();
        let mut animation = ScrollAnimation::default();
        animation.set_target(0, 12, start);
        let mid = start + SCROLL_ANIMATION_DURATION / 2;
        let current = animation.value(12, mid);
        animation.set_target(current, 0, mid);
        assert_eq!(animation.value(0, mid), current);
        assert!(animation.value(0, mid + Duration::from_millis(30)) < current);
    }

    #[test]
    fn nudge_saturates_and_jump_preserves_home_end_targets() {
        let now = Instant::now();
        let mut animation = ScrollAnimation::default();
        assert_eq!(
            animation.apply(usize::MAX - 2, ScrollAction::Nudge(8), now),
            usize::MAX
        );
        assert_eq!(animation.apply(2, ScrollAction::Nudge(-8), now), 0);
        assert_eq!(
            animation.apply(10, ScrollAction::JumpToTop, now),
            usize::MAX / 4
        );
        assert_eq!(animation.apply(10, ScrollAction::JumpToBottom, now), 0);
    }

    #[test]
    fn scroll_actions_update_animation_targets() {
        let now = Instant::now();
        let mut animation = ScrollAnimation::default();
        assert_eq!(animation.apply(5, ScrollAction::Nudge(3), now), 8);
        assert_eq!(animation.to, 8);
        assert_eq!(
            animation.apply(10, ScrollAction::JumpToTop, now),
            usize::MAX / 4
        );
        assert_eq!(animation.apply(10, ScrollAction::JumpToBottom, now), 0);
    }

    #[test]
    fn transcript_scroll_keys_map_to_owner_actions() {
        assert_eq!(key_action(KeyCode::PageUp), Some(ScrollAction::Nudge(8)));
        assert_eq!(key_action(KeyCode::PageDown), Some(ScrollAction::Nudge(-8)));
        assert_eq!(key_action(KeyCode::Home), Some(ScrollAction::JumpToTop));
        assert_eq!(key_action(KeyCode::End), Some(ScrollAction::JumpToBottom));
        assert_eq!(key_action(KeyCode::Up), None);
    }
}
