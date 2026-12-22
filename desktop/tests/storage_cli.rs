//! 真正启动编译后的 storage.exe 验收数据迁移 / 卸载清理（隔离临时目录，不触碰真实数据）。
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};

fn exe() -> &'static str {
    env!("CARGO_BIN_EXE_storage")
}

fn run(args: &[&str]) -> Output {
    Command::new(exe())
        .args(args)
        .output()
        .expect("run storage.exe")
}

fn write(root: &Path, rel: &str, content: &str) {
    let p = root.join(rel);
    fs::create_dir_all(p.parent().unwrap()).unwrap();
    fs::write(p, content).unwrap();
}

fn read(root: &Path, rel: &str) -> String {
    fs::read_to_string(root.join(rel)).unwrap()
}

fn fixture(base: &Path) {
    write(base, "login-webview/Cookies", "legacy-cookie");
    write(base, "login-webview-2/Cookies", "cookie-2");
    write(base, "login-webview-3/Local State", "cookie-3");
    write(
        base,
        "login-webview-4/EBWebView/Default/Cookies",
        "stale-cookie",
    );
    let accounts = r#"{"v":1,"last":"456","accounts":[{"uid":"123","name":"甲","profile":"login-webview"},{"uid":"456","name":"乙","profile":"login-webview-2"},{"uid":"789","name":"丙","profile":"login-webview-3"}]}"#;
    write(base, "accounts.json", accounts);
    app_db(&base.join("account-123/messages.db"));
    write(base, "account-456/config.json", r#"{"watched_gids":[1,2]}"#);
    app_db(&base.join("account-789/messages.db"));
    write(base, "account-789/config.json", "{}");
    write(base, "offline/preview/media/1", "media");
    write(
        base,
        "offline/preview/EBWebView/Default/Cookies",
        "preview-cookie",
    );
    write(base, "shell/EBWebView/Local State", "home-shell-state");
    write(base, "shell/EBWebView/Cache/data", "home-shell-cache");
    write(base, "accounts.json.bak", "backup");
    write(base, "keep.txt", "user file");
    write(base, "account-999/notes.txt", "not app data");
    write(base, "login-webview-notes", "ordinary file");
}

#[test]
fn cli_migrates_multiple_accounts_files_and_purges_cleanly() {
    let tmp = tempfile::tempdir().unwrap();
    let base = tmp.path().join("默认 数据");
    let dest = tmp.path().join("聊天 数据 新位置");
    fixture(&base);
    let accounts_before = read(&base, "accounts.json");

    let out = run(&["configure", base.to_str().unwrap(), dest.to_str().unwrap()]);
    assert!(
        out.status.success(),
        "stderr={}",
        String::from_utf8_lossy(&out.stderr)
    );

    for rel in [
        "login-webview/Cookies",
        "login-webview-2/Cookies",
        "login-webview-3/Local State",
        "login-webview-4/EBWebView/Default/Cookies",
        "account-123/messages.db",
        "account-456/config.json",
        "account-789/messages.db",
        "account-789/config.json",
        "offline/preview/media/1",
        "shell/EBWebView/Cache/data",
        "accounts.json.bak",
    ] {
        assert!(dest.join(rel).is_file(), "missing {rel}");
    }
    assert_eq!(read(&dest, "login-webview/Cookies"), "legacy-cookie");
    assert_eq!(read(&dest, "login-webview-2/Cookies"), "cookie-2");
    assert_eq!(read(&dest, "login-webview-3/Local State"), "cookie-3");
    assert_eq!(
        read(&dest, "login-webview-4/EBWebView/Default/Cookies"),
        "stale-cookie"
    );
    assert_eq!(read(&dest, "accounts.json"), accounts_before);
    assert!(dest.join("account-123/messages.db").is_file());
    assert_eq!(
        read(&dest, "account-456/config.json"),
        r#"{"watched_gids":[1,2]}"#
    );
    assert!(dest.join("account-789/messages.db").is_file());
    assert_eq!(read(&dest, "offline/preview/media/1"), "media");

    // 原目录保留无关文件与不属于应用的目录，且源数据在备份中保留（不是直接删掉唯一副本）
    assert_eq!(read(&base, "keep.txt"), "user file");
    assert_eq!(read(&base, "account-999/notes.txt"), "not app data");
    assert_eq!(read(&base, "login-webview-notes"), "ordinary file");
    let backups: Vec<PathBuf> = fs::read_dir(&base)
        .unwrap()
        .flatten()
        .map(|e| e.path())
        .filter(|p| {
            p.file_name()
                .unwrap()
                .to_string_lossy()
                .starts_with("WeiboChatDesk-backup-")
        })
        .collect();
    assert_eq!(backups.len(), 1);
    assert_eq!(read(&backups[0], "accounts.json"), accounts_before);
    assert_eq!(read(&backups[0], "login-webview-2/Cookies"), "cookie-2");

    // 再次 configure 到同一目录是幂等的；重启只需读 pointer
    let out = run(&["configure", base.to_str().unwrap(), dest.to_str().unwrap()]);
    assert!(out.status.success());
    let pointer: serde_json::Value =
        serde_json::from_str(&fs::read_to_string(base.join("desktop-location.json")).unwrap())
            .unwrap();
    assert_eq!(PathBuf::from(pointer["path"].as_str().unwrap()), dest);

    // 错误的 expected root 不得 purge
    let out = run(&["purge", base.to_str().unwrap(), base.to_str().unwrap()]);
    assert!(!out.status.success());
    assert!(dest.join("accounts.json").is_file());

    let out = run(&["purge", base.to_str().unwrap(), dest.to_str().unwrap()]);
    assert!(
        out.status.success(),
        "stderr={}",
        String::from_utf8_lossy(&out.stderr)
    );
    assert!(!dest.join("accounts.json").exists());
    assert!(!dest.join("login-webview").exists());
    assert!(!dest.join("login-webview-2").exists());
    assert!(!dest.join("login-webview-3").exists());
    assert!(!dest.join("login-webview-4").exists());
    assert!(!dest.join("account-123").exists());
    assert!(!dest.join("account-456").exists());
    assert!(!dest.join("account-789").exists());
    assert!(!dest.join("offline/preview").exists());
    assert!(!dest.join("shell").exists());
    assert!(!dest.join("accounts.json.bak").exists());
    assert!(!dest.join(".wcd-data").exists());
    assert!(!base.join("desktop-location.json").exists());
    assert_eq!(read(&base, "keep.txt"), "user file");
    assert_eq!(read(&base, "account-999/notes.txt"), "not app data");
    assert_eq!(read(&base, "login-webview-notes"), "ordinary file");
}

#[test]
fn cli_accounts_json_only_and_missing_login_dirs() {
    let tmp = tempfile::tempdir().unwrap();
    let base = tmp.path().join("base");
    let dest = tmp.path().join("dest");
    write(
        &base,
        "accounts.json",
        r#"{"v":1,"last":"123","accounts":[{"uid":"123","name":"甲","profile":"login-webview"}]}"#,
    );
    app_db(&base.join("account-123/messages.db"));
    write(&base, "keep.txt", "keep");
    // 目标目录非空：冲突检测拒绝迁移，源数据不动
    write(&dest, "occupied.txt", "other");
    let out = run(&["configure", base.to_str().unwrap(), dest.to_str().unwrap()]);
    assert!(!out.status.success());
    assert_eq!(
        read(&base, "accounts.json"),
        r#"{"v":1,"last":"123","accounts":[{"uid":"123","name":"甲","profile":"login-webview"}]}"#
    );
    assert_eq!(read(&dest, "occupied.txt"), "other");
    fs::remove_file(dest.join("occupied.txt")).unwrap();
    let out = run(&["configure", base.to_str().unwrap(), dest.to_str().unwrap()]);
    assert!(
        out.status.success(),
        "stderr={}",
        String::from_utf8_lossy(&out.stderr)
    );
    assert_eq!(
        read(&dest, "accounts.json"),
        r#"{"v":1,"last":"123","accounts":[{"uid":"123","name":"甲","profile":"login-webview"}]}"#
    );
    assert!(dest.join("account-123/messages.db").is_file());
    let out = run(&["purge", base.to_str().unwrap(), dest.to_str().unwrap()]);
    assert!(out.status.success());
    assert!(!dest.join("accounts.json").exists());
    assert_eq!(read(&base, "keep.txt"), "keep");
}

#[cfg(windows)]
#[test]
fn cli_failure_keeps_source_and_reports_locked_files() {
    use std::os::windows::fs::OpenOptionsExt;
    let tmp = tempfile::tempdir().unwrap();
    let base = tmp.path().join("base");
    let dest = tmp.path().join("dest");
    write(
        &base,
        "login-webview-2/EBWebView/Default/Cookies",
        "locked-cookie",
    );
    write(
        &base,
        "accounts.json",
        r#"{"v":1,"last":"1","accounts":[{"uid":"1","name":"甲","profile":"login-webview-2"}]}"#,
    );
    app_db(&base.join("account-1/messages.db"));
    let lock = fs::OpenOptions::new()
        .read(true)
        .share_mode(0)
        .open(base.join("login-webview-2/EBWebView/Default/Cookies"))
        .unwrap();
    // 源文件被占用：复制/校验失败必须非零退出，pointer 不变，源数据不丢
    let out = run(&["configure", base.to_str().unwrap(), dest.to_str().unwrap()]);
    assert!(!out.status.success());
    assert!(!out.stderr.is_empty());
    assert!(!base.join("desktop-location.json").exists());
    assert_eq!(
        read(&base, "accounts.json"),
        r#"{"v":1,"last":"1","accounts":[{"uid":"1","name":"甲","profile":"login-webview-2"}]}"#
    );
    assert!(base
        .join("login-webview-2/EBWebView/Default/Cookies")
        .is_file());
    drop(lock);
    assert_eq!(
        read(&base, "login-webview-2/EBWebView/Default/Cookies"),
        "locked-cookie"
    );

    // 迁移成功后锁定目标里的登录文件：purge 必须失败并报告，不能虚假成功
    let out = run(&["configure", base.to_str().unwrap(), dest.to_str().unwrap()]);
    assert!(
        out.status.success(),
        "stderr={}",
        String::from_utf8_lossy(&out.stderr)
    );
    let lock = fs::OpenOptions::new()
        .read(true)
        .share_mode(0)
        .open(dest.join("login-webview-2/EBWebView/Default/Cookies"))
        .unwrap();
    let out = run(&["purge", base.to_str().unwrap(), dest.to_str().unwrap()]);
    assert!(!out.status.success());
    assert!(!out.stderr.is_empty());
    assert!(dest
        .join("login-webview-2/EBWebView/Default/Cookies")
        .is_file());
    assert!(
        dest.join("desktop-location.json").exists() || base.join("desktop-location.json").exists()
    );
    drop(lock);
    let out = run(&["purge", base.to_str().unwrap(), dest.to_str().unwrap()]);
    assert!(
        out.status.success(),
        "stderr={}",
        String::from_utf8_lossy(&out.stderr)
    );
    assert!(!dest.join("login-webview-2").exists());
    assert!(!dest.join("accounts.json").exists());
    assert!(!base.join("desktop-location.json").exists());
}

#[cfg(windows)]
#[test]
fn cli_rejects_junction_login_dir_without_touching_target() {
    let tmp = tempfile::tempdir().unwrap();
    let base = tmp.path().join("base");
    let dest = tmp.path().join("dest");
    let outside = tmp.path().join("outside");
    write(&outside, "secret.txt", "outside user data");
    fs::create_dir_all(&base).unwrap();
    let status = Command::new("cmd")
        .args(["/C", "mklink", "/J"])
        .arg(base.join("login-webview"))
        .arg(&outside)
        .output()
        .unwrap();
    if !status.status.success() {
        // 某些受限环境不允许创建 junction：跳过，但正常权限下必须验证
        return;
    }
    write(&base, "accounts.json", r#"{"v":1,"last":"","accounts":[]}"#);
    let out = run(&["configure", base.to_str().unwrap(), dest.to_str().unwrap()]);
    assert!(!out.status.success(), "junction 不能当作普通登录目录迁移");
    assert_eq!(read(&outside, "secret.txt"), "outside user data");
    assert!(base.join("login-webview").exists());
    assert!(!dest.join("login-webview/Cookies").exists());
}

#[test]
fn cli_qa_reproduction_preserves_unowned_user_directories_and_files() {
    let tmp = tempfile::tempdir().unwrap();
    let base = tmp.path().join("基线 数据");
    let dest = tmp.path().join("迁移 目标");
    write(
        &base,
        "login-webview/EBWebView/Default/Cookies",
        "registered-fake",
    );
    write(
        &base,
        "login-webview-2/EBWebView/Default/Cookies",
        "registered-fake-2",
    );
    write(
        &base,
        "login-webview-personal/photos.txt",
        "personal-photos",
    );
    write(&base, "login-webview-backup/private.txt", "private-backup");
    write(&base, "login-webview-5/notes.txt", "plain-user-dir");
    app_db(&base.join("account-123/messages.db"));
    app_db(&base.join("account-456/messages.db"));
    write(&base, "account-999/notes.txt", "user-account-dir");
    write(&base, "shell/notes.txt", "shell-note");
    write(&base, "preview/photos.jpg", "preview-photo");
    write(&base, "offline/preview/user.txt", "offline-user");
    write(
        &base,
        "accounts.json",
        r#"{"v":1,"last":"123","accounts":[{"uid":"123","name":"甲","profile":"login-webview"},{"uid":"456","name":"乙","profile":"login-webview-2"}]}"#,
    );
    write(&base, "unrelated/keep.txt", "keep");
    // 同名普通文件（非目录）也不能被迁移/删除
    write(&base, "login-webview-6", "ordinary file");

    let before = [
        ("login-webview-personal/photos.txt", "personal-photos"),
        ("login-webview-backup/private.txt", "private-backup"),
        ("login-webview-5/notes.txt", "plain-user-dir"),
        ("account-999/notes.txt", "user-account-dir"),
        ("shell/notes.txt", "shell-note"),
        ("preview/photos.jpg", "preview-photo"),
        ("offline/preview/user.txt", "offline-user"),
        ("unrelated/keep.txt", "keep"),
        ("login-webview-6", "ordinary file"),
    ];
    let out = run(&["configure", base.to_str().unwrap(), dest.to_str().unwrap()]);
    assert!(
        out.status.success(),
        "stderr={}",
        String::from_utf8_lossy(&out.stderr)
    );
    // 已登记账号/登录目录和真实应用目录迁移成功
    assert_eq!(
        read(&dest, "login-webview/EBWebView/Default/Cookies"),
        "registered-fake"
    );
    assert_eq!(
        read(&dest, "login-webview-2/EBWebView/Default/Cookies"),
        "registered-fake-2"
    );
    assert!(dest.join("account-123/messages.db").is_file());
    assert!(dest.join("account-456/messages.db").is_file());
    // 未登记用户目录不允许被迁走；文件内容完全保留
    for (rel, content) in before {
        assert_eq!(read(&base, rel), content, "source changed: {rel}");
        assert!(!dest.join(rel).exists(), "user path was migrated: {rel}");
    }
    // 卸载清理只删已确认归属的应用数据，不碰用户目录/文件
    let out = run(&["purge", base.to_str().unwrap(), dest.to_str().unwrap()]);
    assert!(
        out.status.success(),
        "stderr={}",
        String::from_utf8_lossy(&out.stderr)
    );
    assert!(!dest.join("login-webview").exists());
    assert!(!dest.join("login-webview-2").exists());
    assert!(!dest.join("account-123").exists());
    assert!(!dest.join("account-456").exists());
    assert!(!dest.join("accounts.json").exists());
    for (rel, content) in before {
        assert_eq!(
            read(&base, rel),
            content,
            "user file changed after purge: {rel}"
        );
    }
}

#[test]
fn cli_corrupt_or_partial_accounts_stops_without_deleting_anything() {
    let tmp = tempfile::tempdir().unwrap();
    for (name, content) in [
        ("invalid json", b"{bad".as_slice()),
        ("empty", b"".as_slice()),
        ("wrong structure", b"[]".as_slice()),
        ("partial record", br#"{"v":1,"last":"123","accounts":[{"uid":"123","name":"A","profile":"login-webview"},{"uid":"bad","name":"x","profile":"login-webview-2"}]}"#.as_slice()),
        ("duplicate uid", br#"{"v":1,"last":"123","accounts":[{"uid":"123","name":"A","profile":"login-webview"},{"uid":"123","name":"B","profile":"login-webview-2"}]}"#.as_slice()),
        ("profile conflict", br#"{"v":1,"last":"123","accounts":[{"uid":"123","name":"A","profile":"login-webview"},{"uid":"456","name":"B","profile":"login-webview"}]}"#.as_slice()),
    ] {
        let root = tmp.path().join(name.replace(' ', "_"));
        let base = root.join("base");
        let dest = root.join("dest");
        write(&base, "accounts.json", &String::from_utf8_lossy(content));
        write(&base, "login-webview/EBWebView/Default/Cookies", "cookie");
        write(&base, "login-webview-personal/photos.txt", "user");
        write(&base, "keep.txt", "keep");
        let out = run(&["configure", base.to_str().unwrap(), dest.to_str().unwrap()]);
        assert!(!out.status.success(), "{name}: configure should fail");
        assert!(!out.stderr.is_empty(), "{name}: error should be reported");
        assert!(!base.join("desktop-location.json").exists(), "{name}");
        assert_eq!(read(&base, "login-webview/EBWebView/Default/Cookies"), "cookie");
        assert_eq!(read(&base, "login-webview-personal/photos.txt"), "user");
        assert_eq!(fs::read(base.join("accounts.json")).unwrap(), content, "{name}: corrupt original must be preserved");
    }
}

#[test]
fn cli_corrupt_marker_blocks_destructive_ops_and_preserves_data() {
    let tmp = tempfile::tempdir().unwrap();
    let base = tmp.path().join("base");
    let dest = tmp.path().join("dest");
    write(&base, "accounts.json", r#"{"v":1,"last":"","accounts":[]}"#);
    write(&base, "login-webview-2/EBWebView/Default/Cookies", "cookie");
    write(&base, "login-webview-2/.webochatdesk-owner.json", "{broken");
    write(
        &base,
        "login-webview-3/EBWebView/Default/Cookies",
        "cookie3",
    );
    let out = run(&["configure", base.to_str().unwrap(), dest.to_str().unwrap()]);
    assert!(!out.status.success());
    assert!(out.stderr.windows(4).any(|w| w == "归属".as_bytes()) || !out.stderr.is_empty());
    assert!(!base.join("desktop-location.json").exists());
    assert_eq!(
        read(&base, "login-webview-2/EBWebView/Default/Cookies"),
        "cookie"
    );
    assert_eq!(
        read(&base, "login-webview-3/EBWebView/Default/Cookies"),
        "cookie3"
    );
    assert!(!dest.join("login-webview-3").exists());
}

#[test]
fn cli_migration_backups_info_purge_and_unconfirmed_preserved() {
    let tmp = tempfile::tempdir().unwrap();
    let base = tmp.path().join("base");
    let dest1 = tmp.path().join("dest 1");
    let dest2 = tmp.path().join("dest 2");
    write(&base, "accounts.json", r#"{"v":1,"last":"","accounts":[]}"#);
    write(&base, "login-webview-2/EBWebView/Default/Cookies", "cookie");
    write(&base, "login-webview-personal/photos.txt", "user");
    // 名称相似的用户目录，永远不能自动删除
    write(
        &base,
        "WeiboChatDesk-backup-user/keep.txt",
        "user-backup-like",
    );
    let out = run(&["configure", base.to_str().unwrap(), dest1.to_str().unwrap()]);
    assert!(
        out.status.success(),
        "stderr={}",
        String::from_utf8_lossy(&out.stderr)
    );
    let out = run(&["configure", base.to_str().unwrap(), dest2.to_str().unwrap()]);
    assert!(
        out.status.success(),
        "stderr={}",
        String::from_utf8_lossy(&out.stderr)
    );
    // 两次迁移生成两个带标记备份（分别在 base、dest1），登记在 base/desktop-backups.json
    let backups: Vec<PathBuf> = [&base, &dest1]
        .iter()
        .flat_map(|root| fs::read_dir(root).unwrap().flatten().map(|e| e.path()))
        .filter(|p| {
            p.file_name()
                .unwrap()
                .to_string_lossy()
                .starts_with("WeiboChatDesk-backup-")
        })
        .filter(|p| p.file_name().unwrap().to_string_lossy() != "WeiboChatDesk-backup-user")
        .collect();
    assert_eq!(backups.len(), 2, "backups={backups:?}");
    for b in &backups {
        assert!(
            b.join(".webochatdesk-backup.json").is_file(),
            "missing marker in {}",
            b.display()
        );
    }
    let out = run(&[
        "backups-info",
        base.to_str().unwrap(),
        dest2.to_str().unwrap(),
    ]);
    assert!(
        out.status.success(),
        "stderr={}",
        String::from_utf8_lossy(&out.stderr)
    );
    let stdout = String::from_utf8_lossy(&out.stdout).to_string();
    assert!(stdout.contains("已确认历史迁移备份：2 个"), "{stdout}");
    assert!(stdout.contains("未登记或无法确认归属"), "{stdout}");
    // 清备份不得删当前数据、不得删名称相似用户目录
    let out = run(&[
        "purge-backups",
        base.to_str().unwrap(),
        dest2.to_str().unwrap(),
    ]);
    assert!(
        out.status.success(),
        "stderr={}",
        String::from_utf8_lossy(&out.stderr)
    );
    for b in &backups {
        assert!(!b.exists(), "backup still exists {}", b.display());
    }
    assert_eq!(
        read(&dest2, "login-webview-2/EBWebView/Default/Cookies"),
        "cookie"
    );
    assert!(dest2.join("accounts.json").is_file());
    assert_eq!(
        read(&base, "WeiboChatDesk-backup-user/keep.txt"),
        "user-backup-like"
    );
    assert_eq!(read(&base, "login-webview-personal/photos.txt"), "user");
    // 无登记备份时幂等成功
    let out = run(&[
        "purge-backups",
        base.to_str().unwrap(),
        dest2.to_str().unwrap(),
    ]);
    assert!(out.status.success());
}

#[test]
fn cli_backup_marker_corruption_or_junction_refuses_delete() {
    let tmp = tempfile::tempdir().unwrap();
    let base = tmp.path().join("base");
    let dest = tmp.path().join("dest");
    write(&base, "accounts.json", r#"{"v":1,"last":"","accounts":[]}"#);
    write(&base, "login-webview-2/EBWebView/Default/Cookies", "cookie");
    let out = run(&["configure", base.to_str().unwrap(), dest.to_str().unwrap()]);
    assert!(out.status.success());
    let backup = fs::read_dir(&base)
        .unwrap()
        .flatten()
        .map(|e| e.path())
        .find(|p| {
            p.file_name()
                .unwrap()
                .to_string_lossy()
                .starts_with("WeiboChatDesk-backup-")
        })
        .unwrap();
    // 损坏备份标记：拒绝删除并保留
    fs::write(backup.join(".webochatdesk-backup.json"), "{bad").unwrap();
    let out = run(&[
        "purge-backups",
        base.to_str().unwrap(),
        dest.to_str().unwrap(),
    ]);
    assert!(!out.status.success());
    assert!(!out.stderr.is_empty());
    assert!(backup.is_dir());
    assert_eq!(
        read(&backup, "login-webview-2/EBWebView/Default/Cookies"),
        "cookie"
    );
    // 恢复标记后替换为 Junction：不得跟随删除目标
    let outside = tmp.path().join("outside");
    write(&outside, "secret.txt", "outside");
    let saved = tmp.path().join("saved-backup");
    fs::rename(&backup, &saved).unwrap();
    let st = Command::new("cmd")
        .args(["/C", "mklink", "/J"])
        .arg(&backup)
        .arg(&outside)
        .output()
        .unwrap();
    if st.status.success() {
        let out = run(&[
            "purge-backups",
            base.to_str().unwrap(),
            dest.to_str().unwrap(),
        ]);
        assert!(!out.status.success());
        assert_eq!(read(&outside, "secret.txt"), "outside");
        assert!(backup.exists());
    }
}

#[cfg(windows)]
#[test]
fn cli_locked_backup_fails_honestly_and_retries() {
    use std::os::windows::fs::OpenOptionsExt;
    let tmp = tempfile::tempdir().unwrap();
    let base = tmp.path().join("base");
    let dest = tmp.path().join("dest");
    write(&base, "accounts.json", r#"{"v":1,"last":"","accounts":[]}"#);
    write(&base, "login-webview-2/EBWebView/Default/Cookies", "cookie");
    let out = run(&["configure", base.to_str().unwrap(), dest.to_str().unwrap()]);
    assert!(out.status.success());
    let backup = fs::read_dir(&base)
        .unwrap()
        .flatten()
        .map(|e| e.path())
        .find(|p| {
            p.file_name()
                .unwrap()
                .to_string_lossy()
                .starts_with("WeiboChatDesk-backup-")
        })
        .unwrap();
    let cookie = backup.join("login-webview-2/EBWebView/Default/Cookies");
    let lock = fs::OpenOptions::new()
        .read(true)
        .share_mode(0)
        .open(&cookie)
        .unwrap();
    let out = run(&[
        "purge-backups",
        base.to_str().unwrap(),
        dest.to_str().unwrap(),
    ]);
    assert!(!out.status.success());
    assert!(!out.stderr.is_empty());
    assert!(backup.is_dir());
    drop(lock);
    let out = run(&[
        "purge-backups",
        base.to_str().unwrap(),
        dest.to_str().unwrap(),
    ]);
    assert!(
        out.status.success(),
        "stderr={}",
        String::from_utf8_lossy(&out.stderr)
    );
    assert!(!backup.exists());
}

// ───────────────────────── 数据安全专项（P1-01 / P1-02） ─────────────────────────

fn sha256(path: &Path) -> String {
    use sha2::{Digest, Sha256};
    let mut f = fs::File::open(path).unwrap();
    let mut h = Sha256::new();
    std::io::copy(&mut f, &mut h).unwrap();
    h.finalize().iter().map(|b| format!("{b:02x}")).collect()
}

fn app_db(path: &Path) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    let c = rusqlite::Connection::open(path).unwrap();
    c.execute_batch(
        "CREATE TABLE config(key TEXT PRIMARY KEY, value TEXT NOT NULL DEFAULT '', updated_at INTEGER NOT NULL DEFAULT 0);
         CREATE TABLE groups(gid INTEGER PRIMARY KEY, name TEXT NOT NULL DEFAULT '');
         CREATE TABLE messages(id INTEGER PRIMARY KEY AUTOINCREMENT, mid TEXT NOT NULL UNIQUE, gid INTEGER NOT NULL,
             sender_id INTEGER NOT NULL DEFAULT 0, sender_name TEXT DEFAULT '', text TEXT DEFAULT '', created_at INTEGER NOT NULL);
         INSERT INTO messages(mid,gid,sender_id,sender_name,text,created_at) VALUES('m1',100,7,'甲','hi',1700000000000);",
    )
    .unwrap();
}

fn app_db_wal(path: &Path) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    let c = rusqlite::Connection::open(path).unwrap();
    c.execute_batch("PRAGMA journal_mode=WAL;").unwrap();
    c.execute_batch(
        "CREATE TABLE config(key TEXT PRIMARY KEY, value TEXT NOT NULL DEFAULT '', updated_at INTEGER NOT NULL DEFAULT 0);
         CREATE TABLE groups(gid INTEGER PRIMARY KEY, name TEXT NOT NULL DEFAULT '');
         CREATE TABLE messages(id INTEGER PRIMARY KEY AUTOINCREMENT, mid TEXT NOT NULL UNIQUE, gid INTEGER NOT NULL,
             sender_id INTEGER NOT NULL DEFAULT 0, sender_name TEXT DEFAULT '', text TEXT DEFAULT '', created_at INTEGER NOT NULL);
         INSERT INTO messages(mid,gid,sender_id,sender_name,text,created_at) VALUES('w1',100,7,'甲','wal-hi',1700000000000);",
    )
    .unwrap();
}

fn backups_under(root: &Path) -> Vec<PathBuf> {
    fs::read_dir(root)
        .unwrap()
        .flatten()
        .map(|e| e.path())
        .filter(|p| {
            p.file_name()
                .unwrap()
                .to_string_lossy()
                .starts_with("WeiboChatDesk-backup-")
        })
        .collect()
}

/// P1-01 原始复现：未登记的 account-789/media/photos.jpg、account-987/config.json 等必须原样保留。
#[test]
fn cli_p1_01_unregistered_generic_account_dirs_are_preserved() {
    let tmp = tempfile::tempdir().unwrap();
    let base = tmp.path().join("base");
    let dest = tmp.path().join("dest");
    write(
        &base,
        "accounts.json",
        r#"{"v":1,"last":"123","accounts":[{"uid":"123","name":"甲","profile":"login-webview"},{"uid":"456","name":"乙","profile":"login-webview-2"}]}"#,
    );
    write(&base, "login-webview-2/EBWebView/Default/Cookies", "fake");
    app_db(&base.join("account-123/messages.db"));
    app_db(&base.join("account-456/messages.db"));
    write(&base, "account-789/media/photos.jpg", "private-photo-bytes");
    write(
        &base,
        "account-987/config.json",
        r#"{"theme":"dark","owner":"me"}"#,
    );
    write(
        &base,
        "account-888/messages.db",
        "plain text not a database",
    );
    write(&base, "account-666/cache/blob.bin", "cache-bytes");
    write(&base, "account-555/profiles/p.json", "{}");
    write(&base, "login-webview-personal/photos.txt", "personal");
    write(&base, "shell/notes.txt", "shell-notes");
    let user_files = [
        "account-789/media/photos.jpg",
        "account-987/config.json",
        "account-888/messages.db",
        "account-666/cache/blob.bin",
        "account-555/profiles/p.json",
        "login-webview-personal/photos.txt",
        "shell/notes.txt",
    ];
    let before: Vec<(String, u64, String)> = user_files
        .iter()
        .map(|rel| {
            let p = base.join(rel);
            (
                (*rel).to_string(),
                fs::metadata(&p).unwrap().len(),
                sha256(&p),
            )
        })
        .collect();
    let db123 = sha256(&base.join("account-123/messages.db"));
    let db456 = sha256(&base.join("account-456/messages.db"));

    let out = run(&["configure", base.to_str().unwrap(), dest.to_str().unwrap()]);
    assert!(
        out.status.success(),
        "stderr={}",
        String::from_utf8_lossy(&out.stderr)
    );
    assert_eq!(sha256(&dest.join("account-123/messages.db")), db123);
    assert_eq!(sha256(&dest.join("account-456/messages.db")), db456);
    for (rel, len, hash) in &before {
        let p = base.join(rel);
        assert!(p.is_file(), "user file moved away: {rel}");
        assert_eq!(fs::metadata(&p).unwrap().len(), *len, "{rel}");
        assert_eq!(&sha256(&p), hash, "{rel}");
        assert!(!dest.join(rel).exists(), "user path migrated: {rel}");
    }
    // 卸载清理也不能碰这些用户文件
    let out = run(&["purge", base.to_str().unwrap(), dest.to_str().unwrap()]);
    assert!(
        out.status.success(),
        "stderr={}",
        String::from_utf8_lossy(&out.stderr)
    );
    assert!(!dest.join("account-123").exists());
    assert!(!dest.join("account-456").exists());
    assert!(!dest.join("accounts.json").exists());
    for (rel, len, hash) in &before {
        let p = base.join(rel);
        assert!(p.is_file(), "user file lost after purge: {rel}");
        assert_eq!(fs::metadata(&p).unwrap().len(), *len, "{rel}");
        assert_eq!(&sha256(&p), hash, "{rel}");
    }
}

/// 未登记目录即使堆了多个通用文件名（含伪 app 配置）也不得被认作应用数据。
#[test]
fn cli_unregistered_multi_generic_names_still_preserved() {
    let tmp = tempfile::tempdir().unwrap();
    let base = tmp.path().join("base");
    let dest = tmp.path().join("dest");
    write(&base, "accounts.json", r#"{"v":1,"last":"","accounts":[]}"#);
    write(&base, "account-444/messages.db", "plain");
    write(
        &base,
        "account-444/config.json",
        r#"{"watched_gids":[1,2],"send_enabled":true}"#,
    );
    write(&base, "account-444/media/a.jpg", "x");
    write(&base, "account-444/cache/b", "x");
    write(&base, "account-444/favorites/f.json", "{}");
    write(&base, "account-444/stickers/s.webp", "x");
    write(&base, "account-444/profiles/p.json", "{}");
    let hashes: Vec<String> = [
        "account-444/messages.db",
        "account-444/config.json",
        "account-444/media/a.jpg",
    ]
    .iter()
    .map(|r| sha256(&base.join(r)))
    .collect();
    let out = run(&["configure", base.to_str().unwrap(), dest.to_str().unwrap()]);
    assert!(
        out.status.success(),
        "stderr={}",
        String::from_utf8_lossy(&out.stderr)
    );
    assert!(!dest.join("account-444").exists());
    for (i, rel) in [
        "account-444/messages.db",
        "account-444/config.json",
        "account-444/media/a.jpg",
    ]
    .iter()
    .enumerate()
    {
        assert_eq!(sha256(&base.join(rel)), hashes[i], "{rel}");
    }
}

/// P1-02 原始复现：已登记账号混有用户文件时不得静默跳过——选择性迁移应用数据，用户文件原地保留。
#[test]
fn cli_p1_02_mixed_registered_account_selective_migration_and_purge() {
    let tmp = tempfile::tempdir().unwrap();
    let base = tmp.path().join("base");
    let dest = tmp.path().join("dest");
    write(
        &base,
        "accounts.json",
        r#"{"v":1,"last":"456","accounts":[{"uid":"123","name":"甲","profile":"login-webview"},{"uid":"456","name":"乙","profile":"login-webview-2"}]}"#,
    );
    write(&base, "login-webview-2/EBWebView/Default/Cookies", "fake");
    app_db_wal(&base.join("account-123/messages.db"));
    write(&base, "account-123/notes.txt", "user notes");
    write(
        &base,
        "account-123/config.json",
        r#"{"watched_gids":[100],"send_enabled":true,"db_path":"C:\\\\data\\\\messages.db","read_state_db":"C:\\\\data\\\\read.db","media_root":"C:\\\\data\\\\media"}"#,
    );
    write(&base, "account-123/media/pic.jpg", "media-bytes");
    // The image is an indexed legacy download, not a file inferred from its extension.
    rusqlite::Connection::open(base.join("account-123/messages.db"))
        .unwrap()
        .execute_batch(
            "ALTER TABLE messages ADD COLUMN media_local_path TEXT;
                        UPDATE messages SET media_local_path='pic.jpg';",
        )
        .unwrap();
    write(&base, "account-123/my-photos/private.jpg", "private-photo");
    app_db(&base.join("account-456/messages.db"));
    let db123 = sha256(&base.join("account-123/messages.db"));
    let winfo = sha256(&base.join("account-123/media/pic.jpg"));
    let notes = sha256(&base.join("account-123/notes.txt"));
    let private = sha256(&base.join("account-123/my-photos/private.jpg"));

    let out = run(&["configure", base.to_str().unwrap(), dest.to_str().unwrap()]);
    assert!(
        out.status.success(),
        "stderr={}",
        String::from_utf8_lossy(&out.stderr)
    );
    // 结果 A：迁移成功、应用数据完整、用户文件保留、指针切换
    assert_eq!(sha256(&dest.join("account-123/messages.db")), db123);
    assert_eq!(sha256(&dest.join("account-123/media/pic.jpg")), winfo);
    assert!(dest.join("account-123/config.json").is_file());
    assert!(dest.join("account-456/messages.db").is_file());
    assert!(!dest.join("account-123/notes.txt").exists());
    assert!(!dest.join("account-123/my-photos").exists());
    assert_eq!(sha256(&base.join("account-123/notes.txt")), notes);
    assert_eq!(
        sha256(&base.join("account-123/my-photos/private.jpg")),
        private
    );
    assert!(!base.join("account-123/messages.db").exists());
    assert!(!base.join("account-123/config.json").exists());
    let pointer: serde_json::Value =
        serde_json::from_str(&fs::read_to_string(base.join("desktop-location.json")).unwrap())
            .unwrap();
    assert_eq!(PathBuf::from(pointer["path"].as_str().unwrap()), dest);
    let backups = backups_under(&base);
    assert_eq!(backups.len(), 1);
    assert_eq!(
        sha256(&backups[0].join("account-123/messages.db")),
        db123,
        "原始数据必须留档"
    );
    assert!(!backups[0].join("account-123/notes.txt").exists());
    // 提示信息说明有额外文件被保留（非敏感、可理解）
    let stderr = String::from_utf8_lossy(&out.stderr).to_string();
    assert!(
        stderr.contains("account-123") && stderr.contains("notes.txt"),
        "{stderr}"
    );

    // 清理：应用数据删除，用户文件仍在
    let out = run(&["purge", base.to_str().unwrap(), dest.to_str().unwrap()]);
    assert!(
        out.status.success(),
        "stderr={}",
        String::from_utf8_lossy(&out.stderr)
    );
    assert!(!dest.join("accounts.json").exists());
    assert!(!dest.join("account-123/messages.db").exists());
    assert!(!dest.join("account-456").exists());
    assert_eq!(sha256(&base.join("account-123/notes.txt")), notes);
    assert_eq!(
        sha256(&base.join("account-123/my-photos/private.jpg")),
        private
    );
    assert!(!base.join("desktop-location.json").exists());
}

/// 混合目录在目标侧（清理阶段）同样只删应用数据，用户文件保留；锁定失败要如实报错并可重试。
#[test]
fn cli_mixed_purge_partial_failure_and_retry() {
    let tmp = tempfile::tempdir().unwrap();
    let base = tmp.path().join("base");
    let dest = tmp.path().join("dest");
    write(
        &base,
        "accounts.json",
        r#"{"v":1,"last":"123","accounts":[{"uid":"123","name":"甲","profile":"login-webview"}]}"#,
    );
    write(&base, "login-webview/EBWebView/Default/Cookies", "cookie");
    app_db(&base.join("account-123/messages.db"));
    let out = run(&["configure", base.to_str().unwrap(), dest.to_str().unwrap()]);
    assert!(
        out.status.success(),
        "stderr={}",
        String::from_utf8_lossy(&out.stderr)
    );
    // 在目标账号目录里加一个用户文件，并锁住数据库文件
    write(&dest, "account-123/notes.txt", "user file in dest");
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        let lock = fs::OpenOptions::new()
            .read(true)
            .share_mode(0)
            .open(dest.join("account-123/messages.db"))
            .unwrap();
        let out = run(&["purge", base.to_str().unwrap(), dest.to_str().unwrap()]);
        assert!(!out.status.success());
        assert!(!out.stderr.is_empty());
        assert!(dest.join("account-123/messages.db").is_file());
        assert!(
            base.join("desktop-location.json").exists()
                || dest.join("desktop-location.json").exists()
        );
        assert_eq!(read(&dest, "account-123/notes.txt"), "user file in dest");
        drop(lock);
    }
    let out = run(&["purge", base.to_str().unwrap(), dest.to_str().unwrap()]);
    assert!(
        out.status.success(),
        "stderr={}",
        String::from_utf8_lossy(&out.stderr)
    );
    assert!(!dest.join("account-123/messages.db").exists());
    assert_eq!(read(&dest, "account-123/notes.txt"), "user file in dest");
    assert!(!dest.join("accounts.json").exists());
}

/// 外部自定义数据库路径（config.db_path 指向数据目录之外）不得被移动/改动；账号目录本身正常迁移。
#[test]
fn cli_external_db_path_is_not_touched() {
    let tmp = tempfile::tempdir().unwrap();
    let base = tmp.path().join("base");
    let dest = tmp.path().join("dest");
    let ext_dir = tmp.path().join("external");
    fs::create_dir_all(&ext_dir).unwrap();
    let ext_db = ext_dir.join("custom-chat.db");
    app_db(&ext_db);
    let ext_hash = sha256(&ext_db);
    write(
        &base,
        "accounts.json",
        r#"{"v":1,"last":"123","accounts":[{"uid":"123","name":"甲","profile":"login-webview"}]}"#,
    );
    write(
        &base,
        "account-123/config.json",
        &format!(
            r#"{{"watched_gids":[1],"db_path":"{}"}}"#,
            ext_db.to_string_lossy().replace('\\', "\\\\")
        ),
    );
    let out = run(&["configure", base.to_str().unwrap(), dest.to_str().unwrap()]);
    assert!(
        out.status.success(),
        "stderr={}",
        String::from_utf8_lossy(&out.stderr)
    );
    assert!(ext_db.is_file(), "外部数据库不得移动");
    assert_eq!(sha256(&ext_db), ext_hash);
    assert!(dest.join("account-123/config.json").is_file());
    let out = run(&["purge", base.to_str().unwrap(), dest.to_str().unwrap()]);
    assert!(
        out.status.success(),
        "stderr={}",
        String::from_utf8_lossy(&out.stderr)
    );
    assert!(ext_db.is_file());
    assert_eq!(sha256(&ext_db), ext_hash);
}

/// 新账号尚无数据库（目录为空/不存在/只有 config）属于正常；WAL+SHM 文件要一并迁移。
#[test]
fn cli_new_account_without_db_and_wal_shm_files_migrate() {
    let tmp = tempfile::tempdir().unwrap();
    let base = tmp.path().join("base");
    let dest = tmp.path().join("dest");
    write(
        &base,
        "accounts.json",
        r#"{"v":1,"last":"456","accounts":[{"uid":"123","name":"甲","profile":"login-webview"},{"uid":"456","name":"乙","profile":"login-webview-2"},{"uid":"789","name":"丙","profile":"login-webview-3"}]}"#,
    );
    write(&base, "account-123/config.json", r#"{"watched_gids":[]}"#);
    // account-456 目录不存在（完全新账号）
    app_db(&base.join("account-789/messages.db"));
    write(&base, "account-789/messages.db-wal", "wal-bytes");
    write(&base, "account-789/messages.db-shm", "shm-bytes");
    let h = sha256(&base.join("account-789/messages.db"));
    let out = run(&["configure", base.to_str().unwrap(), dest.to_str().unwrap()]);
    assert!(
        out.status.success(),
        "stderr={}",
        String::from_utf8_lossy(&out.stderr)
    );
    assert!(dest.join("account-123/config.json").is_file());
    assert!(!dest.join("account-456").exists());
    assert_eq!(sha256(&dest.join("account-789/messages.db")), h);
    assert_eq!(read(&dest, "account-789/messages.db-wal"), "wal-bytes");
    assert_eq!(read(&dest, "account-789/messages.db-shm"), "shm-bytes");
    let out = run(&["purge", base.to_str().unwrap(), dest.to_str().unwrap()]);
    assert!(
        out.status.success(),
        "stderr={}",
        String::from_utf8_lossy(&out.stderr)
    );
    assert!(!dest.join("account-789").exists());
}

/// 数据库被占用的已登记账号：明确失败、退出码非零、指针不变、原数据完整；释放后重试成功。
#[test]
fn cli_busy_database_fails_cleanly_and_retry_succeeds() {
    let tmp = tempfile::tempdir().unwrap();
    let base = tmp.path().join("base");
    let dest = tmp.path().join("dest");
    write(
        &base,
        "accounts.json",
        r#"{"v":1,"last":"123","accounts":[{"uid":"123","name":"甲","profile":"login-webview"}]}"#,
    );
    app_db(&base.join("account-123/messages.db"));
    let db = base.join("account-123/messages.db");
    let before = sha256(&db);
    let hold = rusqlite::Connection::open(&db).unwrap();
    hold.busy_timeout(std::time::Duration::from_millis(50))
        .unwrap();
    hold.execute_batch("BEGIN EXCLUSIVE; UPDATE messages SET text = text;")
        .unwrap();
    let out = run(&["configure", base.to_str().unwrap(), dest.to_str().unwrap()]);
    assert!(!out.status.success(), "占用时必须失败");
    let stderr = String::from_utf8_lossy(&out.stderr).to_string();
    assert!(stderr.contains("messages.db"), "{stderr}");
    assert!(!base.join("desktop-location.json").exists());
    assert_eq!(sha256(&db), before);
    assert!(!dest.join("account-123").exists());
    drop(hold);
    let out = run(&["configure", base.to_str().unwrap(), dest.to_str().unwrap()]);
    assert!(
        out.status.success(),
        "stderr={}",
        String::from_utf8_lossy(&out.stderr)
    );
    assert_eq!(sha256(&dest.join("account-123/messages.db")), before);
}

/// 旧版没有 accounts.json 的真实账号数据库（靠 SQLite 结构证据）也要能迁移。
#[test]
fn cli_legacy_no_registry_real_db_still_migrates() {
    let tmp = tempfile::tempdir().unwrap();
    let base = tmp.path().join("base");
    let dest = tmp.path().join("dest");
    app_db(&base.join("account-456/messages.db"));
    write(
        &base,
        "account-456/config.json",
        r#"{"watched_gids":[100],"send_enabled":true,"db_path":"C:\\\\x\\\\messages.db","media_root":"C:\\\\x\\\\media"}"#,
    );
    write(&base, "account-456/notes.txt", "user file");
    let h = sha256(&base.join("account-456/messages.db"));
    let out = run(&["configure", base.to_str().unwrap(), dest.to_str().unwrap()]);
    assert!(
        out.status.success(),
        "stderr={}",
        String::from_utf8_lossy(&out.stderr)
    );
    assert_eq!(sha256(&dest.join("account-456/messages.db")), h);
    assert!(!dest.join("account-456/notes.txt").exists());
    assert_eq!(read(&base, "account-456/notes.txt"), "user file");
}

/// 账号归属标记损坏 / 类型不符：必须报错停止，不得迁移/删除，原数据完整。
#[test]
fn cli_corrupt_account_marker_stops() {
    let tmp = tempfile::tempdir().unwrap();
    let base = tmp.path().join("base");
    let dest = tmp.path().join("dest");
    write(&base, "accounts.json", r#"{"v":1,"last":"","accounts":[]}"#);
    app_db(&base.join("account-321/messages.db"));
    write(&base, "account-321/.webochatdesk-owner.json", "{broken");
    let h = sha256(&base.join("account-321/messages.db"));
    let out = run(&["configure", base.to_str().unwrap(), dest.to_str().unwrap()]);
    assert!(!out.status.success());
    assert!(!out.stderr.is_empty());
    assert!(!base.join("desktop-location.json").exists());
    assert_eq!(sha256(&base.join("account-321/messages.db")), h);
    assert!(!dest.join("account-321").exists());
}

/// rc46 复现：未登记目录 config.json（照片管理类通用路径配置）+ media/photos.jpg 不再被认作应用数据。
#[test]
fn cli_photo_config_plus_media_is_user_data() {
    let tmp = tempfile::tempdir().unwrap();
    let base = tmp.path().join("base");
    let dest = tmp.path().join("dest");
    write(&base, "accounts.json", r#"{"v":1,"last":"","accounts":[]}"#);
    write(&base, "account-789/media/photos.jpg", "private-photo");
    write(
        &base,
        "account-789/config.json",
        r#"{"db_path":"photos.db","media_root":"media","cache_root":"cache"}"#,
    );
    write(&base, "account-988/cache/x.bin", "x");
    write(
        &base,
        "account-988/config.json",
        r#"{"db_path":"photos.db","media_root":"media","cache_root":"cache"}"#,
    );
    write(&base, "account-977/profiles/p.json", "{}");
    write(
        &base,
        "account-977/config.json",
        r#"{"db_path":"photos.db","media_root":"media"}"#,
    );
    let photo = sha256(&base.join("account-789/media/photos.jpg"));
    let cfg = sha256(&base.join("account-789/config.json"));
    let out = run(&["configure", base.to_str().unwrap(), dest.to_str().unwrap()]);
    assert!(
        out.status.success(),
        "stderr={}",
        String::from_utf8_lossy(&out.stderr)
    );
    for d in ["account-789", "account-988", "account-977"] {
        assert!(!dest.join(d).exists(), "{d} 不得被迁移");
        assert!(base.join(d).is_dir(), "{d} 必须保留");
    }
    assert_eq!(sha256(&base.join("account-789/media/photos.jpg")), photo);
    assert_eq!(sha256(&base.join("account-789/config.json")), cfg);
    let out = run(&["purge", base.to_str().unwrap(), dest.to_str().unwrap()]);
    assert!(
        out.status.success(),
        "stderr={}",
        String::from_utf8_lossy(&out.stderr)
    );
    assert_eq!(sha256(&base.join("account-789/media/photos.jpg")), photo);
    assert_eq!(sha256(&base.join("account-789/config.json")), cfg);
    assert!(base.join("account-988/cache/x.bin").is_file());
    assert!(base.join("account-977/profiles/p.json").is_file());
}

/// rc46 复现：已登记登录目录混有用户文件（WebView Cookies + personal.txt）-> 迁移/清理都必须安全中止并明确报错，
/// 不能静默跳过（返回 0 但 Cookie 留在原地），也不能整目录递归删除。
#[test]
fn cli_mixed_registered_login_dir_stops_cleanly() {
    let tmp = tempfile::tempdir().unwrap();
    let base = tmp.path().join("base");
    let dest = tmp.path().join("dest");
    write(
        &base,
        "accounts.json",
        r#"{"v":1,"last":"123","accounts":[{"uid":"123","name":"A","profile":"login-webview-2"},{"uid":"456","name":"B","profile":"login-webview"}]}"#,
    );
    write(
        &base,
        "login-webview-2/EBWebView/Default/Network/Cookies",
        "cookies-2",
    );
    write(&base, "login-webview-2/personal.txt", "user personal file");
    write(
        &base,
        "login-webview/EBWebView/Default/Network/Cookies",
        "cookies-1",
    );
    app_db(&base.join("account-123/messages.db"));
    app_db(&base.join("account-456/messages.db"));
    let before_cookie = sha256(&base.join("login-webview-2/EBWebView/Default/Network/Cookies"));
    let before_personal = sha256(&base.join("login-webview-2/personal.txt"));
    let out = run(&["configure", base.to_str().unwrap(), dest.to_str().unwrap()]);
    assert!(
        !out.status.success(),
        "混合登录目录必须中止迁移，不能返回成功"
    );
    let stderr = String::from_utf8_lossy(&out.stderr).to_string();
    assert!(stderr.contains("login-webview-2"), "{stderr}");
    assert!(stderr.contains("personal.txt"), "{stderr}");
    assert!(!base.join("desktop-location.json").exists());
    assert_eq!(
        sha256(&base.join("login-webview-2/EBWebView/Default/Network/Cookies")),
        before_cookie
    );
    assert_eq!(
        sha256(&base.join("login-webview-2/personal.txt")),
        before_personal
    );
    assert!(!dest.join("login-webview-2").exists());
    assert!(base.join("account-123/messages.db").is_file());

    // 仅在 base 内标记数据根（dest==base）后执行 purge：同样必须失败并保留所有文件
    let out = run(&["configure", base.to_str().unwrap(), base.to_str().unwrap()]);
    assert!(
        out.status.success(),
        "stderr={}",
        String::from_utf8_lossy(&out.stderr)
    );
    let out = run(&["purge", base.to_str().unwrap(), base.to_str().unwrap()]);
    assert!(!out.status.success(), "混合登录目录必须中止清理");
    let stderr = String::from_utf8_lossy(&out.stderr).to_string();
    assert!(stderr.contains("login-webview-2"), "{stderr}");
    assert_eq!(
        sha256(&base.join("login-webview-2/EBWebView/Default/Network/Cookies")),
        before_cookie
    );
    assert_eq!(
        sha256(&base.join("login-webview-2/personal.txt")),
        before_personal
    );
    assert!(base.join("account-123/messages.db").is_file());
    assert!(base.join("desktop-location.json").exists());
}

/// rc46 复现：历史备份里被加入用户文件 -> purge-backups 必须拒绝清理并保留该文件与备份；
/// 备份清单存在且缺清单的旧备份默认保留。
#[test]
fn cli_backup_with_added_user_file_is_protected() {
    let tmp = tempfile::tempdir().unwrap();
    let base = tmp.path().join("base");
    let dest = tmp.path().join("dest");
    write(
        &base,
        "accounts.json",
        r#"{"v":1,"last":"123","accounts":[{"uid":"123","name":"A","profile":"login-webview"}]}"#,
    );
    write(
        &base,
        "login-webview/EBWebView/Default/Network/Cookies",
        "c",
    );
    app_db(&base.join("account-123/messages.db"));
    let out = run(&["configure", base.to_str().unwrap(), dest.to_str().unwrap()]);
    assert!(
        out.status.success(),
        "stderr={}",
        String::from_utf8_lossy(&out.stderr)
    );
    let backups = backups_under(&base);
    assert_eq!(backups.len(), 1);
    let backup = &backups[0];
    assert!(
        backup.join(".webochatdesk-backup-manifest.json").is_file(),
        "备份清单缺失"
    );
    // 用户后来往备份里加了私人文件
    write(backup, "account-123/personal.txt", "private file in backup");
    let out = run(&[
        "purge-backups",
        base.to_str().unwrap(),
        dest.to_str().unwrap(),
    ]);
    assert!(!out.status.success(), "含新增文件的备份不得被清理");
    let stderr = String::from_utf8_lossy(&out.stderr).to_string();
    assert!(
        stderr.contains("personal.txt") || stderr.contains("新增"),
        "{stderr}"
    );
    assert_eq!(
        read(backup, "account-123/personal.txt"),
        "private file in backup"
    );
    assert!(
        backup.join("account-123/messages.db").is_file(),
        "备份不得被部分删除"
    );
    // 移除用户文件后才可清理成功
    fs::remove_file(backup.join("account-123/personal.txt")).unwrap();
    let out = run(&[
        "purge-backups",
        base.to_str().unwrap(),
        dest.to_str().unwrap(),
    ]);
    assert!(
        out.status.success(),
        "stderr={}",
        String::from_utf8_lossy(&out.stderr)
    );
    assert!(!backup.exists());

    // 旧版无清单备份：默认保留、拒绝清理并说明原因
    let base2 = tmp.path().join("base2");
    let dest2 = tmp.path().join("dest2");
    write(
        &base2,
        "accounts.json",
        r#"{"v":1,"last":"123","accounts":[{"uid":"123","name":"A","profile":"login-webview"}]}"#,
    );
    write(
        &base2,
        "login-webview/EBWebView/Default/Network/Cookies",
        "c",
    );
    let out = run(&[
        "configure",
        base2.to_str().unwrap(),
        dest2.to_str().unwrap(),
    ]);
    assert!(out.status.success());
    let b2 = backups_under(&base2);
    assert_eq!(b2.len(), 1);
    fs::remove_file(b2[0].join(".webochatdesk-backup-manifest.json")).unwrap();
    let out = run(&[
        "purge-backups",
        base2.to_str().unwrap(),
        dest2.to_str().unwrap(),
    ]);
    assert!(!out.status.success(), "无清单的旧备份不得清理");
    assert!(b2[0].is_dir(), "旧备份必须保留");
    let stderr = String::from_utf8_lossy(&out.stderr).to_string();
    assert!(stderr.contains("清单"), "{stderr}");
}

/// 深层用户文件 / 文本伪装数据库 / WebView 深层异类文件：必须冲突中止并原样保留。
#[test]
fn cli_deep_user_files_fake_db_and_webview_intruders_are_protected() {
    let tmp = tempfile::tempdir().unwrap();
    let base = tmp.path().join("base");
    let dest = tmp.path().join("dest");
    write(
        &base,
        "accounts.json",
        r#"{"v":1,"last":"123","accounts":[{"uid":"123","name":"A","profile":"login-webview-2"},{"uid":"456","name":"B","profile":"login-webview"}]}"#,
    );
    write(
        &base,
        "login-webview-2/EBWebView/Default/Network/Cookies",
        "c2",
    );
    write(
        &base,
        "login-webview/EBWebView/Default/Network/Cookies",
        "c1",
    );
    app_db(&base.join("account-123/messages.db"));
    app_db(&base.join("account-456/messages.db"));
    // 各类深层私人文件/伪装
    write(&base, "account-123/cache/private.txt", "private cache file");
    write(
        &base,
        "account-789/media/images/private.jpg",
        "unregistered media dir",
    );
    write(
        &base,
        "account-988/messages.db",
        "plain text pretending to be db",
    );
    write(
        &base,
        "accounts.json",
        r#"{"v":1,"last":"123","accounts":[{"uid":"123","name":"A","profile":"login-webview-2"},{"uid":"456","name":"B","profile":"login-webview"},{"uid":"988","name":"C","profile":"login-webview-3"}]}"#,
    );
    write(&base, "login-webview-3/Cookies", "c3");
    let cache_file = sha256(&base.join("account-123/cache/private.txt"));
    let fake_db = sha256(&base.join("account-988/messages.db"));
    let out = run(&["configure", base.to_str().unwrap(), dest.to_str().unwrap()]);
    assert!(!out.status.success(), "深层私人文件必须冲突中止");
    let stderr = String::from_utf8_lossy(&out.stderr).to_string();
    assert!(stderr.contains("cache/private.txt"), "{stderr}");
    assert_eq!(
        sha256(&base.join("account-123/cache/private.txt")),
        cache_file
    );
    assert_eq!(sha256(&base.join("account-988/messages.db")), fake_db);
    assert!(base.join("account-123/messages.db").is_file());
    assert!(!base.join("desktop-location.json").exists());
    assert!(!dest.join("account-123").exists());

    // 移除深层私人文件后，文本伪装的 messages.db 仍然拦下
    fs::remove_file(base.join("account-123/cache/private.txt")).unwrap();
    let out = run(&["configure", base.to_str().unwrap(), dest.to_str().unwrap()]);
    assert!(!out.status.success(), "文本伪装的 messages.db 必须冲突中止");
    let stderr = String::from_utf8_lossy(&out.stderr).to_string();
    assert!(
        stderr.contains("account-988") && stderr.contains("messages.db"),
        "{stderr}"
    );
    assert_eq!(sha256(&base.join("account-988/messages.db")), fake_db);

    // 再把 988 移出登记 -> 正常迁移，仅保留未登记 988 与 789 的私人文件
    write(
        &base,
        "accounts.json",
        r#"{"v":1,"last":"123","accounts":[{"uid":"123","name":"A","profile":"login-webview-2"},{"uid":"456","name":"B","profile":"login-webview"}]}"#,
    );
    let out = run(&["configure", base.to_str().unwrap(), dest.to_str().unwrap()]);
    assert!(
        out.status.success(),
        "stderr={}",
        String::from_utf8_lossy(&out.stderr)
    );
    assert!(dest.join("account-123/messages.db").is_file());
    assert_eq!(sha256(&base.join("account-988/messages.db")), fake_db);
    assert!(base.join("account-789/media/images/private.jpg").is_file());
    assert!(!dest.join("account-988").exists());
    assert!(!dest.join("account-789").exists());
}

#[test]
fn indexed_downloads_relocate_and_private_files_block_cleanup() {
    let tmp = tempfile::tempdir().unwrap();
    let base = tmp.path().join("old");
    let dest = tmp.path().join("new");
    let acc = base.join("account-123");
    let db = acc.join("messages.db");

    write(&acc,"config.json",&serde_json::json!({"db_path":db, "media_root":acc.join("media"), "read_state_db":acc.join("read.db")}).to_string());
    let media = "100/报告.pdf";
    let pdf = acc.join("media").join(media);
    write(&acc, "media/100/报告.pdf", "pdf");
    {
        let conn = rusqlite::Connection::open(&db).unwrap();
        conn.execute_batch(include_str!("../core/src/schema.sql"))
            .unwrap();
        conn.execute_batch("INSERT INTO messages(mid,gid,created_at,saved_at,text) VALUES('doc',100,1,1,'fixture');").unwrap();
        conn.execute(
            "UPDATE messages SET media_local_path=?",
            [pdf.to_str().unwrap()],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO media_files(fid,local_path,created_at) VALUES('doc',?,1)",
            [pdf.to_str().unwrap()],
        )
        .unwrap();
    }
    let original = sha256(&db);
    let args = ["configure", base.to_str().unwrap(), dest.to_str().unwrap()];
    for name in [
        "media/100/unindexed.jpg",
        "profiles/personal/diary.md",
        "cache/images/private.txt",
    ] {
        write(&acc, name, "private");
        assert!(!run(&args).status.success());
        assert_eq!(read(&acc, name), "private");
        assert_eq!(sha256(&db), original);
        fs::remove_file(acc.join(name)).unwrap();
        if !name.starts_with("media") {
            fs::remove_dir(acc.join(name).parent().unwrap()).unwrap();
        }
    }
    let out = run(&args);
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    let moved = dest.join("account-123");
    let cfg: serde_json::Value = serde_json::from_str(&read(&moved, "config.json")).unwrap();
    assert_eq!(cfg["db_path"], "messages.db");
    {
        let conn = rusqlite::Connection::open(moved.join("messages.db")).unwrap();
        assert_eq!(
            conn.query_row(
                "SELECT count(*) FROM messages_fts WHERE messages_fts MATCH 'fixture'",
                [],
                |r| r.get::<_, i64>(0)
            )
            .unwrap(),
            1
        );
        for sql in [
            "SELECT media_local_path FROM messages",
            "SELECT local_path FROM media_files",
        ] {
            let key: String = conn.query_row(sql, [], |r| r.get(0)).unwrap();
            assert_eq!(key, media);
            assert_eq!(read(&moved.join("media"), &key), "pdf");
        }
    }
    assert_eq!(
        sha256(&backups_under(&base)[0].join("account-123/messages.db")),
        original
    );
    write(&moved, "media/100/family.jpg", "private");
    let purge = ["purge", base.to_str().unwrap(), dest.to_str().unwrap()];
    assert!(!run(&purge).status.success());
    assert_eq!(read(&moved, "media/100/family.jpg"), "private");
    fs::remove_file(moved.join("media/100/family.jpg")).unwrap();
    assert!(run(&purge).status.success());
}
