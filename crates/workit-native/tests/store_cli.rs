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
fn given_imported_store_when_ledger_verdicts_and_stats_run_then_json_and_tables_succeed() {
    let env = Env::new("queries");
    let repo_str = env.repo.to_string_lossy().into_owned();

    // Missing store exits 3 for ledger, verdicts, and stats.
    assert_eq!(
        env.run(&["store", "stats", "--json"]).status.code(),
        Some(3)
    );
    assert_eq!(
        env.run(&["store", "ledger", "--all", "--json"])
            .status
            .code(),
        Some(3)
    );
    assert_eq!(
        env.run(&["store", "verdicts", "--all", "--json"])
            .status
            .code(),
        Some(3)
    );

    let ledger_path = env
        .repo
        .join(".git")
        .join("workit")
        .join("ledger")
        .join("ledger.jsonl");
    write_fixture(&ledger_path, "other");

    let imported = env.run(&[
        "store", "import", "--repo", &repo_str, "--scope", "work", "--json",
    ]);
    assert_eq!(imported.status.code(), Some(0));
    let imported_body: Value = serde_json::from_slice(&imported.stdout).unwrap();
    let repo_id = imported_body["repo"].as_str().unwrap().to_owned();

    // `store ledger list` and `store ledger` both work.
    let ledger_list = env.run(&[
        "store", "ledger", "list", "--repo", &repo_str, "--last", "2", "--json",
    ]);
    assert_eq!(
        ledger_list.status.code(),
        Some(0),
        "stderr: {}",
        String::from_utf8_lossy(&ledger_list.stderr)
    );
    let ledger_body: Value = serde_json::from_slice(&ledger_list.stdout).unwrap();
    assert_eq!(ledger_body["exists"], true);
    assert_eq!(ledger_body["repo"], repo_id);
    assert_eq!(ledger_body["count"], 2);
    assert_eq!(ledger_body["rows"].as_array().unwrap().len(), 2);

    let ledger_kind = env.run(&["store", "ledger", "--all", "--kind", "verdict", "--json"]);
    assert_eq!(ledger_kind.status.code(), Some(0));
    let kind_body: Value = serde_json::from_slice(&ledger_kind.stdout).unwrap();
    assert_eq!(kind_body["count"], 1);
    assert_eq!(kind_body["rows"][0]["kind"], "verdict");

    let ledger_table = env.run(&["store", "ledger", "--repo", &repo_str]);
    assert_eq!(ledger_table.status.code(), Some(0));
    assert!(String::from_utf8_lossy(&ledger_table.stdout).contains("SEQ"));

    // `store verdicts` with exact repo lookup and journal check.
    let verdicts = env.run(&["store", "verdicts", "--repo", &repo_str, "--json"]);
    assert_eq!(verdicts.status.code(), Some(0));
    let verdicts_body: Value = serde_json::from_slice(&verdicts.stdout).unwrap();
    assert_eq!(verdicts_body["exists"], true);
    assert_eq!(verdicts_body["count"], 1);
    assert_eq!(verdicts_body["verdicts"][0]["journalMatch"], false);
    assert_eq!(verdicts_body["journal"]["chainOk"], true);

    let verdicts_table = env.run(&["store", "verdicts", "--all"]);
    assert_eq!(verdicts_table.status.code(), Some(0));
    assert!(String::from_utf8_lossy(&verdicts_table.stdout).contains("RESULT"));

    // Write a matching uncounted gate-journal entry under WORKIT_STORE_DIR and verify text mode notes `(uncounted)`.
    let v_id = verdicts_body["verdicts"][0]["id"].as_str().unwrap();
    let v_head = verdicts_body["verdicts"][0]["head"].as_str().unwrap();
    let v_res = verdicts_body["verdicts"][0]["result"].as_str().unwrap();
    let target = wk_store::journal::JournalTarget {
        dir: env.store.clone(),
        counted_by_gate: false,
    };
    wk_store::journal::append_entry(
        &target,
        &wk_store::journal::GateRecord {
            kind: "verdict".to_owned(),
            id: v_id.to_owned(),
            at: "2026-01-05T00:00:01.000Z".to_owned(),
            repo: Some(repo_id.clone()),
            head: Some(v_head.to_owned()),
            result: Some(v_res.to_owned()),
            target: None,
        },
    )
    .unwrap();
    let verdicts_matched_text = env.run(&["store", "verdicts", "--repo", &repo_str]);
    assert_eq!(verdicts_matched_text.status.code(), Some(0));
    assert!(
        String::from_utf8_lossy(&verdicts_matched_text.stdout).contains("match (uncounted)"),
        "expected uncounted marker in text output: {}",
        String::from_utf8_lossy(&verdicts_matched_text.stdout)
    );

    // `store stats` reports counts and file sizes.
    let stats = env.run(&["store", "stats", "--json"]);
    assert_eq!(stats.status.code(), Some(0));
    let stats_body: Value = serde_json::from_slice(&stats.stdout).unwrap();
    assert_eq!(stats_body["exists"], true);
    assert_eq!(stats_body["reposIndexed"], 1);
    assert_eq!(stats_body["totalEvents"], 3);
    assert_eq!(stats_body["projections"]["verdicts"], 1);
    assert_eq!(stats_body["projections"]["checkRuns"], 1);
    assert!(stats_body["files"]["dbBytes"].as_u64().unwrap() > 0);
    assert!(stats_body["latestSeq"].as_i64().unwrap() >= 3);

    let stats_text = env.run(&["store", "stats"]);
    assert_eq!(stats_text.status.code(), Some(0));
    assert!(String::from_utf8_lossy(&stats_text.stdout).contains("projections"));

    // Standalone 0-byte workit.db maps to missing (exit 3); foreign SQLite DB maps to exit 1.
    let empty_store = env.root.join("empty-store");
    fs::create_dir_all(&empty_store).unwrap();
    fs::write(empty_store.join("workit.db"), b"").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(
            empty_store.join("workit.db"),
            fs::Permissions::from_mode(0o600),
        )
        .unwrap();
    }
    let empty_stats = Command::new(BIN)
        .args(["store", "stats", "--json"])
        .env("WORKIT_STORE_DIR", &empty_store)
        .output()
        .unwrap();
    assert_eq!(
        empty_stats.status.code(),
        Some(3),
        "stderr: {}",
        String::from_utf8_lossy(&empty_stats.stderr)
    );

    let foreign_store = env.root.join("foreign-store");
    fs::create_dir_all(&foreign_store).unwrap();
    let foreign_db = foreign_store.join("workit.db");
    {
        let conn = rusqlite::Connection::open(&foreign_db).unwrap();
        conn.execute("CREATE TABLE unrelated (x INTEGER)", [])
            .unwrap();
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&foreign_db, fs::Permissions::from_mode(0o600)).unwrap();
    }
    let foreign_stats = Command::new(BIN)
        .args(["store", "stats", "--json"])
        .env("WORKIT_STORE_DIR", &foreign_store)
        .output()
        .unwrap();
    assert_eq!(foreign_stats.status.code(), Some(1));

    // Bad CLI invocations exit 2.
    assert_eq!(
        env.run(&["store", "ledger", "--all", "--repo", &repo_str])
            .status
            .code(),
        Some(2)
    );
    assert_eq!(
        env.run(&["store", "ledger", "--last", "0"]).status.code(),
        Some(2)
    );
    assert_eq!(
        env.run(&["store", "verdicts", "--all", "--repo", &repo_str])
            .status
            .code(),
        Some(2)
    );
    assert_eq!(
        env.run(&["store", "stats", "--bogus"]).status.code(),
        Some(2)
    );
}
