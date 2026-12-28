use rand::RngCore;
use sha2::{Digest, Sha256};
use std::fs;
use std::fs::OpenOptions;
use std::io::Write;
use std::path::{Path, PathBuf};

#[cfg(unix)]
pub mod sys {
    pub const SIGKILL: i32 = 9;
    pub const SIGTERM: i32 = 15;
    pub const EPERM: i32 = 1;
    extern "C" {
        pub fn geteuid() -> u32;
        pub fn kill(pid: i32, sig: i32) -> i32;
    }
}

/// 与 JS `server-manager.js` 中 INHERITED_CONFIG_KEYS 完全一致的剥离规则：
/// /^(?:CR(?:W)?_|CREWROUTER_(?:SERVER_ROOT|PACKAGED_SERVER_ROOT|DESKTOP_PASSPORT_APP_ID|DESKTOP_PASSPORT_APP_SECRET)$|DATABASE_URL$|PG(?:HOST|PORT|USER|PASSWORD|DATABASE)$)/
pub fn is_inherited_config_key(key: &str) -> bool {
    if key.starts_with("CR_") || key.starts_with("CRW_") {
        return true;
    }
    match key {
        "CREWROUTER_SERVER_ROOT"
        | "CREWROUTER_PACKAGED_SERVER_ROOT"
        | "CREWROUTER_DESKTOP_PASSPORT_APP_ID"
        | "CREWROUTER_DESKTOP_PASSPORT_APP_SECRET"
        | "DATABASE_URL"
        | "PGHOST"
        | "PGPORT"
        | "PGUSER"
        | "PGPASSWORD"
        | "PGDATABASE" => true,
        _ => false,
    }
}

fn is_value_char(c: char) -> bool {
    !c.is_whitespace() && c != ',' && c != ';'
}

fn is_ascii_space(b: u8) -> bool {
    matches!(b, b' ' | b'\t' | b'\n' | b'\r' | 0x0b | 0x0c)
}

/// 手写两遍扫描复刻 JS `redact`：
/// 1. /(secret|password|token|api[_-]?key|master[_-]?key|authorization|cookie)\s*[=:]\s*[^\s,;]+/gi -> $1[REDACTED]
/// 2. /Bearer\s+[^\s]+/gi -> Bearer [REDACTED]
pub fn redact(input: &str) -> String {
    // 逐字节查找任一关键字（含大小写不敏感），检查后继 \s*[=:]\s*
    let lower = input.to_lowercase();
    let bytes = input.as_bytes();
    let lbytes = lower.as_bytes();
    let kw_list = [
        "secret",
        "password",
        "token",
        "api_key",
        "api-key",
        "apikey",
        "master_key",
        "master-key",
        "masterkey",
        "authorization",
        "cookie",
    ];
    // JS 正则 alternation 顺序为 secret|password|token|api[_-]?key|master[_-]?key|authorization|cookie，左起最早匹配优先。
    let mut out = String::with_capacity(input.len());
    let mut i = 0;
    while i < bytes.len() {
        // 找到从 i 起最早开始匹配的位置
        let mut matched: Option<(usize, usize)> = None; // (end_of_prefix, value_start)
        for start in i..bytes.len() {
            // 只可能是 ASCII 关键字首字母的位置
            let b = lbytes[start];
            if !matches!(b, b's' | b'p' | b't' | b'a' | b'm' | b'c') {
                continue;
            }
            for kw in kw_list {
                let kb = kw.as_bytes();
                if start + kb.len() > bytes.len() {
                    continue;
                }
                if &lbytes[start..start + kb.len()] != kb {
                    continue;
                }
                let mut j = start + kb.len();
                while j < bytes.len() && is_ascii_space(bytes[j]) {
                    j += 1;
                }
                if j >= bytes.len() || (bytes[j] != b'=' && bytes[j] != b':') {
                    continue;
                }
                j += 1;
                while j < bytes.len() && is_ascii_space(bytes[j]) {
                    j += 1;
                }
                let mut end = j;
                while end < bytes.len() {
                    // 按 UTF-8 字符判断空白（非 ASCII 部分若不是空白原样跳过字节）
                    let ch = input[end..].chars().next().unwrap();
                    if !is_value_char(ch) {
                        break;
                    }
                    end += ch.len_utf8();
                }
                if end == j {
                    continue; // 值为空则不匹配
                }
                matched = Some((j, end));
                break;
            }
            if matched.is_some() {
                break;
            }
        }
        match matched {
            Some((value_start, value_end)) => {
                out.push_str(&input[i..value_start]);
                out.push_str("[REDACTED]");
                i = value_end;
            }
            None => {
                out.push_str(&input[i..]);
                break;
            }
        }
    }

    // 第二遍：Bearer\s+[^\s]+
    let lower2 = out.to_lowercase();
    let l2 = lower2.as_bytes();
    let b2 = out.as_bytes();
    let mut out2 = String::with_capacity(out.len());
    let mut i = 0;
    while i < b2.len() {
        if i + 6 <= b2.len() && &l2[i..i + 6] == b"bearer" {
            let mut j = i + 6;
            while j < b2.len() && is_ascii_space(b2[j]) {
                j += 1;
            }
            if j > i + 6 && j < b2.len() {
                let mut end = j;
                while end < b2.len() {
                    let ch = out[end..].chars().next().unwrap();
                    if ch.is_whitespace() {
                        break;
                    }
                    end += ch.len_utf8();
                }
                out2.push_str("Bearer [REDACTED]");
                i = end;
                continue;
            }
        }
        let ch_len = out[i..].chars().next().unwrap().len_utf8();
        out2.push_str(&out[i..i + ch_len]);
        i += ch_len;
    }
    out2
}

pub fn random_hex(bytes: usize) -> String {
    let mut buf = vec![0u8; bytes];
    rand::rngs::OsRng.fill_bytes(&mut buf);
    hex::encode(buf)
}

pub fn sha256_hex(input: &str) -> String {
    hex::encode(Sha256::digest(input.as_bytes()))
}

/// 原子写入私有文件（临时文件 + rename，0600），不跟随目标路径上的 symlink。
pub fn write_private_file_atomic(path: &Path, content: &[u8], dir_mode: u32) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| format!("路径无父目录: {}", path.display()))?;
    create_private_dir_all(parent, dir_mode)?;
    let tmp = parent.join(format!(
        ".{}.{}.tmp",
        path.file_name().and_then(|s| s.to_str()).unwrap_or("file"),
        random_hex(12)
    ));
    let result = (|| -> Result<(), String> {
        let mut opts = OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut file = opts
            .open(&tmp)
            .map_err(|e| format!("创建临时文件失败 {}: {}", tmp.display(), e))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600))
                .map_err(|e| format!("设置临时文件权限失败: {}", e))?;
        }
        file.write_all(content)
            .map_err(|e| format!("写入临时文件失败: {}", e))?;
        file.sync_all().ok();
        drop(file);
        fs::rename(&tmp, path).map_err(|e| format!("替换文件失败 {}: {}", path.display(), e))?;
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    result
}

pub fn create_private_dir_all(path: &Path, mode: u32) -> Result<(), String> {
    fs::create_dir_all(path).map_err(|e| format!("创建目录失败 {}: {}", path.display(), e))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(mode))
            .map_err(|e| format!("设置目录权限失败 {}: {}", path.display(), e))?;
    }
    let _ = mode;
    Ok(())
}

pub fn find_free_port(host: &str) -> Result<u16, String> {
    let listener = std::net::TcpListener::bind((host, 0))
        .or_else(|_| std::net::TcpListener::bind(("127.0.0.1", 0)))
        .map_err(|e| format!("分配本地端口失败: {}", e))?;
    listener
        .local_addr()
        .map(|a| a.port())
        .map_err(|e| format!("读取本地端口失败: {}", e))
}

pub fn which_in_path(name: &str) -> Option<PathBuf> {
    let candidates = if cfg!(windows) {
        vec![format!("{}.exe", name), name.to_string()]
    } else {
        vec![name.to_string()]
    };
    if let Some(paths) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&paths) {
            for cand in &candidates {
                let p = dir.join(cand);
                if p.is_file() {
                    return Some(p);
                }
            }
        }
    }
    None
}

pub fn is_root() -> bool {
    #[cfg(unix)]
    {
        unsafe { sys::geteuid() == 0 }
    }
    #[cfg(not(unix))]
    {
        false
    }
}

pub fn process_exists(pid: i32) -> bool {
    #[cfg(unix)]
    {
        if pid <= 0 {
            return false;
        }
        let rc = unsafe { sys::kill(pid, 0) };
        if rc == 0 {
            return true;
        }
        // 进程存在或仅无权限发信号（EPERM）时返回 true；ESRCH（进程不存在）返回 false
        matches!(
            std::io::Error::last_os_error().raw_os_error(),
            Some(e) if e == sys::EPERM
        )
    }
    #[cfg(not(unix))]
    {
        let _ = pid;
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn inherited_key_stripping_matches_js_regex() {
        for key in [
            "CR_SESSION_SECRET",
            "CR_CONFIG_PATH",
            "CR_DB_HOST",
            "CRW_FOO",
            "CRW_",
            "CR_",
            "CREWROUTER_SERVER_ROOT",
            "CREWROUTER_PACKAGED_SERVER_ROOT",
            "CREWROUTER_DESKTOP_PASSPORT_APP_ID",
            "CREWROUTER_DESKTOP_PASSPORT_APP_SECRET",
            "DATABASE_URL",
            "PGHOST",
            "PGPORT",
            "PGUSER",
            "PGPASSWORD",
            "PGDATABASE",
        ] {
            assert!(is_inherited_config_key(key), "{key} 应被剥离");
        }
        for key in [
            "PATH",
            "HOME",
            "NODE_ENV",
            "CREWROUTER_NODE_BINARY",
            "CREWROUTER_SERVER_ROOT_EXTRA",
            "PGHOSTADDR",
            "PGSERVICE",
            "MY_CR_TOKEN",
            "cr_session_secret",
        ] {
            assert!(!is_inherited_config_key(key), "{key} 不应被剥离");
        }
    }

    #[test]
    fn redact_removes_credentials_and_tokens() {
        assert_eq!(
            redact("CR_SESSION_SECRET=abc token:xyz Bearer abc"),
            "CR_SESSION_SECRET=[REDACTED] token:[REDACTED] Bearer [REDACTED]"
        );
        let s = redact("password=hunter2, api_key: sk-123; authorization = tok999 cookie=session1");
        assert!(!s.contains("hunter2") && !s.contains("sk-123") && !s.contains("tok999") && !s.contains("session1"), "{s}");
        assert_eq!(redact("plain log line"), "plain log line");
        assert_eq!(redact("token="), "token=");
    }
}
