// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Clipboard access, paste previews, and bounded image conversion.

use blora_runtime::Runtime;
use blora_session::TranscriptItem;
use blora_types::SessionId;
use std::io::Write;

pub(crate) fn paste_clipboard(input: &mut String, preview: &mut Option<String>) {
    if let Some((image_preview, bytes)) = read_clipboard_image_preview() {
        input.push_str(&format!("[图片 {}]", format_bytes(bytes)));
        *preview = Some(format!(
            "剪贴板图片（{}）：\n{}",
            format_bytes(bytes),
            image_preview
        ));
    } else if let Some(text) = read_clipboard_text() {
        insert_pasted_text(input, preview, &text);
    } else {
        *preview = Some("无法读取剪贴板，请使用终端的 Ctrl+Shift+V 粘贴。".to_owned());
    }
}

pub(crate) fn insert_pasted_text(input: &mut String, preview: &mut Option<String>, text: &str) {
    if let Some((image_preview, bytes)) = read_clipboard_image_preview() {
        input.push_str(&format!("[图片 {}]", format_bytes(bytes)));
        *preview = Some(format!(
            "剪贴板图片（{}）：\n{}",
            format_bytes(bytes),
            image_preview
        ));
        return;
    }
    const LARGE_PASTE_BYTES: usize = 512;
    if text.len() < LARGE_PASTE_BYTES {
        input.push_str(text);
        *preview = None;
        return;
    }
    let size = format_bytes(text.len());
    let first_lines = text.lines().take(6).collect::<Vec<_>>().join("\n");
    input.push_str(&format!("[粘贴 {size} 内容]"));
    *preview = Some(format!(
        "剪贴板内容（预览）：\n{}",
        truncate_preview(&first_lines, 480)
    ));
}

fn format_bytes(bytes: usize) -> String {
    if bytes >= 1024 * 1024 {
        format!("{:.1}MB", bytes as f64 / (1024.0 * 1024.0))
    } else if bytes >= 1024 {
        format!("{:.1}KB", bytes as f64 / 1024.0)
    } else {
        format!("{bytes}B")
    }
}

fn truncate_preview(text: &str, max_bytes: usize) -> String {
    let mut out = String::new();
    for ch in text.chars() {
        if out.len() + ch.len_utf8() > max_bytes {
            break;
        }
        out.push(ch);
    }
    if out.len() < text.len() {
        out.push_str("…");
    }
    out
}

pub(crate) fn clip_text(text: &str, max_lines: usize) -> String {
    let mut lines: Vec<&str> = text.lines().collect();
    if lines.len() > max_lines {
        lines.truncate(max_lines);
        lines.push("…");
    }
    lines.join("\n")
}

#[cfg(test)]
mod tests {
    use super::clip_text;

    #[test]
    fn clipping_preserves_short_text_and_marks_truncated_lines() {
        assert_eq!(clip_text("one\ntwo", 2), "one\ntwo");
        assert_eq!(clip_text("one\ntwo\nthree", 2), "one\ntwo\n…");
        assert_eq!(clip_text("one\ntwo", 0), "…");
    }
}

fn read_clipboard_image_preview() -> Option<(String, usize)> {
    let output = std::process::Command::new("xclip")
        .args(["-selection", "clipboard", "-t", "image/png", "-o"])
        .output()
        .ok()?;
    if !output.status.success() || output.stdout.is_empty() {
        return None;
    }
    let bytes = output.stdout;
    let temp = std::env::temp_dir().join(format!("blora-paste-{}.png", std::process::id()));
    std::fs::write(&temp, &bytes).ok()?;
    let preview = std::process::Command::new("convert")
        .arg(&temp)
        .args(["-resize", "48x18", "txt:-"])
        .output()
        .ok()
        .and_then(|output| {
            output
                .status
                .success()
                .then(|| String::from_utf8_lossy(&output.stdout).into_owned())
        })
        .map(|text| ascii_image_preview(&text))
        .unwrap_or_else(|| "[终端不支持图像预览，请使用外部查看器打开图片]".to_owned());
    let _ = std::fs::remove_file(temp);
    Some((preview, bytes.len()))
}

fn ascii_image_preview(text: &str) -> String {
    let shades: Vec<char> = " .:-=+*#%@".chars().collect();
    let mut pixels = Vec::new();
    let mut width = 0usize;
    let mut height = 0usize;
    for line in text.lines().skip(1) {
        let Some((coordinate, rgba)) = line.split_once(": (") else {
            continue;
        };
        let mut coordinates = coordinate.split(',');
        let Some(x) = coordinates
            .next()
            .and_then(|value| value.parse::<usize>().ok())
        else {
            continue;
        };
        let Some(y) = coordinates
            .next()
            .and_then(|value| value.parse::<usize>().ok())
        else {
            continue;
        };
        let Some(rgb) = rgba.split(')').next() else {
            continue;
        };
        let channels: Vec<u8> = rgb
            .split(',')
            .take(3)
            .filter_map(|part| {
                let value = part.trim().trim_end_matches('%').parse::<f32>().ok()?;
                Some(if part.trim().ends_with('%') {
                    (value * 2.55).round() as u8
                } else {
                    value.clamp(0.0, 255.0) as u8
                })
            })
            .collect();
        if channels.len() == 3 {
            width = width.max(x + 1);
            height = height.max(y + 1);
            let luminance = (u32::from(channels[0]) * 299
                + u32::from(channels[1]) * 587
                + u32::from(channels[2]) * 114)
                / 1000;
            let index = luminance as usize * (shades.len() - 1) / 255;
            pixels.push((x, y, shades[index]));
        }
    }
    if pixels.is_empty() || width == 0 || height == 0 {
        return "[无法生成图像预览]".to_owned();
    }
    let mut canvas = vec![vec![' '; width]; height];
    for (x, y, glyph) in pixels {
        canvas[y][x] = glyph;
    }
    canvas
        .into_iter()
        .map(|row| row.into_iter().collect::<String>())
        .collect::<Vec<_>>()
        .join("\n")
}

pub(crate) fn read_clipboard_text() -> Option<String> {
    #[cfg(windows)]
    if let Some(text) = clipboard_output(
        "powershell.exe",
        &["-NoProfile", "-Command", "Get-Clipboard -Raw"],
    ) {
        return Some(text);
    }
    for (program, args) in [
        ("wl-paste", vec!["--no-newline"]),
        ("xclip", vec!["-selection", "clipboard", "-o"]),
        ("xsel", vec!["--clipboard", "--output"]),
        ("pbpaste", Vec::new()),
    ] {
        if let Some(text) = clipboard_output(program, &args) {
            return Some(text);
        }
    }
    None
}

pub(crate) fn copy_text_to_clipboard(text: &str) -> String {
    if write_clipboard(text) {
        return format!("copied {} chars", text.chars().count());
    }
    format!("no clipboard tool; selected {} chars", text.chars().count())
}

pub(crate) fn copy_last_assistant(runtime: &Runtime, session_id: &SessionId) -> String {
    let text = runtime
        .show_session(session_id)
        .ok()
        .and_then(|projection| {
            projection.transcript.into_iter().rev().find_map(|item| {
                if let TranscriptItem::Assistant { text, .. } = item {
                    Some(text)
                } else {
                    None
                }
            })
        })
        .unwrap_or_default();
    if text.is_empty() {
        return "nothing to copy".to_owned();
    }
    if write_clipboard(&text) {
        return format!("copied {} chars", text.chars().count());
    }
    format!(
        "no clipboard tool; last reply is {} chars",
        text.chars().count()
    )
}

fn clipboard_output(program: &str, args: &[&str]) -> Option<String> {
    let output = blora_runtime::command(program).args(args).output().ok()?;
    output
        .status
        .success()
        .then(|| String::from_utf8_lossy(&output.stdout).into_owned())
}

pub(crate) fn write_clipboard(text: &str) -> bool {
    let mut commands: Vec<(&str, &[&str])> = Vec::new();
    #[cfg(windows)]
    commands.push(("clip", &[] as &[&str]));
    commands.extend([
        ("wl-copy", &[][..]),
        ("xclip", &["-selection", "clipboard"][..]),
        ("xsel", &["--clipboard", "--input"][..]),
        ("pbcopy", &[][..]),
    ]);
    for (program, args) in commands {
        if let Ok(mut child) = blora_runtime::command(program)
            .args(args)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
        {
            if let Some(mut stdin) = child.stdin.take() {
                let _ = stdin.write_all(text.as_bytes());
            }
            if child.wait().map(|status| status.success()).unwrap_or(false) {
                return true;
            }
        }
    }
    false
}
