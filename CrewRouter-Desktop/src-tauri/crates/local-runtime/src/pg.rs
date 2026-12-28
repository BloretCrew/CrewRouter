use crate::util::{
    create_private_dir_all, is_root, process_exists, random_hex, sha256_hex, which_in_path,
    write_private_file_atomic,
};
use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;
use tokio::process::Command;

pub const DEFAULT_DB_USER: &str = "crewrouter";
pub const DEFAULT_DB_NAME: &str = "crewrouter_desktop";

#[derive(Clone, Debug)]
struct RunAsUser {
    name: String,
    uid: u32,
    gid: u32,
    runuser: PathBuf,
}

#[derive(Clone, Debug)]
struct PgBinaries {
    initdb: PathBuf,
    pg_ctl: PathBuf,
    psql: PathBuf,
    lib_dir: Option<PathBuf>,
    bin_dir: Option<PathBuf>,
}

fn find_bin_in_dir(dir: &Path, name: &str) -> Option<PathBuf> {
    let direct = dir.join(name);
    if direct.is_file() {
        return Some(direct);
    }
    let exe = dir.join(format!("{}.exe", name));
    if exe.is_file() {
        return Some(exe);
    }
    None
}

fn find_system_pg_bins() -> Option<PgBinaries> {
    let initdb = which_in_path("initdb");
    let pg_ctl = which_in_path("pg_ctl");
    let psql = which_in_path("psql");
    if let (Some(initdb), Some(pg_ctl), Some(psql)) = (initdb, pg_ctl, psql) {
        let bin_dir = pg_ctl.parent().map(|p| p.to_path_buf());
        let lib_dir = bin_dir.as_ref().and_then(|b| b.parent()).map(|d| d.join("lib")).filter(|d| d.is_dir());
        return Some(PgBinaries { initdb, pg_ctl, psql, lib_dir, bin_dir });
    }
    // Debian / Ubuntu 系统安装时 pg_ctl/initdb 不在默认 PATH，而在 /usr/lib/postgresql/<major>/bin 下
    #[cfg(target_os = "linux")]
    if let Ok(entries) = fs::read_dir("/usr/lib/postgresql") {
        let mut dirs: Vec<PathBuf> = entries.filter_map(|e| e.ok().map(|x| x.path())).collect();
        dirs.sort();
        dirs.reverse();
        for vdir in dirs {
            let b = vdir.join("bin");
            if let (Some(initdb), Some(pg_ctl), Some(psql)) = (
                find_bin_in_dir(&b, "initdb"),
                find_bin_in_dir(&b, "pg_ctl"),
                find_bin_in_dir(&b, "psql"),
            ) {
                let lib_dir = vdir.join("lib");
                return Some(PgBinaries { initdb, pg_ctl, psql, lib_dir: if lib_dir.is_dir() { Some(lib_dir) } else { None }, bin_dir: Some(b) });
            }
        }
    }
    None
}

fn resolve_pg_binaries(native_dir: Option<&Path>) -> Result<PgBinaries, String> {
    if let Some(dir) = native_dir {
        let bin = dir.join("bin");
        let initdb = find_bin_in_dir(&bin, "initdb");
        let pg_ctl = find_bin_in_dir(&bin, "pg_ctl");
        let postgres_bin = find_bin_in_dir(&bin, "postgres");
        let psql = find_bin_in_dir(&bin, "psql").or_else(|| which_in_path("psql"));
        if let (Some(initdb), Some(pg_ctl), Some(psql), Some(_postgres)) = (initdb, pg_ctl, psql, postgres_bin) {
            let lib_dir = dir.join("lib");
            return Ok(PgBinaries {
                initdb,
                pg_ctl,
                psql,
                lib_dir: if lib_dir.is_dir() { Some(lib_dir) } else { None },
                bin_dir: Some(bin),
            });
        }
        return Err(format!(
            "PostgreSQL 原生目录 {} 缺少 bin/initdb、bin/postgres、bin/pg_ctl 或 bin/psql",
            dir.display()
        ));
    }
    find_system_pg_bins().ok_or_else(|| {
        "未配置 postgres_native_dir，且在系统 PATH / /usr/lib/postgresql 中找不到 pg_ctl、initdb、psql".into()
    })
}

fn system_user_ids(name: &str) -> Option<(u32, u32)> {
    let out_uid = std::process::Command::new("id").arg("-u").arg(name).output().ok()?;
    if !out_uid.status.success() {
        return None;
    }
    let uid: u32 = String::from_utf8_lossy(&out_uid.stdout).trim().parse().ok()?;
    let out_gid = std::process::Command::new("id").arg("-g").arg(name).output().ok()?;
    let gid: u32 = String::from_utf8_lossy(&out_gid.stdout).trim().parse().ok()?;
    Some((uid, gid))
}

fn resolve_run_as_user() -> Result<Option<RunAsUser>, String> {
    if !is_root() {
        return Ok(None);
    }
    let runuser = which_in_path("runuser")
        .or_else(|| ["/usr/sbin/runuser", "/sbin/runuser"].iter().map(PathBuf::from).find(|p| p.is_file()))
        .ok_or_else(|| "当前以 root 运行，PostgreSQL 拒绝以 root 启动，且未找到 runuser".to_string())?;
    for name in ["postgres", "crewrouter"] {
        if let Some((uid, gid)) = system_user_ids(name) {
            return Ok(Some(RunAsUser { name: name.to_string(), uid, gid, runuser }));
        }
    }
    Err("当前以 root 运行，但未找到 postgres 或 crewrouter 系统用户来运行 PostgreSQL".into())
}

pub fn validate_db_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 63
        && name.chars().next().map(|c| c.is_ascii_alphabetic() || c == '_').unwrap_or(false)
        && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
}

/// 上次异常退出遗留的 postmaster.pid：进程不存在（ESRCH）则清理；进程仍存在则拒绝启动。
pub fn clear_stale_postmaster(database_dir: &Path) -> Result<(), String> {
    let pid_file = database_dir.join("postmaster.pid");
    let content = match fs::read_to_string(&pid_file) {
        Ok(c) => c,
        Err(_) => return Ok(()),
    };
    let pid: i32 = content.lines().next().unwrap_or("").trim().parse().unwrap_or(0);
    if pid > 0 && process_exists(pid) {
        return Err(format!("本地数据库目录正被进程 {} 使用，请先关闭其他 CrewRouter Desktop 实例", pid));
    }
    match fs::remove_file(&pid_file) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("清理残留 postmaster.pid 失败: {}", e)),
    }
}

pub fn load_or_create_password(secret_path: &Path) -> Result<String, String> {
    if let Ok(raw) = fs::read_to_string(secret_path) {
        if let Ok(val) = serde_json::from_str::<Value>(&raw) {
            if let Some(pw) = val.get("password").and_then(|v| v.as_str()) {
                if pw.len() >= 32 {
                    return Ok(pw.to_string());
                }
            }
        }
    }
    let password = random_hex(24);
    let body = format!("{}\n", serde_json::to_string_pretty(&json!({ "password": password })).unwrap());
    write_private_file_atomic(secret_path, body.as_bytes(), 0o700)?;
    Ok(password)
}

pub struct PostgresInstance {
    initdb: PathBuf,
    pg_ctl: PathBuf,
    psql: PathBuf,
    lib_dir: Option<PathBuf>,
    bin_dir: Option<PathBuf>,
    pub data_dir: PathBuf,
    pub port: u16,
    pub user: String,
    pub password: String,
    pub database: String,
    run_as: Option<RunAsUser>,
}

impl PostgresInstance {
    pub fn config_json(&self) -> Value {
        json!({
            "host": "127.0.0.1",
            "port": self.port,
            "name": self.database,
            "user": self.user,
            "password": self.password,
        })
    }

    fn command(&self, program: &Path, args: &[&std::ffi::OsStr]) -> Command {
        let mut cmd = if let Some(ru) = &self.run_as {
            let mut c = Command::new(&ru.runuser);
            c.arg("-u").arg(&ru.name).arg("--").arg(program).args(args);
            c
        } else {
            let mut c = Command::new(program);
            c.args(args);
            c
        };
        cmd.env("LC_ALL", "C");
        if let Some(lib) = &self.lib_dir {
            let existing = std::env::var("LD_LIBRARY_PATH").unwrap_or_default();
            let combined = if existing.is_empty() {
                lib.to_string_lossy().to_string()
            } else {
                format!("{}:{}", lib.display(), existing)
            };
            cmd.env("LD_LIBRARY_PATH", combined);
            #[cfg(target_os = "macos")]
            cmd.env("DYLD_LIBRARY_PATH", lib.to_string_lossy().to_string());
        }
        if let Some(bin) = &self.bin_dir {
            let existing = std::env::var("PATH").unwrap_or_default();
            cmd.env("PATH", format!("{}:{}", bin.display(), existing));
        }
        cmd
    }

    pub async fn start(
        native_dir: Option<&Path>,
        user_data: &Path,
        port: u16,
        mut on_init_progress: impl FnMut(),
    ) -> Result<Self, String> {
        let bins = resolve_pg_binaries(native_dir)?;
        let run_as = resolve_run_as_user()?;

        let key = &sha256_hex(&user_data.to_string_lossy())[0..16];
        // root 下 PostgreSQL 以独立系统用户运行，放临时目录避免 /root 0700 无法进入
        let data_root = if run_as.is_some() {
            std::env::temp_dir().join(format!("crewrouter-desktop-postgres-{}", key))
        } else {
            user_data.join("postgres")
        };
        let pgdata = data_root.join("data");
        let sock_dir = data_root.join("sock");
        let runtime_dir = user_data.join("runtime");
        create_private_dir_all(&runtime_dir, 0o700)?;
        create_private_dir_all(&data_root, 0o700)?;
        create_private_dir_all(&pgdata, 0o700)?;
        create_private_dir_all(&sock_dir, 0o700)?;

        let password = load_or_create_password(&runtime_dir.join("postgres.json"))?;
        let database = DEFAULT_DB_NAME.to_string();
        if !validate_db_name(&database) {
            return Err(format!("数据库名不合法: {}", database));
        }

        let pg_log = if run_as.is_some() { data_root.join("postgres.log") } else { user_data.join("logs").join("postgres.log") };

        let instance = PostgresInstance {
            initdb: bins.initdb,
            pg_ctl: bins.pg_ctl,
            psql: bins.psql,
            lib_dir: bins.lib_dir,
            bin_dir: bins.bin_dir,
            data_dir: pgdata.clone(),
            port,
            user: DEFAULT_DB_USER.to_string(),
            password: password.clone(),
            database: database.clone(),
            run_as,
        };

        #[cfg(unix)]
        if let Some(ru) = &instance.run_as {
            for p in [&data_root, &pgdata, &sock_dir] {
                std::os::unix::fs::chown(p, Some(ru.uid), Some(ru.gid))
                    .map_err(|e| format!("chown PostgreSQL 目录失败 {}: {}", p.display(), e))?;
            }
        }

        if !pgdata.join("PG_VERSION").is_file() {
            on_init_progress();
            let pwfile = data_root.join(format!(".initdb-pw-{}", random_hex(8)));
            write_private_file_atomic(&pwfile, password.as_bytes(), 0o700)?;
            #[cfg(unix)]
            if let Some(ru) = &instance.run_as {
                std::os::unix::fs::chown(&pwfile, Some(ru.uid), Some(ru.gid))
                    .map_err(|e| format!("chown initdb 密码文件失败: {}", e))?;
            }
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                fs::set_permissions(&pwfile, fs::Permissions::from_mode(0o600)).ok();
            }
            let init_args: Vec<&std::ffi::OsStr> = vec![
                std::ffi::OsStr::new("-D"),
                pgdata.as_os_str(),
                std::ffi::OsStr::new("-U"),
                std::ffi::OsStr::new(&instance.user),
                std::ffi::OsStr::new("--auth=scram-sha-256"),
                std::ffi::OsStr::new("--encoding=UTF8"),
                std::ffi::OsStr::new("--no-locale"),
                std::ffi::OsStr::new("--pwfile"),
                pwfile.as_os_str(),
            ];
            let out = instance.command(&instance.initdb, &init_args).output().await
                .map_err(|e| format!("执行 initdb 失败: {}", e))?;
            let _ = fs::remove_file(&pwfile);
            if !out.status.success() {
                return Err(format!(
                    "初始化本地 PostgreSQL 失败: {}",
                    String::from_utf8_lossy(&out.stderr).trim()
                ));
            }
        } else {
            clear_stale_postmaster(&pgdata)?;
        }

        // 若已有数据目录但残留了他人正在运行的 pid 文件，上面已报错；再清理一次确保 pg_ctl 不被陈旧 pid 阻塞。
        clear_stale_postmaster(&pgdata)?;

        let pg_opts = format!(
            "-p {} -h 127.0.0.1 -c unix_socket_directories=\"{}\"",
            port,
            sock_dir.to_string_lossy().replace('"', "\\\"")
        );
        let ctl_args: Vec<&std::ffi::OsStr> = vec![
            std::ffi::OsStr::new("-D"),
            pgdata.as_os_str(),
            std::ffi::OsStr::new("-l"),
            pg_log.as_os_str(),
            std::ffi::OsStr::new("-o"),
            std::ffi::OsStr::new(&pg_opts),
            std::ffi::OsStr::new("start"),
            std::ffi::OsStr::new("-w"),
            std::ffi::OsStr::new("-t"),
            std::ffi::OsStr::new("60"),
        ];
        let out = instance.command(&instance.pg_ctl, &ctl_args).output().await
            .map_err(|e| format!("执行 pg_ctl start 失败: {}", e))?;
        if !out.status.success() {
            let log_tail = fs::read_to_string(&pg_log).unwrap_or_default();
            let tail: String = log_tail.chars().rev().take(2000).collect::<String>().chars().rev().collect();
            instance.stop().await.ok();
            return Err(format!(
                "本地 PostgreSQL 启动失败（{}）: {}",
                String::from_utf8_lossy(&out.stderr).trim(),
                crate::util::redact(&tail)
            ));
        }

        // 再用 tokio TCP 连接确认可接受连接
        let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
        let mut tcp_ok = false;
        while tokio::time::Instant::now() < deadline {
            if let Ok(Ok(_)) = tokio::time::timeout(
                Duration::from_secs(1),
                tokio::net::TcpStream::connect(("127.0.0.1", port)),
            ).await {
                tcp_ok = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(150)).await;
        }
        if !tcp_ok {
            instance.stop().await.ok();
            return Err("PostgreSQL 启动后未能在 30 秒内接受 TCP 连接".into());
        }

        // 检查并创建应用数据库（库名白名单 [a-zA-Z0-9_]）
        let check_sql = format!("SELECT 1 FROM pg_database WHERE datname = '{}'", database);
        let check = instance.psql_query(&check_sql).await;
        match check {
            Ok(rows) if rows.trim() == "1" => {}
            Ok(_) => {
                let create_sql = format!("CREATE DATABASE \"{}\"", database);
                instance.psql_query(&create_sql).await.map_err(|e| {
                    if e.contains("already exists") {
                        e
                    } else {
                        format!("创建本地数据库失败: {}", e)
                    }
                }).or_else(|e| if e.contains("already exists") { Ok(String::new()) } else { Err(e) })?;
            }
            Err(e) => {
                instance.stop().await.ok();
                return Err(format!("检查本地数据库失败: {}", e));
            }
        }

        Ok(instance)
    }

    async fn psql_query(&self, sql: &str) -> Result<String, String> {
        let port_s = self.port.to_string();
        let psql_args: Vec<&std::ffi::OsStr> = vec![
            std::ffi::OsStr::new("-h"),
            std::ffi::OsStr::new("127.0.0.1"),
            std::ffi::OsStr::new("-p"),
            std::ffi::OsStr::new(&port_s),
            std::ffi::OsStr::new("-U"),
            std::ffi::OsStr::new(&self.user),
            std::ffi::OsStr::new("-d"),
            std::ffi::OsStr::new("postgres"),
            std::ffi::OsStr::new("-At"),
            std::ffi::OsStr::new("-v"),
            std::ffi::OsStr::new("ON_ERROR_STOP=1"),
            std::ffi::OsStr::new("-c"),
            std::ffi::OsStr::new(sql),
        ];
        // psql 是客户端，以 root 直接执行也可；通过 TCP 连接（不依赖 runuser）
        let mut cmd = Command::new(&self.psql);
        cmd.args(&psql_args)
            .env("PGPASSWORD", &self.password)
            .env("LC_ALL", "C")
            .env("PATH", format!(
                "{}:{}",
                self.bin_dir.as_ref().map(|p| p.to_string_lossy().to_string()).unwrap_or_default(),
                std::env::var("PATH").unwrap_or_default()
            ));
        if let Some(lib) = &self.lib_dir {
            cmd.env("LD_LIBRARY_PATH", lib.to_string_lossy().to_string());
        }
        let out = cmd.output().await.map_err(|e| format!("执行 psql 失败: {}", e))?;
        if !out.status.success() {
            return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
        }
        Ok(String::from_utf8_lossy(&out.stdout).to_string())
    }

    pub async fn stop(&self) -> Result<(), String> {
        let args: Vec<&std::ffi::OsStr> = vec![
            std::ffi::OsStr::new("-D"),
            self.data_dir.as_os_str(),
            std::ffi::OsStr::new("stop"),
            std::ffi::OsStr::new("-m"),
            std::ffi::OsStr::new("fast"),
            std::ffi::OsStr::new("-w"),
            std::ffi::OsStr::new("-t"),
            std::ffi::OsStr::new("30"),
        ];
        match tokio::time::timeout(Duration::from_secs(35), self.command(&self.pg_ctl, &args).output()).await {
            Ok(Ok(out)) if out.status.success() => Ok(()),
            Ok(Ok(out)) => {
                // 若数据库已不在运行（postmaster.pid 不存在），视为已停止
                if !self.data_dir.join("postmaster.pid").exists() {
                    return Ok(());
                }
                Err(format!("pg_ctl stop 失败: {}", String::from_utf8_lossy(&out.stderr).trim()))
            }
            Ok(Err(e)) => Err(format!("执行 pg_ctl stop 失败: {}", e)),
            Err(_) => Err("pg_ctl stop 超时".into()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    fn temp_dir(tag: &str) -> PathBuf {
        static N: AtomicU64 = AtomicU64::new(0);
        let n = N.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!("cr-pg-test-{}-{}-{}", std::process::id(), n, tag));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn password_persists_reuses_long_password_and_sets_0600() {
        let dir = temp_dir("pw");
        let secret = dir.join("runtime/postgres.json");
        let pw1 = load_or_create_password(&secret).unwrap();
        assert!(pw1.len() >= 32);
        let pw2 = load_or_create_password(&secret).unwrap();
        assert_eq!(pw1, pw2);
        fs::write(&secret, r#"{"password":"short"}"#).unwrap();
        let pw3 = load_or_create_password(&secret).unwrap();
        assert_ne!(pw3, "short");
        assert!(pw3.len() >= 32);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(fs::metadata(&secret).unwrap().permissions().mode() & 0o777, 0o600);
        }
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn stale_postmaster_pid_cleaned_but_live_pid_rejected() {
        let dir = temp_dir("pid");
        let pid_file = dir.join("postmaster.pid");

        // 当前测试进程 pid 一定存活
        fs::write(&pid_file, format!("{}\n/tmp\n", std::process::id())).unwrap();
        let err = clear_stale_postmaster(&dir).unwrap_err();
        assert!(err.contains(&std::process::id().to_string()), "{err}");
        assert!(pid_file.exists(), "活进程 pid 文件不应删除");

        // 找一个确定不存在的 pid
        let mut dead_pid = 999_000_000;
        while process_exists(dead_pid) {
            dead_pid += 1;
        }
        fs::write(&pid_file, format!("{}\n", dead_pid)).unwrap();
        clear_stale_postmaster(&dir).unwrap();
        assert!(!pid_file.exists(), "死进程 pid 文件应被清理");

        fs::write(&pid_file, "not-a-pid\n").unwrap();
        clear_stale_postmaster(&dir).unwrap();
        assert!(!pid_file.exists());
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn db_name_whitelist_rejects_injection() {
        assert!(validate_db_name("crewrouter_desktop"));
        assert!(validate_db_name("db_1"));
        assert!(!validate_db_name(""));
        assert!(!validate_db_name("1abc"));
        assert!(!validate_db_name("db-name"));
        assert!(!validate_db_name("foo\"; DROP DATABASE postgres; --"));
        assert!(!validate_db_name("foo'bar"));
    }
}
