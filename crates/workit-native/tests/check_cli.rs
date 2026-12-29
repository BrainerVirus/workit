#![allow(clippy::expect_used, clippy::indexing_slicing)]

use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};
use std::time::{SystemTime, UNIX_EPOCH};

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
        "workit-check-cli-{name}-{}-{nanos}",
        std::process::id()
    ));
    fs::create_dir_all(&dir).expect("mkdir");
    dir
}

fn init_git_repo(dir: &Path) {
    let run = |args: &[&str]| {
        let st = Command::new("git")
            .args(args)
            .current_dir(dir)
            .env("GIT_AUTHOR_NAME", "Test")
            .env("GIT_AUTHOR_EMAIL", "test@example.com")
            .env("GIT_COMMITTER_NAME", "Test")
            .env("GIT_COMMITTER_EMAIL", "test@example.com")
            .status()
            .expect("git");
        assert!(st.success(), "git {args:?} failed");
    };
    run(&["init", "-q", "-b", "main"]);
    fs::write(dir.join("README.md"), "# test\n").expect("write readme");
    run(&["add", "README.md"]);
    run(&["commit", "-q", "-m", "init"]);
}

fn run_check(cwd: &Path, args: &[&str]) -> Output {
    Command::new(bin())
        .args(args)
        .current_dir(cwd)
        .output()
        .expect("spawn workit-native")
}

#[test]
fn check_list_reads_workit_checks_json_and_rejects_shell_meta() {
    let repo = temp_dir("list");
    init_git_repo(&repo);
    let workit_dir = repo.join(".workit");
    fs::create_dir_all(&workit_dir).expect("mkdir .workit");
    fs::write(
        workit_dir.join("checks.json"),
        r#"{
          "checks": {
            "lint": "git --version",
            "test": { "command": ["git", "status"], "heavy": true }
          },
          "gates": { "testing": ["test"] },
          "groups": { "ci": ["lint", "test"] }
        }"#,
    )
    .expect("write checks.json");

    let out = run_check(&repo, &["check", "--list", "--json"]);
    assert_eq!(out.status.code(), Some(0));
    let json: Value = serde_json::from_slice(&out.stdout).expect("json");
    assert_eq!(json["source"], ".workit/checks.json");
    assert_eq!(json["error"], Value::Null);
    let checks = json["checks"].as_array().expect("checks");
    assert_eq!(checks.len(), 2);
    assert_eq!(json["groups"]["ci"][0], "lint");
    assert_eq!(json["gates"]["testing"][0], "test");

    fs::write(
        workit_dir.join("checks.json"),
        r#"{ "checks": { "bad": "echo a && echo b" } }"#,
    )
    .expect("write bad checks.json");
    let bad = run_check(&repo, &["check", "--list", "--json"]);
    assert_eq!(bad.status.code(), Some(2));
    let bad_json: Value = serde_json::from_slice(&bad.stdout).expect("json");
    assert!(
        bad_json["error"]
            .as_str()
            .expect("error")
            .contains("shell syntax")
    );

    let _ = fs::remove_dir_all(&repo);
}

#[test]
fn check_runs_configured_light_check_records_blob_and_ledger_and_routes_heavy_to_runtime() {
    let repo = temp_dir("run");
    init_git_repo(&repo);
    let workit_dir = repo.join(".workit");
    fs::create_dir_all(&workit_dir).expect("mkdir .workit");
    fs::write(
        workit_dir.join("checks.json"),
        r#"{
          "checks": {
            "lint": "git --version",
            "test": "git status"
          },
          "groups": { "ci": ["lint", "test"] }
        }"#,
    )
    .expect("write checks.json");

    let heavy = run_check(&repo, &["check", "test", "--json"]);
    assert_eq!(heavy.status.code(), Some(4));
    let heavy_json: Value = serde_json::from_slice(&heavy.stdout).expect("json");
    assert_eq!(heavy_json["needsRuntime"], true);
    assert_eq!(heavy_json["reason"], "heavy_lease");

    let group = run_check(&repo, &["check", "ci", "--json"]);
    assert_eq!(group.status.code(), Some(4));

    let out = run_check(&repo, &["check", "lint", "--json"]);
    assert_eq!(
        out.status.code(),
        Some(0),
        "stderr: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    let body: Value = serde_json::from_slice(&out.stdout).expect("json");
    assert_eq!(body["ok"], true);
    assert_eq!(body["data"]["name"], "lint");
    assert_eq!(body["data"]["configured"], true);
    assert_eq!(body["data"]["exitCode"], 0);
    assert_eq!(body["data"]["branch"], "main");
    assert!(body["data"]["head"].as_str().expect("head").len() == 40);
    let log_path = body["data"]["logPath"].as_str().expect("logPath");
    assert!(Path::new(log_path).is_file());
    assert!(
        fs::read_to_string(log_path)
            .expect("read log")
            .contains("git version")
    );
    let row_id = body["data"]["ledgerRowId"].as_str().expect("ledgerRowId");
    assert!(row_id.starts_with("chk-"));

    let ledger_path = repo
        .join(".git")
        .join("workit")
        .join("ledger")
        .join("ledger.jsonl");
    let ledger_text = fs::read_to_string(&ledger_path).expect("read ledger");
    let last_line = ledger_text
        .lines()
        .rev()
        .find(|l| !l.trim().is_empty())
        .expect("ledger row");
    let row: Value = serde_json::from_str(last_line).expect("row json");
    assert_eq!(row["id"], row_id);
    assert_eq!(row["type"], "check");
    assert_eq!(row["name"], "lint");
    assert_eq!(row["configured"], true);
    assert_eq!(row["result"], "passed");
    assert!(row["actor"]["host"].as_str().is_some());
    assert!(row["tree"].as_str().expect("tree").len() == 40);
    assert_eq!(row["prevHash"], Value::Null);
    assert!(row["rowHash"].as_str().expect("rowHash").len() == 64);

    let second = run_check(
        &repo,
        &["check", "--no-lease", "--reason", "test", "test", "--json"],
    );
    assert_eq!(second.status.code(), Some(0));
    let ledger_text2 = fs::read_to_string(&ledger_path).expect("read ledger 2");
    let non_empty: Vec<&str> = ledger_text2
        .lines()
        .filter(|l| !l.trim().is_empty())
        .collect();
    assert_eq!(non_empty.len(), 2);
    let row2: Value = serde_json::from_str(non_empty[1]).expect("row2 json");
    assert!(row2["prevHash"].as_str().expect("prevHash").len() == 64);
    assert_eq!(row2["name"], "test");

    let _ = fs::remove_dir_all(&repo);
}

#[test]
fn check_redacts_secrets_and_enforces_timeout() {
    let repo = temp_dir("redact-timeout");
    init_git_repo(&repo);

    let secret_cmd = concat!(
        "echo PASSWORD=hunter2secret; ",
        "echo https://alice:topsecret@example.com/repo; ",
        "echo Authorization: bearer lowercasetoken123456; ",
        "echo Bearer firsttok123456 Bearer secondtok123456; ",
        "echo token=ghp_1234567890abcdef1234567890"
    );
    let out = run_check(&repo, &["check", "--shell", "--json", "--", secret_cmd]);
    assert_eq!(out.status.code(), Some(0));
    let body: Value = serde_json::from_slice(&out.stdout).expect("json");
    let tail_joined = body["data"]["logTail"]
        .as_array()
        .expect("tail")
        .iter()
        .filter_map(Value::as_str)
        .collect::<Vec<_>>()
        .join("\n");
    assert!(!tail_joined.contains("hunter2secret"));
    assert!(!tail_joined.contains("topsecret"));
    assert!(!tail_joined.contains("lowercasetoken123456"));
    assert!(!tail_joined.contains("firsttok123456"));
    assert!(!tail_joined.contains("secondtok123456"));
    assert!(!tail_joined.contains("ghp_1234567890abcdef1234567890"));
    assert!(tail_joined.contains("[REDACTED]"));

    #[cfg(unix)]
    {
        let start = std::time::Instant::now();
        let timed = run_check(
            &repo,
            &[
                "check",
                "--timeout",
                "0.2",
                "--no-record",
                "--shell",
                "--json",
                "--",
                "sleep 5; echo done",
            ],
        );
        let elapsed = start.elapsed();
        assert_eq!(timed.status.code(), Some(4));
        assert!(
            elapsed < std::time::Duration::from_millis(1500),
            "timed out command with grandchild blocked for {elapsed:?}"
        );
        let timed_json: Value = serde_json::from_slice(&timed.stdout).expect("json");
        assert_eq!(timed_json["ok"], false);
        assert_eq!(timed_json["data"]["timedOut"], true);
    }

    let _ = fs::remove_dir_all(&repo);
}

#[cfg(unix)]
#[test]
fn check_fails_closed_when_ledger_cannot_be_written() {
    use std::os::unix::fs::PermissionsExt;

    let repo = temp_dir("record-fail");
    init_git_repo(&repo);
    let ledger_dir = repo.join(".git").join("workit").join("ledger");
    fs::create_dir_all(&ledger_dir).expect("mkdir ledger");
    let ledger_file = ledger_dir.join("ledger.jsonl");
    fs::write(&ledger_file, "").expect("touch ledger");
    fs::set_permissions(&ledger_file, fs::Permissions::from_mode(0o400)).expect("chmod 0400");

    let out = run_check(&repo, &["check", "--json", "--", "git", "--version"]);
    fs::set_permissions(&ledger_file, fs::Permissions::from_mode(0o600)).expect("restore");

    assert_eq!(out.status.code(), Some(5));
    let body: Value = serde_json::from_slice(&out.stdout).expect("json");
    assert_eq!(body["ok"], false);
    assert_eq!(body["code"], "unavailable");

    let _ = fs::remove_dir_all(&repo);
}
