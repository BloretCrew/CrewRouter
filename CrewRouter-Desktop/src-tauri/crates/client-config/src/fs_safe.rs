use std::fs::{self, OpenOptions};
use std::io::{self, Write};
use std::path::{Component, Path, PathBuf};

use serde_json::{json, Value};

use crate::format::parse_config;
use crate::value::{config_err, generic_write_err};

pub const MAX_FILE: usize = 1024 * 1024;

pub fn safe_path(value: &str, home: &Path) -> Result<PathBuf, String> {
    if value.trim().is_empty() || value.chars().any(|c| ('\u{0}'..='\u{1f}').contains(&c)) {
        return Err(config_err("配置目录无效，请使用手动配置。"));
    }
    let trimmed = value.trim();
    let joined = if trimmed == "~" {
        home.to_path_buf()
    } else if let Some(rest) = trimmed.strip_prefix("~/") {
        home.join(rest)
    } else {
        PathBuf::from(trimmed)
    };
    if !joined.is_absolute() || trimmed.split(['/', '\\']).any(|seg| seg == "..") {
        return Err(config_err("配置目录必须是无路径穿越的绝对路径。"));
    }
    Ok(lexical_normalize(&joined))
}

pub fn lexical_normalize(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    if out.as_os_str().is_empty() {
        out.push("/");
    }
    out
}

pub fn inspect_path(target: &Path) -> Result<(), String> {
    let mut current = PathBuf::new();
    let comps: Vec<Component<'_>> = target.components().collect();
    let mut normal_indices = Vec::new();
    for (i, comp) in comps.iter().enumerate() {
        match comp {
            Component::Prefix(_) | Component::RootDir => current.push(comp.as_os_str()),
            Component::Normal(_) => normal_indices.push(i),
            Component::CurDir => {}
            Component::ParentDir => return Err(generic_write_err()),
        }
    }
    let last_idx = normal_indices.last().copied();
    for (i, comp) in comps.iter().enumerate() {
        if let Component::Normal(name) = comp {
            current.push(name);
            let is_last = Some(i) == last_idx;
            match fs::symlink_metadata(&current) {
                Ok(meta) => {
                    if meta.file_type().is_symlink() {
                        return Err(config_err("配置路径包含符号链接，请使用手动配置。"));
                    }
                    if !is_last {
                        if !meta.is_dir() {
                            return Err(config_err("配置父路径不是目录。"));
                        }
                    } else {
                        if !meta.is_file() {
                            return Err(config_err("配置文件不是普通独立文件。"));
                        }
                        #[cfg(unix)]
                        {
                            use std::os::unix::fs::MetadataExt;
                            if meta.nlink() != 1 {
                                return Err(config_err("配置文件不是普通独立文件。"));
                            }
                            if meta.uid() != unsafe { libc::geteuid() } {
                                return Err(config_err("配置文件不属于当前用户。"));
                            }
                        }
                        #[cfg(not(unix))]
                        {
                            // 非 Unix 平台无 nlink/uid 语义时跳过。
                        }
                    }
                }
                Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
                Err(_) => return Err(generic_write_err()),
            }
        }
    }
    Ok(())
}

pub struct FileSnapshot {
    pub text: String,
    pub config: Value,
    pub exists: bool,
}

pub fn read_config_file(file: &Path, format: &str) -> Result<FileSnapshot, String> {
    inspect_path(file)?;
    match fs::symlink_metadata(file) {
        Ok(_) => {}
        Err(e) if e.kind() == io::ErrorKind::NotFound => {
            return Ok(FileSnapshot {
                text: String::new(),
                config: json!({}),
                exists: false,
            });
        }
        Err(_) => return Err(generic_write_err()),
    }

    let mut opts = OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.custom_flags(libc::O_NOFOLLOW);
    }
    let mut handle = opts.open(file).map_err(|_| generic_write_err())?;
    let meta = handle.metadata().map_err(|_| generic_write_err())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if !meta.is_file() || meta.len() > MAX_FILE as u64 || meta.nlink() != 1 {
            return Err(config_err("配置文件过大或不安全，请使用手动配置。"));
        }
    }
    #[cfg(not(unix))]
    if !meta.is_file() || meta.len() > MAX_FILE as u64 {
        return Err(config_err("配置文件过大或不安全，请使用手动配置。"));
    }

    let mut buf = Vec::new();
    io::Read::read_to_end(&mut handle, &mut buf).map_err(|_| generic_write_err())?;
    let text = String::from_utf8(buf)
        .map_err(|_| config_err("配置文件格式损坏，请先修复或使用手动配置。"))?;
    let config = match parse_config(&text, format) {
        Ok(v) => v,
        Err(e) => {
            if e.contains("配置损坏") {
                return Err(config_err("配置文件格式损坏，请先修复或使用手动配置。"));
            }
            return Err(e);
        }
    };
    Ok(FileSnapshot {
        text,
        config,
        exists: true,
    })
}

pub fn create_parent_dirs(file: &Path) -> Result<(), String> {
    let parent = file.parent().ok_or_else(generic_write_err)?;
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(parent).map_err(|_| generic_write_err())
}

pub fn write_new_file(path: &Path, content: &str) -> io::Result<()> {
    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut f = opts.open(path)?;
    f.write_all(content.as_bytes())?;
    f.sync_all()?;
    Ok(())
}

pub fn with_suffix_filename(file: &Path, suffix: &str) -> PathBuf {
    let mut name = file.as_os_str().to_os_string();
    name.push(suffix);
    PathBuf::from(name)
}
