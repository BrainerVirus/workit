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
        "workit-gc-cli-{name}-{}-{nanos}",
        std::process::id()
    ));
    fs::create_dir_all(&dir).expect("mkdir");
    dir
}

fn init_git_repo(dir: &Path) {
    let status = Command::new("git")
        .args(["init", "-q", "-b", "main"])
        .current_dir(dir)
        .status()
        .expect("git init");
    assert!(status.success());
}

fn run_gc(state_dir: &Path, args: &[&str]) -> Output {
    Command::new(bin())
        .args(args)
        .env("WORKIT_STATE_DIR", state_dir)
        .output()
        .expect("spawn workit-native")
}

fn hex_to_bytes(hex: &str) -> Vec<u8> {
    (0..hex.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&hex[i..i + 2], 16).expect("hex"))
        .collect()
}

#[test]
fn gc_store_prunes_old_unreferenced_blobs_and_orphan_tasks_in_dry_run_and_apply() {
    let root = temp_dir("store-db");
    let state_dir = root.join("state");
    let repo_dir = root.join("repo");
    fs::create_dir_all(&state_dir).expect("mkdir state");
    fs::create_dir_all(&repo_dir).expect("mkdir repo");
    init_git_repo(&repo_dir);

    let store_root = repo_dir.join(".git").join("workit");
    let ledger_dir = store_root.join("ledger");
    let tasks_dir = store_root.join("tasks");
    fs::create_dir_all(&ledger_dir).expect("mkdir ledger");
    fs::create_dir_all(tasks_dir.join("task-alive")).expect("mkdir alive task");

    let ref_hex = "a".repeat(64);
    let old_hex = "b".repeat(64);
    let fresh_hex = "c".repeat(64);

    fs::write(
        ledger_dir.join("ledger.jsonl"),
        format!(
            "{{\"v\":1,\"id\":\"r1\",\"type\":\"check\",\"logDigest\":\"sha256:{ref_hex}\"}}\n"
        ),
    )
    .expect("write ledger");

    let db_path = store_root.join("store.db");
    let conn = Connection::open(&db_path).expect("open store.db");
    conn.execute_batch(
        "CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
         INSERT INTO meta (key, value) VALUES ('schema_version', '3'), ('compat_version', '1');
         CREATE TABLE blob (
           digest BLOB PRIMARY KEY,
           bytes BLOB NOT NULL,
           size INTEGER NOT NULL,
           created_at INTEGER NOT NULL
         ) STRICT;
         CREATE TABLE task (
           id BLOB PRIMARY KEY,
           seq INTEGER NOT NULL,
           last_id BLOB NOT NULL,
           log_start INTEGER NOT NULL,
           snapshot_seq INTEGER NOT NULL,
           state BLOB NOT NULL
         ) STRICT;
         CREATE TABLE task_event (
           task BLOB NOT NULL,
           seq INTEGER NOT NULL,
           body BLOB NOT NULL,
           PRIMARY KEY (task, seq)
         ) STRICT, WITHOUT ROWID;",
    )
    .expect("init store.db");

    let now_ms: i64 = 1_800_000_000_000;
    let old_ms: i64 = now_ms - (40 * 86_400_000);
    let recent_ms: i64 = now_ms - (5 * 86_400_000);

    conn.execute(
        "INSERT INTO blob (digest, bytes, size, created_at) VALUES (?1, ?2, ?3, ?4)",
        rusqlite::params![hex_to_bytes(&ref_hex), vec![1u8; 64], 64i64, old_ms],
    )
    .expect("insert ref");
    conn.execute(
        "INSERT INTO blob (digest, bytes, size, created_at) VALUES (?1, ?2, ?3, ?4)",
        rusqlite::params![hex_to_bytes(&old_hex), vec![2u8; 4096], 4096i64, old_ms],
    )
    .expect("insert old");
    conn.execute(
        "INSERT INTO blob (digest, bytes, size, created_at) VALUES (?1, ?2, ?3, ?4)",
        rusqlite::params![hex_to_bytes(&fresh_hex), vec![3u8; 128], 128i64, recent_ms],
    )
    .expect("insert fresh");

    conn.execute(
        "INSERT INTO task (id, seq, last_id, log_start, snapshot_seq, state) VALUES (?1, 1, ?2, 0, 0, ?3)",
        rusqlite::params![b"task-alive".to_vec(), b"e1".to_vec(), b"{}".to_vec()],
    )
    .expect("insert alive task");
    conn.execute(
        "INSERT INTO task (id, seq, last_id, log_start, snapshot_seq, state) VALUES (?1, 1, ?2, 0, 0, ?3)",
        rusqlite::params![b"task-orphan".to_vec(), b"e2".to_vec(), b"{}".to_vec()],
    )
    .expect("insert orphan task");
    conn.execute(
        "INSERT INTO task_event (task, seq, body) VALUES (?1, 1, ?2)",
        rusqlite::params![b"task-orphan".to_vec(), b"{}".to_vec()],
    )
    .expect("insert orphan event");
    drop(conn);

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&db_path, fs::Permissions::from_mode(0o600)).expect("chmod 0600");
    }

    let now_str = now_ms.to_string();
    let repo_str = repo_dir.to_string_lossy().into_owned();

    let dry = run_gc(
        &state_dir,
        &[
            "gc", "--store", "--repo", &repo_str, "--now-ms", &now_str, "--json",
        ],
    );
    assert_eq!(
        dry.status.code(),
        Some(0),
        "stderr: {}",
        String::from_utf8_lossy(&dry.stderr)
    );
    let dry_json: Value = serde_json::from_slice(&dry.stdout).expect("json");
    assert_eq!(dry_json["dryRun"], true);
    assert_eq!(dry_json["blobs"]["removed"], 1);
    assert_eq!(dry_json["blobs"]["removedBytes"], 4096);
    assert_eq!(dry_json["blobs"]["kept"], 2);
    assert_eq!(dry_json["tasks"]["removed"], 1);
    assert_eq!(dry_json["tasks"]["kept"], 1);
    assert_eq!(dry_json["reclaimedBytes"], 0);

    let applied = run_gc(
        &state_dir,
        &[
            "gc", "--store", "--apply", "--repo", &repo_str, "--now-ms", &now_str, "--json",
        ],
    );
    assert_eq!(applied.status.code(), Some(0));
    let app_json: Value = serde_json::from_slice(&applied.stdout).expect("json");
    assert_eq!(app_json["dryRun"], false);
    assert_eq!(app_json["blobs"]["removed"], 1);
    assert_eq!(app_json["blobs"]["kept"], 2);
    assert_eq!(app_json["tasks"]["removed"], 1);
    assert_eq!(app_json["tasks"]["kept"], 1);

    let conn = Connection::open(&db_path).expect("reopen");
    let blob_count: i64 = conn
        .query_row("SELECT COUNT(*) FROM blob", [], |r| r.get(0))
        .expect("count blobs");
    let task_count: i64 = conn
        .query_row("SELECT COUNT(*) FROM task", [], |r| r.get(0))
        .expect("count tasks");
    let event_count: i64 = conn
        .query_row("SELECT COUNT(*) FROM task_event", [], |r| r.get(0))
        .expect("count events");
    assert_eq!(blob_count, 2);
    assert_eq!(task_count, 1);
    assert_eq!(event_count, 0);

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn gc_markers_respects_worktree_bind_live_leads_and_retention() {
    let root = temp_dir("markers");
    let state_dir = root.join("state");
    let repo_dir = root.join("repo");
    let existing_wt = root.join("wt-exists");
    let missing_wt = root.join("wt-gone");
    fs::create_dir_all(&state_dir).expect("mkdir state");
    fs::create_dir_all(&repo_dir).expect("mkdir repo");
    fs::create_dir_all(&existing_wt).expect("mkdir wt");
    init_git_repo(&repo_dir);

    let bind_dir = state_dir.join("worktree-bind");
    fs::create_dir_all(&bind_dir).expect("mkdir bind");
    fs::write(
        bind_dir.join("keep.json"),
        serde_json::json!({ "worktree": existing_wt.to_string_lossy() }).to_string(),
    )
    .expect("write keep bind");
    fs::write(
        bind_dir.join("drop.json"),
        serde_json::json!({ "worktree": missing_wt.to_string_lossy() }).to_string(),
    )
    .expect("write drop bind");

    let stale_dir = state_dir.join("stale-plugin");
    fs::create_dir_all(&stale_dir).expect("mkdir stale");
    fs::write(stale_dir.join("old.json"), "{}").expect("write stale");

    let hooks_dir = repo_dir.join(".git").join("workit").join("hooks");
    fs::create_dir_all(&hooks_dir).expect("mkdir hooks");
    fs::write(hooks_dir.join("skills-abc.json"), "{}").expect("write skill");
    fs::write(hooks_dir.join("skills-abc.json.log"), "ok").expect("write skill log");

    let now_plus_10d = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock")
        .as_millis() as i64
        + 10 * 86_400_000;
    let now_str = now_plus_10d.to_string();
    let repo_str = repo_dir.to_string_lossy().into_owned();

    let dry = run_gc(
        &state_dir,
        &[
            "gc",
            "--markers",
            "--dry-run",
            "--repo",
            &repo_str,
            "--now-ms",
            &now_str,
            "--json",
        ],
    );
    assert_eq!(dry.status.code(), Some(0));
    let dry_json: Value = serde_json::from_slice(&dry.stdout).expect("json");
    assert_eq!(dry_json["dryRun"], true);
    assert_eq!(dry_json["dirs"]["worktree-bind"]["removed"], 1);
    assert_eq!(dry_json["dirs"]["worktree-bind"]["kept"], 1);
    assert_eq!(dry_json["dirs"]["stale-plugin"]["removed"], 1);
    assert_eq!(dry_json["dirs"]["hooks"]["kept"], 2);
    assert!(bind_dir.join("drop.json").exists());

    let apply = run_gc(
        &state_dir,
        &[
            "gc",
            "--markers",
            "--apply",
            "--repo",
            &repo_str,
            "--now-ms",
            &now_str,
            "--json",
        ],
    );
    assert_eq!(apply.status.code(), Some(0));
    assert!(bind_dir.join("keep.json").exists());
    assert!(!bind_dir.join("drop.json").exists());
    assert!(!stale_dir.join("old.json").exists());
    assert!(hooks_dir.join("skills-abc.json").exists());

    let _ = fs::remove_dir_all(&root);
}

#[cfg(unix)]
#[test]
fn gc_store_fails_closed_when_ledger_is_unreadable_and_preserves_blobs() {
    use std::os::unix::fs::PermissionsExt;

    let root = temp_dir("unreadable-ledger");
    let state_dir = root.join("state");
    let repo_dir = root.join("repo");
    fs::create_dir_all(&state_dir).expect("mkdir state");
    fs::create_dir_all(&repo_dir).expect("mkdir repo");
    init_git_repo(&repo_dir);

    let store_root = repo_dir.join(".git").join("workit");
    let ledger_dir = store_root.join("ledger");
    fs::create_dir_all(&ledger_dir).expect("mkdir ledger");
    let ref_hex = "d".repeat(64);
    let ledger_file = ledger_dir.join("ledger.jsonl");
    fs::write(
        &ledger_file,
        format!(
            "{{\"v\":1,\"id\":\"r1\",\"type\":\"check\",\"logDigest\":\"sha256:{ref_hex}\"}}\n"
        ),
    )
    .expect("write ledger");

    let db_path = store_root.join("store.db");
    let conn = Connection::open(&db_path).expect("open store.db");
    conn.execute_batch(
        "CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
         INSERT INTO meta (key, value) VALUES ('schema_version', '3'), ('compat_version', '1');
         CREATE TABLE blob (
           digest BLOB PRIMARY KEY,
           bytes BLOB NOT NULL,
           size INTEGER NOT NULL,
           created_at INTEGER NOT NULL
         ) STRICT;",
    )
    .expect("init store.db");
    let now_ms: i64 = 1_800_000_000_000;
    let old_ms: i64 = now_ms - (40 * 86_400_000);
    conn.execute(
        "INSERT INTO blob (digest, bytes, size, created_at) VALUES (?1, ?2, ?3, ?4)",
        rusqlite::params![hex_to_bytes(&ref_hex), vec![9u8; 64], 64i64, old_ms],
    )
    .expect("insert ref");
    drop(conn);

    fs::set_permissions(&db_path, fs::Permissions::from_mode(0o600)).expect("chmod db");
    fs::set_permissions(&ledger_file, fs::Permissions::from_mode(0o000)).expect("chmod ledger");

    let now_str = now_ms.to_string();
    let repo_str = repo_dir.to_string_lossy().into_owned();
    let out = run_gc(
        &state_dir,
        &[
            "gc", "--store", "--apply", "--repo", &repo_str, "--now-ms", &now_str, "--json",
        ],
    );
    fs::set_permissions(&ledger_file, fs::Permissions::from_mode(0o600)).expect("restore perms");

    assert_ne!(out.status.code(), Some(0));
    let conn = Connection::open(&db_path).expect("reopen");
    let count: i64 = conn
        .query_row("SELECT COUNT(*) FROM blob", [], |r| r.get(0))
        .expect("count blobs");
    assert_eq!(count, 1);

    let _ = fs::remove_dir_all(&root);
}
