#![allow(clippy::expect_used, clippy::indexing_slicing)]

use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::Connection;
use serde_json::Value;

fn bin() -> &'static str {
    env!("CARGO_BIN_EXE_workit-native")
}

fn temp_dir(name: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock")
        .as_nanos();
    let dir = std::env::temp_dir().join(format!(
        "workit-procs-cli-{name}-{}-{nanos}",
        std::process::id()
    ));
    fs::create_dir_all(&dir).expect("mkdir");
    dir
}

fn init_threads_db(state_dir: &Path) -> Connection {
    let db_path = state_dir.join("threads.db");
    let conn = Connection::open(&db_path).expect("open threads.db");
    conn.execute_batch(
        "CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
         INSERT INTO meta (key, value) VALUES ('schema_version', '2'), ('compat_version', '1');
         CREATE TABLE procs (
           id TEXT PRIMARY KEY,
           session TEXT,
           lead TEXT,
           host TEXT,
           host_pid INTEGER,
           repo TEXT,
           cwd TEXT NOT NULL,
           branch TEXT,
           pgid INTEGER,
           pid INTEGER,
           pid_start TEXT,
           cmd TEXT NOT NULL,
           kind TEXT NOT NULL,
           port INTEGER,
           started_at TEXT NOT NULL,
           rss INTEGER,
           rss_at TEXT,
           keep INTEGER NOT NULL DEFAULT 0,
           keep_ref TEXT,
           ended_at TEXT,
           end_reason TEXT
         );",
    )
    .expect("init schema");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&db_path, fs::Permissions::from_mode(0o600)).expect("chmod 0600");
    }
    conn
}

fn run_native(state_dir: &Path, args: &[&str], extra_env: &[(&str, &str)]) -> Output {
    let mut cmd = Command::new(bin());
    cmd.args(args)
        .env("WORKIT_STATE_DIR", state_dir)
        .env_remove("CLAUDE_SESSION_ID")
        .env_remove("CODEX_THREAD_ID")
        .env_remove("ANTIGRAVITY_CONVERSATION_ID")
        .env_remove("OPENCODE_SESSION_ID");
    for (k, v) in extra_env {
        cmd.env(k, v);
    }
    cmd.output().expect("spawn workit-native")
}

#[test]
fn ps_returns_empty_when_threads_db_absent_without_creating_it() {
    let dir = temp_dir("empty");
    let out = run_native(&dir, &["ps", "--json"], &[]);
    assert_eq!(out.status.code(), Some(0));
    let body: Value = serde_json::from_slice(&out.stdout).expect("json");
    assert_eq!(body["processes"].as_array().expect("arr").len(), 0);
    assert!(!dir.join("threads.db").exists());
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn ps_settles_dead_rows_and_all_shows_ended_rows_with_extra_metadata() {
    let dir = temp_dir("settle");
    let conn = init_threads_db(&dir);
    let my_pid = i64::from(std::process::id());
    conn.execute(
        "INSERT INTO procs (id, session, lead, host, cwd, pid, pgid, cmd, kind, port, started_at, keep)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, 0)",
        rusqlite::params![
            "p-dead",
            "sess-1",
            "sess-1",
            "claude",
            dir.to_string_lossy().as_ref(),
            999_999_991i64,
            999_999_991i64,
            "node dead.js",
            "server",
            3000i64,
            "2026-12-20T10:00:00.000Z"
        ],
    )
    .expect("insert dead");
    conn.execute(
        "INSERT INTO procs (id, session, lead, host, cwd, pid, pgid, cmd, kind, port, started_at, keep)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, 1)",
        rusqlite::params![
            "p-docker",
            "sess-1",
            "sess-1",
            "claude",
            dir.to_string_lossy().as_ref(),
            my_pid,
            my_pid,
            "docker compose up -d",
            "docker",
            Value::Null.as_i64(),
            "2026-12-20T10:05:00.000Z"
        ],
    )
    .expect("insert docker");
    drop(conn);

    let rows_dir = dir.join("procs").join("rows");
    fs::create_dir_all(&rows_dir).expect("mkdir rows");
    fs::write(
        rows_dir.join("p-docker.json"),
        r#"{"version":1,"name":"db-stack","state":"running","containers":["abc123456789"],"retry":"daemon busy"}"#,
    )
    .expect("write extra");

    let live_out = run_native(&dir, &["ps", "--json"], &[]);
    assert_eq!(live_out.status.code(), Some(0));
    let live: Value = serde_json::from_slice(&live_out.stdout).expect("json");
    let procs = live["processes"].as_array().expect("arr");
    assert_eq!(procs.len(), 1);
    assert_eq!(procs[0]["id"], "p-docker");
    assert_eq!(procs[0]["name"], "db-stack");
    assert_eq!(procs[0]["keep"], true);
    assert!(
        procs[0]["note"]
            .as_str()
            .expect("note")
            .contains("daemon busy")
    );

    let all_out = run_native(&dir, &["ps", "--all", "--json"], &[]);
    assert_eq!(all_out.status.code(), Some(0));
    let all: Value = serde_json::from_slice(&all_out.stdout).expect("json");
    let all_procs = all["processes"].as_array().expect("arr");
    assert_eq!(all_procs.len(), 2);
    let settled_dead = all_procs
        .iter()
        .find(|p| p["id"] == "p-dead")
        .expect("p-dead");
    assert!(settled_dead["endedAt"].as_str().is_some());
    assert_eq!(settled_dead["endReason"], "found gone");
    assert_eq!(settled_dead["name"], "dev");

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn stop_routes_orphans_idle_and_docker_to_runtime_and_respects_ownership_and_keep() {
    let dir = temp_dir("stop-rules");
    let conn = init_threads_db(&dir);
    conn.execute(
        "INSERT INTO procs (id, session, lead, host, cwd, pid, cmd, kind, started_at, keep)
         VALUES ('p-dock', 's1', 's1', 'claude', ?1, 999999, 'docker compose up', 'docker', '2026-12-20T10:00:00.000Z', 0)",
        [dir.to_string_lossy().as_ref()],
    )
    .expect("insert docker");
    conn.execute(
        "INSERT INTO procs (id, session, lead, host, cwd, pid, cmd, kind, started_at, keep)
         VALUES ('p-kept', 's1', 's1', 'claude', ?1, 999998, 'node api.js', 'server', '2026-12-20T10:00:00.000Z', 1)",
        [dir.to_string_lossy().as_ref()],
    )
    .expect("insert kept");
    conn.execute(
        "INSERT INTO procs (id, session, lead, host, cwd, pid, cmd, kind, started_at, keep)
         VALUES ('p-other', 'other-lead', 'other-lead', 'claude', ?1, 999997, 'node other.js', 'server', '2026-12-20T10:00:00.000Z', 0)",
        [dir.to_string_lossy().as_ref()],
    )
    .expect("insert other");
    drop(conn);

    let orph = run_native(&dir, &["stop", "--orphans", "--json"], &[]);
    assert_eq!(orph.status.code(), Some(4));
    let orph_json: Value = serde_json::from_slice(&orph.stdout).expect("json");
    assert_eq!(orph_json["needsRuntime"], true);

    let idle = run_native(&dir, &["stop", "--idle", "--json"], &[]);
    assert_eq!(idle.status.code(), Some(4));

    let dock = run_native(&dir, &["stop", "p-dock", "--json"], &[]);
    assert_eq!(dock.status.code(), Some(4));
    let dock_json: Value = serde_json::from_slice(&dock.stdout).expect("json");
    assert_eq!(dock_json["reason"], "docker_proc_needs_runtime");

    let kept = run_native(
        &dir,
        &["stop", "--session", "s1", "--json"],
        &[("CLAUDE_SESSION_ID", "s1")],
    );
    assert_eq!(kept.status.code(), Some(4));

    let conn = Connection::open(dir.join("threads.db")).expect("reopen");
    conn.execute("DELETE FROM procs WHERE id = 'p-dock'", [])
        .expect("del dock");
    drop(conn);

    let kept_only = run_native(
        &dir,
        &["stop", "--session", "s1", "--json"],
        &[("CLAUDE_SESSION_ID", "s1")],
    );
    assert_eq!(kept_only.status.code(), Some(0));
    let kept_json: Value = serde_json::from_slice(&kept_only.stdout).expect("json");
    assert_eq!(kept_json["skipped"][0]["id"], "p-kept");
    assert!(
        kept_json["skipped"][0]["reason"]
            .as_str()
            .expect("reason")
            .contains("marked keep")
    );

    let other_denied = run_native(
        &dir,
        &["stop", "p-other", "--json"],
        &[("CLAUDE_SESSION_ID", "s1")],
    );
    assert_eq!(other_denied.status.code(), Some(0));
    let other_json: Value = serde_json::from_slice(&other_denied.stdout).expect("json");
    assert_eq!(other_json["skipped"][0]["id"], "p-other");
    assert!(
        other_json["skipped"][0]["reason"]
            .as_str()
            .expect("reason")
            .contains("owned by another session")
    );

    let missing = run_native(&dir, &["stop", "p-missing", "--json"], &[]);
    assert_eq!(missing.status.code(), Some(1));
    let missing_json: Value = serde_json::from_slice(&missing.stdout).expect("json");
    assert_eq!(
        missing_json["skipped"][0]["reason"],
        "no such registered process"
    );

    let _ = fs::remove_dir_all(&dir);
}

#[cfg(unix)]
#[test]
fn stop_terminates_real_child_and_refuses_world_readable_threads_db() {
    use std::os::unix::fs::PermissionsExt;

    let dir = temp_dir("real-stop");
    let conn = init_threads_db(&dir);

    let mut child = Command::new("sleep")
        .arg("30")
        .spawn()
        .expect("spawn sleep");
    let pid = i64::from(child.id());
    let reaper = std::thread::spawn(move || {
        let _ = child.wait();
    });

    conn.execute(
        "INSERT INTO procs (id, session, lead, host, cwd, pid, cmd, kind, started_at, keep)
         VALUES ('p-live', 's-live', 's-live', 'claude', ?1, ?2, 'sleep 30', 'browser', '2026-12-20T10:00:00.000Z', 0)",
        rusqlite::params![dir.to_string_lossy().as_ref(), pid],
    )
    .expect("insert live");
    drop(conn);

    let out = run_native(
        &dir,
        &[
            "stop",
            "p-live",
            "--grace-ms",
            "1500",
            "--reason",
            "unit test stop",
            "--json",
        ],
        &[],
    );
    let _ = reaper.join();
    assert_eq!(
        out.status.code(),
        Some(0),
        "stderr: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    let body: Value = serde_json::from_slice(&out.stdout).expect("json");
    assert_eq!(body["stopped"][0]["id"], "p-live");
    assert_eq!(body["stopped"][0]["outcome"], "stopped");
    assert_eq!(body["stopped"][0]["signal"], "SIGTERM");

    let conn = Connection::open(dir.join("threads.db")).expect("reopen");
    let (ended_at, end_reason): (Option<String>, Option<String>) = conn
        .query_row(
            "SELECT ended_at, end_reason FROM procs WHERE id = 'p-live'",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .expect("query");
    assert!(ended_at.is_some());
    assert_eq!(end_reason.as_deref(), Some("unit test stop"));
    drop(conn);

    fs::set_permissions(dir.join("threads.db"), fs::Permissions::from_mode(0o644))
        .expect("chmod 0644");
    let bad = run_native(&dir, &["ps", "--json"], &[]);
    assert_ne!(bad.status.code(), Some(0));
    assert!(String::from_utf8_lossy(&bad.stderr).contains("not safe to open"));

    let _ = fs::remove_dir_all(&dir);
}
