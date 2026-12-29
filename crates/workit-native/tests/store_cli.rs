//! End-to-end CLI tests for `workit-native store import`, `store backup`, and
//! `store journal` (#1254 Slice 4).
#![allow(clippy::indexing_slicing, clippy::panic, clippy::unwrap_used)]

use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};
use std::sync::atomic::{AtomicU64, Ordering};

use serde_json::Value;

const BIN: &str = env!("CARGO_BIN_EXE_workit-native");
const LEDGERS: &str = include_str!("../../wk-store/tests/fixtures/ledgers.json");

static NEXT_ID: AtomicU64 = AtomicU64::new(0);

struct Env {
    root: PathBuf,
    store: PathBuf,
    repo: PathBuf,
}

impl Env {
    fn new(name: &str) -> Self {
        let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
        let root = std::env::temp_dir().join(format!(
            "workit-store-cli-{name}-{}-{id}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&root);
        let store = root.join("store");
        let repo = root.join("repo");
        fs::create_dir_all(&repo).unwrap();
        git(&repo, &["init", "-b", "main"]);
        fs::write(repo.join("a.txt"), "hello\n").unwrap();
        git(&repo, &["add", "."]);
        git(&repo, &["commit", "-m", "init"]);
        git(
            &repo,
            &[
                "remote",
                "add",
                "origin",
                "https://github.com/acme/demo.git",
            ],
        );
        Self { root, store, repo }
    }

    fn run(&self, args: &[&str]) -> Output {
        Command::new(BIN)
            .args(args)
            .env("WORKIT_STORE_DIR", &self.store)
            .output()
            .unwrap()
    }
}

impl Drop for Env {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}

fn git(dir: &Path, args: &[&str]) {
    let out = Command::new("git")
        .current_dir(dir)
        .args(args)
        .env("GIT_AUTHOR_NAME", "Test")
        .env("GIT_AUTHOR_EMAIL", "test@example.com")
        .env("GIT_COMMITTER_NAME", "Test")
        .env("GIT_COMMITTER_EMAIL", "test@example.com")
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "git {args:?} failed: {}",
        String::from_utf8_lossy(&out.stderr)
    );
}

fn write_fixture(path: &Path, key: &str) {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).unwrap();
    }
    let all: Value = serde_json::from_str(LEDGERS).unwrap();
    let mut out = String::new();
    for row in all[key].as_array().unwrap() {
        out.push_str(row["line"].as_str().unwrap());
        out.push('\n');
    }
    fs::write(path, out).unwrap();
}

#[test]
fn given_checkout_and_sets_file_when_store_import_backup_and_journal_run_then_all_succeed() {
    let env = Env::new("e2e");
    let ledger_path = env
        .repo
        .join(".git")
        .join("workit")
        .join("ledger")
        .join("ledger.jsonl");
    write_fixture(&ledger_path, "other");

    let repo_str = env.repo.to_string_lossy().into_owned();
    let out = env.run(&[
        "store", "import", "--repo", &repo_str, "--scope", "work", "--json",
    ]);
    assert_eq!(
        out.status.code(),
        Some(0),
        "stderr: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    let body: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(body["mode"], "checkout");
    assert_eq!(body["ledgerFound"], true);
    assert_eq!(body["import"]["eventsInserted"], 3);
    assert_eq!(body["import"]["verdictsProjected"], 1);
    assert_eq!(body["import"]["checksProjected"], 1);

    let again = env.run(&["store", "import", "--repo", &repo_str, "--json"]);
    assert_eq!(again.status.code(), Some(0));
    let again_body: Value = serde_json::from_slice(&again.stdout).unwrap();
    assert_eq!(again_body["import"]["unchanged"], true);
    assert_eq!(again_body["import"]["eventsInserted"], 0);

    let sets_file = env.root.join("sets.jsonl");
    write_fixture(&sets_file, "sets");
    let sets_str = sets_file.to_string_lossy().into_owned();
    let sets_out = env.run(&[
        "store", "import", "--file", &sets_str, "--kind", "sets", "--place", "sets", "--json",
    ]);
    assert_eq!(sets_out.status.code(), Some(0));
    let sets_body: Value = serde_json::from_slice(&sets_out.stdout).unwrap();
    assert_eq!(sets_body["import"]["eventsInserted"], 2);

    let snap = env.root.join("snap.db");
    let snap_str = snap.to_string_lossy().into_owned();
    let bak = env.run(&["store", "backup", &snap_str, "--json"]);
    assert_eq!(bak.status.code(), Some(0));
    let bak_body: Value = serde_json::from_slice(&bak.stdout).unwrap();
    assert!(bak_body["bytes"].as_u64().unwrap() > 0);
    assert!(snap.is_file());

    let bak_again = env.run(&["store", "backup", &snap_str]);
    assert_eq!(bak_again.status.code(), Some(1));

    let j = env.run(&["store", "journal", "--json"]);
    assert_eq!(j.status.code(), Some(0));
    let j_body: Value = serde_json::from_slice(&j.stdout).unwrap();
    assert_eq!(j_body["countedByGate"], false);
    assert_eq!(j_body["chainOk"], true);
    assert_eq!(j_body["entries"], 0);

    assert_eq!(
        env.run(&["store", "import", "--bogus"]).status.code(),
        Some(2)
    );
    assert_eq!(env.run(&["store", "backup"]).status.code(), Some(2));
    assert_eq!(
        env.run(&["store", "journal", "--bogus"]).status.code(),
        Some(2)
    );
}

#[test]
fn given_store_queries_and_prune_when_invoked_via_cli_then_missing_read_search_prune_and_errors_work()
 {
    let env = Env::new("query-cli");
    let repo_str = env.repo.to_string_lossy().into_owned();

    let missing = env.run(&["store", "repos", "--json"]);
    assert_eq!(missing.status.code(), Some(3));
    let missing_body: Value = serde_json::from_slice(&missing.stdout).unwrap();
    assert_eq!(missing_body["error"], "missing");
    assert!(!env.store.join("workit.db").exists());

    let ledger_path = env
        .repo
        .join(".git")
        .join("workit")
        .join("ledger")
        .join("ledger.jsonl");
    fs::create_dir_all(ledger_path.parent().unwrap()).unwrap();
    let head_hex = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    let tree_hex = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    let rows = [
        serde_json::json!({
            "id": "chk-1",
            "type": "check",
            "at": "2024-01-01T00:00:00.000Z",
            "branch": "feat/demo",
            "head": head_hex,
            "tree": tree_hex,
            "name": "lint",
            "exitCode": 0,
            "durationMs": 123
        }),
        serde_json::json!({
            "id": "ver-1",
            "type": "verdict",
            "at": "2026-06-01T00:00:00.000Z",
            "branch": "feat/demo",
            "pr": 99,
            "head": head_hex,
            "result": "verified",
            "lane": "full"
        }),
        serde_json::json!({
            "id": "dec-1",
            "type": "decision",
            "at": "2026-06-02T00:00:00.000Z",
            "branch": "feat/demo",
            "what": "Adopt foo-bar indexed SQLite queries"
        }),
        serde_json::json!({
            "id": "seen-1",
            "type": "person.seen",
            "at": "2026-06-03T00:00:00.000Z",
            "branch": "feat/demo"
        }),
    ];
    let payload: String = rows.iter().map(|r| format!("{r}\n")).collect();
    fs::write(&ledger_path, payload).unwrap();

    let imp = env.run(&[
        "store", "import", "--repo", &repo_str, "--scope", "work", "--json",
    ]);
    assert_eq!(imp.status.code(), Some(0));

    let repos = env.run(&["store", "repos", "--json"]);
    assert_eq!(repos.status.code(), Some(0));
    let repos_body: Value = serde_json::from_slice(&repos.stdout).unwrap();
    assert_eq!(repos_body["repos"].as_array().unwrap().len(), 1);
    assert_eq!(repos_body["repos"][0]["events"], 4);

    let list = env.run(&[
        "store",
        "list",
        "--repo",
        &repo_str,
        "--branch",
        "feat/demo",
        "--json",
    ]);
    assert_eq!(list.status.code(), Some(0));
    let list_body: Value = serde_json::from_slice(&list.stdout).unwrap();
    assert_eq!(list_body["events"].as_array().unwrap().len(), 3);

    let list_all = env.run(&[
        "store", "list", "--repo", &repo_str, "--all", "--limit", "10", "--json",
    ]);
    assert_eq!(list_all.status.code(), Some(0));
    let list_all_body: Value = serde_json::from_slice(&list_all.stdout).unwrap();
    assert_eq!(list_all_body["events"].as_array().unwrap().len(), 4);

    let verdicts = env.run(&[
        "store", "verdicts", "--repo", &repo_str, "--head", head_hex, "--json",
    ]);
    assert_eq!(verdicts.status.code(), Some(0));
    let verdicts_body: Value = serde_json::from_slice(&verdicts.stdout).unwrap();
    assert_eq!(verdicts_body["verdicts"].as_array().unwrap().len(), 1);
    assert_eq!(verdicts_body["verdicts"][0]["id"], "ver-1");

    let checks = env.run(&[
        "store", "checks", "--repo", &repo_str, "--tree", tree_hex, "--name", "lint", "--json",
    ]);
    assert_eq!(checks.status.code(), Some(0));
    let checks_body: Value = serde_json::from_slice(&checks.stdout).unwrap();
    assert_eq!(checks_body["checks"].as_array().unwrap().len(), 1);
    assert_eq!(checks_body["checks"][0]["durationMs"], 123);

    let decs = env.run(&["store", "decisions", "--repo", &repo_str, "--json"]);
    assert_eq!(decs.status.code(), Some(0));
    let decs_body: Value = serde_json::from_slice(&decs.stdout).unwrap();
    assert_eq!(decs_body["decisions"].as_array().unwrap().len(), 1);
    assert_eq!(decs_body["decisions"][0]["id"], "dec-1");

    let search = env.run(&["store", "search", "foo-bar", "--repo", &repo_str, "--json"]);
    assert_eq!(search.status.code(), Some(0));
    let search_body: Value = serde_json::from_slice(&search.stdout).unwrap();
    assert_eq!(search_body["hits"].as_array().unwrap().len(), 1);
    assert_eq!(search_body["hits"][0]["eventId"], "dec-1");

    let dry = env.run(&[
        "store",
        "prune",
        "--before-days",
        "30",
        "--repo",
        &repo_str,
        "--dry-run",
        "--json",
    ]);
    assert_eq!(dry.status.code(), Some(0));
    let dry_body: Value = serde_json::from_slice(&dry.stdout).unwrap();
    assert_eq!(dry_body["dryRun"], true);
    assert_eq!(dry_body["matchedRows"], 1);

    let applied = env.run(&[
        "store",
        "prune",
        "--before-days",
        "30",
        "--repo",
        &repo_str,
        "--json",
    ]);
    assert_eq!(applied.status.code(), Some(0));
    let applied_body: Value = serde_json::from_slice(&applied.stdout).unwrap();
    assert_eq!(applied_body["dryRun"], false);
    assert_eq!(applied_body["matchedRows"], 1);

    let after = env.run(&[
        "store", "list", "--repo", &repo_str, "--type", "check", "--json",
    ]);
    assert_eq!(after.status.code(), Some(0));
    let after_body: Value = serde_json::from_slice(&after.stdout).unwrap();
    assert_eq!(after_body["events"][0]["pruned"], true);
    assert!(after_body["events"][0]["event"].is_null());

    assert_eq!(
        env.run(&["store", "list", "--head", "zzz"]).status.code(),
        Some(2)
    );
    assert_eq!(
        env.run(&["store", "list", "--limit", "0"]).status.code(),
        Some(2)
    );
    assert_eq!(env.run(&["store", "search"]).status.code(), Some(2));
    assert_eq!(env.run(&["store", "prune"]).status.code(), Some(2));
}
