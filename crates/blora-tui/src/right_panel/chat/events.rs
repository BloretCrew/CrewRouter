// SPDX-License-Identifier: GPL-3.0-or-later

use super::*;
use blora_runtime::Runtime;
use crossterm::event::{Event, KeyCode, KeyEventKind, KeyModifiers};

pub(in crate::right_panel) fn handle_event(
    chat: &mut SideChat,
    event: &Event,
    runtime: Option<&Runtime>,
) -> bool {
    if let Event::Key(key) = event
        && !matches!(key.kind, KeyEventKind::Press | KeyEventKind::Repeat)
    {
        return true;
    }
    match event {
        Event::Paste(text) => {
            insert_pasted_text(chat, text);
        }
        Event::Key(key) if key.code == KeyCode::Insert => paste_clipboard(chat),
        Event::Key(key)
            if key.code == KeyCode::Char('v') && key.modifiers.contains(KeyModifiers::CONTROL) =>
        {
            paste_clipboard(chat);
        }
        Event::Key(key) if key.code == KeyCode::PageUp => chat.scroll_page(false, 8),
        Event::Key(key) if key.code == KeyCode::PageDown => chat.scroll_page(true, 8),
        Event::Key(key) if key.code == KeyCode::Home => {
            chat.scroll.set(chat.max_scroll.get());
            chat.unread.set(0);
        }
        Event::Key(key) if key.code == KeyCode::End => {
            chat.scroll.set(0);
            chat.unread.set(0);
        }
        Event::Key(key) if crate::slash::is_open(&chat.draft) && key.code == KeyCode::Up => {
            chat.slash_selected = chat.slash_selected.saturating_sub(1);
        }
        Event::Key(key) if crate::slash::is_open(&chat.draft) && key.code == KeyCode::Down => {
            let count = crate::slash::matches(&chat.draft).len();
            if count > 0 {
                chat.slash_selected = (chat.slash_selected + 1).min(count - 1);
            }
        }
        Event::Key(key) if crate::slash::is_open(&chat.draft) && key.code == KeyCode::Tab => {
            if let Some(command) = crate::slash::matches(&chat.draft).get(chat.slash_selected) {
                chat.draft = crate::slash::complete(command);
                chat.cursor = chat.draft.len();
                chat.slash_selected = 0;
                chat.slash_notice = None;
            }
        }
        Event::Key(key) if key.code == KeyCode::Esc && crate::slash::is_open(&chat.draft) => {
            chat.slash_notice = None;
            chat.slash_selected = 0;
            chat.slash_dismissed = true;
        }
        Event::Key(key) if key.code == KeyCode::Enter && crate::slash::is_open(&chat.draft) => {
            let hits = crate::slash::matches(&chat.draft);
            if let Some(command) = hits.get(chat.slash_selected) {
                if crate::slash::needs_args(command) {
                    chat.draft = crate::slash::complete(command);
                    chat.cursor = chat.draft.len();
                    chat.slash_selected = 0;
                } else {
                    match runtime {
                        Some(runtime) => chat.run_command(runtime, &format!("/{}", command.name)),
                        None => daemon_command_notice(chat),
                    }
                }
            } else {
                chat.slash_notice = Some("没有匹配的侧聊命令".to_owned());
            }
        }
        Event::Key(key) if key.code == KeyCode::Enter && chat.draft.starts_with('/') => {
            match runtime {
                Some(runtime) => chat.run_command(runtime, &chat.draft.clone()),
                None => daemon_command_notice(chat),
            }
        }
        Event::Key(key)
            if key.code == KeyCode::Esc
                && (chat.paste_preview.is_some() || chat.slash_notice.is_some()) =>
        {
            chat.paste_preview = None;
            chat.slash_notice = None;
        }
        Event::Key(key) => chat.edit(*key),
        _ => {}
    }
    true
}

fn paste_clipboard(chat: &mut SideChat) {
    insert_pasted_text(chat, &String::new());
}

fn daemon_command_notice(chat: &mut SideChat) {
    chat.slash_notice = Some("daemon 模式暂不支持侧聊命令".to_owned());
}

fn insert_pasted_text(chat: &mut SideChat, text: &str) {
    let tail = chat.draft.split_off(chat.cursor);
    if text.is_empty() {
        crate::paste_clipboard(&mut chat.draft, &mut chat.paste_preview);
    } else {
        crate::insert_pasted_text(&mut chat.draft, &mut chat.paste_preview, text);
    }
    if chat.paste_preview.is_some() {
        chat.draft.push_str(&tail);
        chat.cursor = chat.draft.len();
    } else {
        chat.cursor = chat.draft.len();
        chat.draft.push_str(&tail);
    }
    chat.history.invalidate();
    chat.slash_dismissed = false;
    chat.slash_notice = None;
}
