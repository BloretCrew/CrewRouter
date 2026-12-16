use ratatui::layout::{Constraint, Flex, Layout, Rect};
use unicode_width::{UnicodeWidthChar, UnicodeWidthStr};

const PAD: u16 = 2;

pub(super) fn inset(area: Rect) -> Rect {
    let pad = if area.width >= 60 {
        PAD
    } else {
        area.width.min(2) / 2
    };
    Rect {
        x: area.x.saturating_add(pad),
        y: area.y,
        width: area.width.saturating_sub(pad.saturating_mul(2)),
        height: area.height,
    }
}

pub(crate) fn dialog_outer(
    area: Rect,
    compact_width: u16,
    compact_height: u16,
    fullscreen: bool,
    minimized: bool,
) -> Option<Rect> {
    if area.width < 20 || area.height < 3 {
        return None;
    }
    let max_h = if area.height >= 20 {
        area.height.saturating_sub(4)
    } else {
        area.height.saturating_sub(2)
    };
    let max_w = if area.width >= 60 {
        area.width.saturating_sub(6)
    } else {
        area.width.saturating_sub(4)
    };
    let height = if minimized {
        3.min(area.height)
    } else if fullscreen {
        area.height.saturating_sub(2).max(5).min(area.height)
    } else {
        compact_height.min(max_h).max(5)
    };
    let width = if fullscreen {
        area.width.saturating_sub(2).max(20).min(area.width)
    } else {
        compact_width.clamp(24, max_w.max(24))
    };
    let [_, frame_x, _] = Layout::horizontal([
        Constraint::Min(0),
        Constraint::Length(width.min(area.width)),
        Constraint::Min(0),
    ])
    .flex(Flex::Center)
    .areas(area);
    let [_, frame_y, _] = Layout::vertical([
        Constraint::Min(0),
        Constraint::Length(height.min(area.height)),
        Constraint::Min(0),
    ])
    .flex(Flex::Center)
    .areas(frame_x);
    Some(frame_y)
}

pub(super) fn ellipsize(text: &str, max: usize) -> String {
    if max == 0 {
        return String::new();
    }
    if text.width() <= max {
        return text.to_owned();
    }
    if max <= 1 {
        return "…".to_owned();
    }
    let mut acc = 0usize;
    let mut out = String::new();
    for ch in text.chars() {
        let width = ch.width().unwrap_or(0);
        if acc + width + 1 > max {
            break;
        }
        out.push(ch);
        acc += width;
    }
    out.push('…');
    out
}

pub(super) fn pad_right(text: &str, width: usize) -> String {
    let text_width = text.width();
    if text_width >= width {
        ellipsize(text, width)
    } else {
        format!("{text}{}", " ".repeat(width - text_width))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dialog_geometry_stays_inside_small_and_large_areas() {
        for (width, height) in [(20, 3), (24, 5), (80, 24), (140, 40)] {
            let area = Rect::new(3, 2, width, height);
            for minimized in [false, true] {
                let frame = dialog_outer(area, 72, 17, false, minimized).unwrap();
                assert!(frame.x >= area.x && frame.y >= area.y);
                assert!(frame.right() <= area.right() && frame.bottom() <= area.bottom());
                assert!(frame.width <= area.width);
                assert!(frame.height <= area.height);
            }
        }
        assert!(dialog_outer(Rect::new(0, 0, 19, 10), 72, 17, false, false).is_none());
        assert!(dialog_outer(Rect::new(0, 0, 40, 2), 72, 17, false, false).is_none());
    }

    #[test]
    fn text_geometry_uses_terminal_cell_width() {
        assert_eq!(ellipsize("hello", 5), "hello");
        assert_eq!(ellipsize("你好世界", 5), "你好…");
        assert_eq!(ellipsize("hello", 1), "…");
        assert_eq!(pad_right("你", 4), "你  ");
        assert_eq!(pad_right("abcdef", 4), "abc…");
        assert_eq!(inset(Rect::new(0, 0, 80, 10)).width, 76);
    }
}
