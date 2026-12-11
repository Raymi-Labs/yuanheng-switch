#![cfg(target_os = "macos")]

use std::{fs, net::TcpListener, os::unix::fs::PermissionsExt, path::Path, process::Command};

// Real Core / real EACCES, with a private home, database and port. launchctl is
// replaced in the child's PATH; even a regression cannot bootstrap a user job.
#[test]
fn permission_denied_core_survives_launcher_and_stops_only_its_own_pid() {
    if unsafe { libc::geteuid() } == 0 {
        return;
    } // root can write a 0555 directory
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().canonicalize().unwrap();
    let config = root.join("config with spaces");
    let agents = root.join("Library/LaunchAgents");
    fs::create_dir_all(&config).unwrap();
    fs::create_dir_all(&agents).unwrap();
    fs::set_permissions(&agents, fs::Permissions::from_mode(0o555)).unwrap();
    let stub = root.join("launchctl");
    fs::write(&stub, "#!/bin/sh\nif [ \"$1\" = print ]; then echo 'Could not find service \"com.nanashiwang.yuanhengswitch.core\"' >&2; exit 113; fi\nexit 1\n").unwrap();
    fs::set_permissions(&stub, fs::Permissions::from_mode(0o755)).unwrap();
    let cli = |action: &str| {
        Command::new(env!("CARGO_BIN_EXE_yuanheng-core"))
            .env_clear()
            .env("HOME", &root)
            .env("YUANHENG_SWITCH_TEST_HOME", &root)
            .env("PATH", &root)
            .arg(action)
            .arg("--config-dir")
            .arg(&config)
            .output()
            .unwrap()
    };
    let runtime = config.join("core/runtime.json");
    let read_record =
        || serde_json::from_slice::<serde_json::Value>(&fs::read(&runtime).unwrap()).unwrap();
    assert!(!cli("status").status.success()); // initializes only the fixture DB
    let port = TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    let db = rusqlite::Connection::open(config.join("yuanheng-switch.db")).unwrap();
    db.execute(
        "UPDATE proxy_config SET listen_address='127.0.0.1',listen_port=?1",
        [port],
    )
    .unwrap();
    drop(db);
    let start = cli("start");
    assert!(
        start.status.success(),
        "{}",
        String::from_utf8_lossy(&start.stderr)
    );
    let record = read_record();
    // Emergency cleanup even if a later assertion fails. Signal our test Core
    // via its own authenticated management port, never a PID from disk.
    struct Cleanup<'a>(&'a Path, u16);
    impl Drop for Cleanup<'_> {
        fn drop(&mut self) {
            use std::{io::Write, net::TcpStream};
            if let (Ok(token), Ok(mut socket)) = (
                fs::read_to_string(self.0.join("core/admin.token")),
                TcpStream::connect(("127.0.0.1", self.1)),
            ) {
                let _ = write!(socket, "POST /__yuanheng/core/shutdown HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer {}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n", token.trim());
            }
        }
    }
    let _cleanup = Cleanup(&config, port);
    assert_eq!(record["port"], port);
    assert!(record["detachedIdentity"].is_array());
    assert!(cli("recover").status.success());
    assert_eq!(read_record()["pid"], record["pid"]);
    let stop = cli("stop");
    assert!(
        stop.status.success(),
        "{}",
        String::from_utf8_lossy(&stop.stderr)
    );
    let restarted = cli("start");
    assert!(
        restarted.status.success(),
        "{}",
        String::from_utf8_lossy(&restarted.stderr)
    );
    let record = read_record();
    let pid = record["pid"].as_u64().unwrap() as i32;
    assert_eq!(record["port"], port);
    let mut stale = record.clone();
    stale["pid"] = std::process::id().into();
    fs::write(&runtime, stale.to_string()).unwrap();
    let rejected = cli("stop");
    fs::write(&runtime, record.to_string()).unwrap();
    assert!(!rejected.status.success());
    let stop = cli("stop");
    assert!(
        stop.status.success(),
        "{}",
        String::from_utf8_lossy(&stop.stderr)
    );
    assert_ne!(unsafe { libc::kill(pid, 0) }, 0);
    assert_eq!(
        std::io::Error::last_os_error().raw_os_error(),
        Some(libc::ESRCH)
    );
    assert!(!runtime.exists());
    assert!(fs::read_dir(&agents).unwrap().next().is_none());
    fs::set_permissions(&agents, fs::Permissions::from_mode(0o700)).unwrap();
}
