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
