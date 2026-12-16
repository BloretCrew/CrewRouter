// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use super::*;

pub(in crate::view) fn render_passport_dialog(
    frame: &mut Frame<'_>,
    area: Rect,
    dialog: &PassportDialog,
    pointer: Option<(u16, u16)>,
    theme: &Theme,
) -> HitMap {
    let mut hits = HitMap::default();
    const DIALOG_HEIGHT: u16 = 8;
    const MIN_WIDTH: u16 = 46;
    if area.width < 20 || area.height < DIALOG_HEIGHT {
        return hits;
    }
    let uri_width = dialog.verification_uri.width() as u16;
    let dialog_width = (uri_width + 8).clamp(MIN_WIDTH, area.width.saturating_sub(4));
    let Some(frame_y) = dialog_outer(area, dialog_width, DIALOG_HEIGHT, false, false) else {
        return hits;
    };
    let inner = paint_dialog_frame(
        frame,
        frame_y,
        &i18n::tr("dialog.passport_login", "Bloret PassPort 登录"),
        pointer,
        theme,
        &mut hits,
    );

    let rows: [Rect; 5] = split_dialog_rows(inner, DIALOG_HEIGHT - 2);
    let wrap_width = inner.width.saturating_sub(2) as usize;
    let instructions = wrap_text(
        &i18n::tr(
            "passport.instructions",
            "在浏览器打开下面的链接并输入设备码，授权后这里会自动登录。",
        ),
        wrap_width,
    );
    let mut instruction_lines: Vec<Line> = instructions
        .into_iter()
        .map(|line| Line::from(Span::styled(line, theme.mute())))
        .collect();
    instruction_lines.resize(rows[1].height as usize, Line::default());
    frame.render_widget(
        Paragraph::new(instruction_lines).style(theme.base()),
        rows[1],
    );

    frame.render_widget(
        Paragraph::new(Line::from(Span::styled(
            ellipsize(&dialog.user_code, rows[2].width.saturating_sub(2) as usize),
            theme.rose_bold(),
        )))
        .style(theme.base()),
        rows[2],
    );

    frame.render_widget(
        Paragraph::new(Line::from(Span::styled(
            ellipsize(&dialog.verification_uri, rows[3].width as usize),
            theme.mute(),
        )))
        .style(theme.base()),
        rows[3],
    );

    let waiting = if dialog.opened_browser {
        i18n::tr("passport.browser_opened", "已打开浏览器")
    } else {
        i18n::tr("passport.waiting", "等待授权")
    };
    let hint = Line::from(vec![
        Span::styled("Esc", theme.fg(theme.text)),
        Span::styled(
            i18n::tr("passport.hide_hint", " 隐藏对话框 · "),
            theme.mute(),
        ),
        Span::styled(waiting.to_owned(), theme.mute()),
    ]);
    frame.render_widget(Paragraph::new(hint).style(theme.base()), rows[4]);
    hits
}
