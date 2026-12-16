// SPDX-License-Identifier: GPL-3.0-or-later
#![cfg(unix)]
use portable_pty::{CommandBuilder, PtySize};
use std::{
    io::{Read, Write},
    sync::mpsc,
    time::{Duration, Instant},
};

#[test]
#[ignore = "requires cargo build -p blora-cli; runs the actual CLI in a PTY"]
fn sidebar_editor_save_conflict_and_resize() {
    let root = tempfile::tempdir().unwrap();
    let project = root.path().join("project");
    std::fs::create_dir(&project).unwrap();
    let source = project.join("sample.py");
    std::fs::write(&source, "# 中文\nprint('original')\n").unwrap();
    std::fs::create_dir(project.join("nested")).unwrap();
    std::fs::write(project.join("nested/unopened.rs"), "WORKSPACE_FILE_MARKER").unwrap();
    let binary = std::env::current_exe()
        .unwrap()
        .parent()
        .and_then(std::path::Path::parent)
        .unwrap()
        .join("blora");
    let pair = portable_pty::native_pty_system()
        .openpty(PtySize {
            rows: 40,
            cols: 160,
            pixel_width: 0,
            pixel_height: 0,
        })
        .unwrap();
    let mut command = CommandBuilder::new(binary);
    command.arg("--workspace");
    command.arg(&project);
    command.env("BLORA_HOME", root.path().join("home"));
    command.env("BLORA_LOCALE", "zh-CN");
    command.env("BLORA_TRANSLATION_BASE_URL", "http://127.0.0.1:1");
    command.env("TERM", "xterm-256color");
    struct Cleanup(Box<dyn portable_pty::Child + Send + Sync>);
    impl Drop for Cleanup {
        fn drop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }
    let _child = Cleanup(pair.slave.spawn_command(command).unwrap());
    drop(pair.slave);
    let mut reader = pair.master.try_clone_reader().unwrap();
    let mut input = pair.master.take_writer().unwrap();
    let (tx, output) = mpsc::channel();
    std::thread::spawn(move || {
        let mut buffer = [0; 65536];
        while let Ok(n) = reader.read(&mut buffer) {
            if n == 0 || tx.send(buffer[..n].to_vec()).is_err() {
                break;
            }
        }
    });
    let mut parser = vt100::Parser::new(40, 160, 0);
    let drain = |parser: &mut vt100::Parser, duration: Duration| {
        let until = Instant::now() + duration;
        while let Some(left) = until.checked_duration_since(Instant::now()) {
            match output.recv_timeout(left) {
                Ok(bytes) => parser.process(&bytes),
                Err(_) => break,
            }
        }
    };
    let mut send = |parser: &mut vt100::Parser, bytes: &[u8]| {
        input.write_all(bytes).unwrap();
        input.flush().unwrap();
        drain(parser, Duration::from_millis(300));
    };
    let wait = |parser: &mut vt100::Parser, text: &str| {
        let until = Instant::now() + Duration::from_secs(8);
        loop {
            drain(parser, Duration::from_millis(80));
            if parser.screen().contents().contains(text) {
                return;
            }
            assert!(
                Instant::now() < until,
                "missing {text:?}:\n{}",
                parser.screen().contents()
            );
        }
    };
    let position = |parser: &vt100::Parser, text: &str| {
        let screen = parser.screen();
        let (rows, cols) = screen.size();
        for row in 0..rows {
            for col in 0..cols {
                if screen
                    .contents_between(row, col, row, cols)
                    .starts_with(text)
                {
                    return format!(
                        "\x1b[<0;{};{}M\x1b[<0;{};{}m",
                        col + 1,
                        row + 1,
                        col + 1,
                        row + 1
                    );
                }
            }
        }
        panic!("missing click target {text}:\n{}", screen.contents());
    };
    wait(&mut parser, "欢迎");
    send(&mut parser, b"\x1b");
    let click = position(&parser, "文件");
    send(&mut parser, click.as_bytes());
    wait(&mut parser, "sample.py");
    let click = position(&parser, "sample.py");
    send(&mut parser, click.as_bytes());
    wait(&mut parser, "original");
    send(&mut parser, b"\x06");
    send(&mut parser, b"orignal\x1b[D\x1b[D\x1b[Di\r");
    wait(&mut parser, "1/1");
    send(&mut parser, b"\x1b");
    send(&mut parser, b"\x10");
    send(&mut parser, b"nstunop");
    wait(&mut parser, "nested/unopened.rs");
    send(&mut parser, b"\r");
    wait(&mut parser, "WORKSPACE_FILE_MARKER");
    send(&mut parser, b"\x1bOS");
    wait(&mut parser, "Enter搜索");
    send(&mut parser, b"\x1b[18~[\r");
    wait(&mut parser, "表达式无效");
    send(&mut parser, b"\x7f\x1b[18~");
    send(
        &mut parser,
        b"workspace_file_markr\x1b[De\x1b[F\x1bOQ\x1bOR\r",
    );
    wait(&mut parser, "unopened.rs:1");
    send(&mut parser, b"\r");
    wait(&mut parser, "WORKSPACE_FILE_MARKER");
    send(&mut parser, b"\x10");
    wait(&mut parser, "Enter打开");
    send(&mut parser, b"sample\r");
    wait(&mut parser, "/sample.py");
    wait(&mut parser, "original");
    send(&mut parser, b"\x1b[F # PTY_SAVED\x13");
    wait(&mut parser, "已保存");
    assert!(
        std::fs::read_to_string(&source)
            .unwrap()
            .contains("PTY_SAVED")
    );
    // Exercise modified deletion through terminal decoding and panel routing.
    send(&mut parser, b" TEMP_WORD\x1b[3;5~");
    send(&mut parser, b"\x1b[127;5u\x13");
    assert!(
        !std::fs::read_to_string(&source)
            .unwrap()
            .contains("TEMP_WORD")
    );
    send(&mut parser, b"\x1a\x1a");
    send(&mut parser, b"\x1b[75;6u");
    assert!(!parser.screen().contents().contains("PTY_SAVED"));
    send(&mut parser, b"\x1a");
    wait(&mut parser, "PTY_SAVED");
    send(&mut parser, b"\x1b[1;4B\x13");
    assert_eq!(
        std::fs::read_to_string(&source)
            .unwrap()
            .matches("PTY_SAVED")
            .count(),
        2
    );
    send(&mut parser, b"\x1a\x1b[1;3A\x13");
    assert!(
        std::fs::read_to_string(&source)
            .unwrap()
            .starts_with("print('original')")
    );
    send(&mut parser, b"\x1a");
    send(&mut parser, b" UNSAVED");
    std::fs::write(&source, "# EXTERNAL_CHANGE\n").unwrap();
    send(&mut parser, b"\x13");
    wait(&mut parser, "磁盘差异");
    wait(&mut parser, "EXTERNAL_CHANGE");
    send(&mut parser, b"r");
    wait(&mut parser, "已重新加载");
    assert_eq!(
        std::fs::read_to_string(&source).unwrap(),
        "# EXTERNAL_CHANGE\n"
    );
    for (cols, rows) in [(40, 24), (24, 10), (80, 24)] {
        parser.set_size(rows, cols);
        pair.master
            .resize(PtySize {
                rows,
                cols,
                pixel_width: 0,
                pixel_height: 0,
            })
            .unwrap();
        drain(&mut parser, Duration::from_millis(400));
        let click = position(&parser, "◧");
        send(&mut parser, click.as_bytes());
        let click = position(&parser, "文件");
        send(&mut parser, click.as_bytes());
        wait(&mut parser, "EXTERNAL");
        send(&mut parser, b"\x1b[F # MOBILE\x13");
        assert!(std::fs::read_to_string(&source).unwrap().contains("MOBILE"));
        send(&mut parser, b"\x1b");
    }
    for (cols, rows) in [(36, 12), (24, 10), (100, 30)] {
        parser.set_size(rows, cols);
        pair.master
            .resize(PtySize {
                rows,
                cols,
                pixel_width: 0,
                pixel_height: 0,
            })
            .unwrap();
        drain(&mut parser, Duration::from_millis(400));
        // Escape closes any remaining drawer before returning to the composer.
        send(&mut parser, b"\x1b");
        send(&mut parser, b"/help\r");
        wait(&mut parser, "[session]");
        send(&mut parser, b"\x1b[6~");
        assert!(
            parser.screen().contents().contains("5/"),
            "notice did not scroll: {}",
            parser.screen().contents()
        );
        send(&mut parser, b"\x1b");
    }
    parser.set_size(10, 24);
    pair.master
        .resize(PtySize {
            rows: 10,
            cols: 24,
            pixel_width: 0,
            pixel_height: 0,
        })
        .unwrap();
    drain(&mut parser, Duration::from_millis(400));
    let click = position(&parser, "◧");
    send(&mut parser, click.as_bytes());
    let click = position(&parser, "文件");
    send(&mut parser, click.as_bytes());
    // The previous edit leaves a horizontal scroll offset in the narrow editor.
    send(&mut parser, b"\x1b[1;5H");
    let click = position(&parser, "EXTERNAL_CHANGE");
    send(&mut parser, click.as_bytes());
    send(&mut parser, b" DIRTY_EXIT");
    assert!(
        parser.screen().contents().contains("*"),
        "edit did not become dirty: {}",
        parser.screen().contents()
    );
    let click = position(&parser, "×");
    send(&mut parser, click.as_bytes());
    send(&mut parser, b"\x11");
    wait(&mut parser, "有未保存修改");
    wait(&mut parser, "[C");
    send(&mut parser, b"c");
    assert!(!parser.screen().contents().contains("有未保存修改"));
}
