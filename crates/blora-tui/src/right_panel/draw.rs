use super::*;

pub(super) fn render(
    panel: &RightPanel,
    frame: &mut Frame<'_>,
    model: &FrameModel<'_>,
    canvas: Rect,
) {
    let theme = Theme::current();
    let mut hits = panel.hits.borrow_mut();
    hits.clear();
    panel.controls.borrow_mut().clear();
    let restore = Rect::new(canvas.right().saturating_sub(4), canvas.y, 4, 1);
    if panel.area.get().is_none() {
        panel.clear_text_area();
        let hovered = layout::hovered(restore, model.pointer);
        let style = if hovered {
            theme.fg(theme.text).bg(theme.bg_select)
        } else {
            theme.fg(theme.text_dim)
        };
        frame.render_widget(Paragraph::new("[◧]").style(style), restore);
        hits.push((restore, Action::Restore));
        return;
    }
    let area = panel.area.get().unwrap();
    if area.is_empty() {
        panel.clear_text_area();
        return;
    }
    let full_editor = false;
    let editor_area = area;
    if full_editor {
        frame.render_widget(Block::default().style(theme.base()), editor_area);
    } else {
        frame.render_widget(
            Block::default()
                .borders(ratatui::widgets::Borders::LEFT)
                .border_style(theme.fg(theme.hairline))
                .style(theme.base()),
            editor_area,
        );
    }
    let mobile = panel.mobile_drawer.get();
    let inner = if full_editor || mobile {
        editor_area
    } else {
        Rect::new(
            editor_area.x + 1,
            editor_area.y,
            editor_area.width.saturating_sub(1),
            editor_area.height,
        )
    };
    if !full_editor {
        let tab_hits = tabs::draw(
            frame,
            &panel.tabs,
            panel.active,
            panel.focused,
            mobile,
            inner,
            model.pointer,
            panel.chat.as_ref(),
            &theme,
        );
        for hit in tab_hits.into_iter().rev() {
            hits.insert(0, hit);
        }
    }
    if !full_editor && !mobile {
        let collapse = Rect::new(inner.right() - 2, inner.y, 2, 1);
        let collapse_style = if layout::hovered(collapse, model.pointer) {
            theme.fg(theme.text).bg(theme.bg_select)
        } else {
            theme.fg(theme.text_dim)
        };
        frame.render_widget(Paragraph::new("›").style(collapse_style), collapse);
        hits.insert(0, (collapse, Action::Collapse));
    }
    if !full_editor && panel.focused {
        let hint = i18n::tr("right.focused", "● 焦点 · Ctrl+G 返回 · Ctrl+W 关闭");
        frame.render_widget(
            Paragraph::new(hint).style(theme.fg(theme.text_mute)),
            Rect::new(inner.x, inner.bottom() - 1, inner.width, 1),
        );
    }
    let body = if full_editor {
        inner
    } else if panel.focused {
        layout::body(inner)
    } else {
        Rect::new(
            inner.x,
            inner.y.saturating_add(1),
            inner.width,
            inner.height.saturating_sub(1),
        )
    };
    if body.is_empty() {
        panel.clear_text_area();
        return;
    }
    hits.push((body, Action::Focus));
    match panel.active {
        Tab::Info => {
            let rendered = info::render(frame, body, model, &panel.info, panel.active, &theme);
            for hit in rendered.hits.into_iter().rev() {
                hits.insert(0, hit);
            }
        }
        Tab::Files if panel.document_picker.is_some() => {
            panel.editor_area.set(None);
            if let Some(picker) = &panel.document_picker {
                picker.draw(
                    frame,
                    body,
                    &panel.files,
                    &mut hits,
                    panel.focused && !model.suppress_cursor,
                );
            }
        }
        Tab::Files => {
            panel.editor_area.set(panel.draw_files(
                frame,
                model.pointer,
                body,
                &mut hits,
                panel.editor_focus,
                model.suppress_cursor,
                theme,
            ));
        }
        Tab::Terminal => {
            if let Some(hit) = terminal::render(
                frame,
                body,
                panel.terminal.as_ref(),
                &panel.terminal_error,
                &panel.terminal_workspace,
                panel.focused,
                model,
                &theme,
            ) {
                hits.insert(0, hit);
            }
        }
        Tab::Chat => {
            if let Some(chat_session) = &panel.chat {
                panel.controls.borrow_mut().clear();
                let rendered = chat::render_chat(
                    frame,
                    body,
                    chat_session,
                    chat::ChatRenderContext {
                        model,
                        theme: &theme,
                        focused: panel.focused,
                    },
                );
                panel.controls.borrow_mut().extend(rendered.controls);
                for (rect, action) in rendered.hits.into_iter().rev() {
                    hits.insert(0, (rect, action));
                }
            } else {
                frame.render_widget(Paragraph::new(panel.chat_error.as_str()), body);
            }
        }
        Tab::Agents => {
            panel.render_agents(frame, body, model, &mut hits, &theme);
        }
    }
    panel.capture_text_rows(frame, body);
    if let Some(start) = panel.transitions.page_started() {
        if let Some(dim) =
            animation::page_dim(panel.reduce_motion, start, std::time::Instant::now())
        {
            for y in body.y..body.bottom() {
                for x in body.x..body.right() {
                    if let Some(cell) = frame.buffer_mut().cell_mut((x, y)) {
                        cell.set_fg(layout::dim_color(cell.fg, dim));
                    }
                }
            }
        } else {
            panel.transitions.clear_page();
        }
    }
    panel.highlight_text_selection(frame, body, &theme);
}
