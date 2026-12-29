//! Integration tests for `wk_store::query::{store_stats, verdict_matches_journal}`
//! and read-only repository identity (`identity::find_repo`) (#1253, #1254).
#![allow(clippy::indexing_slicing, clippy::panic, clippy::unwrap_used)]

mod common;

use std::ffi::OsString;
use std::fs;
use std::path::Path;
use std::process::Command;

use common::Temp;
use wk_core::store_dir::Platform;
use wk_store::identity;
use wk_store::import::{SourceKind, SourceSpec, import_bytes};
use wk_store::journal::{GateRecord, append_entry, read_journal, resolve_target_with};
use wk_store::query::{VerdictFilter, list_verdicts, store_stats, verdict_matches_journal};
use wk_store::{Store, open_read_only};

#[test]
fn given_verdicts_and_gate_journal_when_stats_and_journal_match_run_then_counts_and_tampering_report_accurately()
 {
    let temp = Temp::new("query-stats-journal");
    let store_dir = temp.join("store");
    let mut store = Store::open(&store_dir).unwrap();
    store
        .write(|db| {
            db.execute(
                "INSERT INTO repo VALUES ('repo-v', 'demo', 'work', 1, NULL)",
                [],
            )
        })
        .unwrap();

    let head1 = "a".repeat(40);
    let head2 = "b".repeat(40);
    let ledger = format!(
        concat!(
            r#"{{"v":1,"id":"ver-1","at":"2026-01-05T00:00:01.000Z","type":"verdict","branch":"feat/a","head":"{h1}","pr":11,"result":"verified","lane":"focused","model":"claude"}}"#,
            "\n",
            r#"{{"v":1,"id":"ver-2","at":"2026-01-05T00:00:02.000Z","type":"verdict","branch":"feat/b","head":"{h2}","pr":12,"result":"verified","lane":"quick"}}"#,
            "\n",
            r#"{{"v":1,"id":"void-2","at":"2026-01-05T00:00:03.000Z","type":"verdict.voided","target":"ver-2"}}"#,
            "\n",
            r#"{{"v":1,"id":"chk-1","at":"2026-01-05T00:00:04.000Z","type":"check","name":"test","exitCode":0,"durationMs":120}}"#,
            "\n",
            r#"{{"v":1,"id":"dec-1","at":"2026-01-05T00:00:05.000Z","type":"decision","what":"use sqlite"}}"#,
            "\n",
        ),
        h1 = head1,
        h2 = head2,
    );
    import_bytes(
        &mut store,
        SourceSpec {
            kind: SourceKind::Ledger,
            place: "clone-v",
            repo: Some("repo-v"),
            clone: None,
        },
        ledger.as_bytes(),
    )
    .unwrap();
    drop(store);

    let target = resolve_target_with(
        Platform::CURRENT,
        |k| (k == "WORKIT_STORE_DIR").then(|| OsString::from(&store_dir)),
        Some(Path::new("/nonexistent")),
    )
    .unwrap();
    append_entry(
        &target,
        &GateRecord {
            kind: "verdict".to_owned(),
            id: "ver-1".to_owned(),
            at: "2026-01-05T00:00:01.000Z".to_owned(),
            repo: Some("repo-v".to_owned()),
            head: Some(head1),
            result: Some("verified".to_owned()),
            target: None,
        },
    )
    .unwrap();
    append_entry(
        &target,
        &GateRecord {
            kind: "verdict".to_owned(),
            id: "ver-2".to_owned(),
            at: "2026-01-05T00:00:02.000Z".to_owned(),
            repo: Some("repo-v".to_owned()),
            head: Some(head2),
            result: Some("verified".to_owned()),
            target: None,
        },
    )
    .unwrap();

    let journal = read_journal(&store_dir).unwrap();
    let db = open_read_only(&store_dir).unwrap();

    let verdicts = list_verdicts(
        &db,
        &VerdictFilter {
            repo: "repo-v",
            include_voided: true,
            limit: Some(10),
            ..VerdictFilter::default()
        },
    )
    .unwrap();
    assert_eq!(verdicts.len(), 2);
    // ver-2 is voided -> never matches gate journal.
    assert_eq!(verdicts[0].id, "ver-2");
    assert!(verdicts[0].voided_by.is_some());
    assert!(!verdict_matches_journal(&verdicts[0], Some(&journal)));

    // ver-1 is active -> matches intact journal.
    assert_eq!(verdicts[1].id, "ver-1");
    assert!(verdicts[1].voided_by.is_none());
    assert!(verdict_matches_journal(&verdicts[1], Some(&journal)));

    // Tampered journal fails closed.
    let mut bad_journal = journal;
    bad_journal.chain_ok = false;
    assert!(!verdict_matches_journal(&verdicts[1], Some(&bad_journal)));

    // Store stats check.
    let stats = store_stats(&db, &store_dir).unwrap();
    assert_eq!(stats.repos_indexed, 1);
    assert_eq!(stats.sources_indexed, 1);
    assert_eq!(stats.total_events, 5);
    assert_eq!(stats.fault_events, 0);
    assert_eq!(stats.verdicts_total, 2);
    assert_eq!(stats.verdicts_active, 1);
    assert_eq!(stats.check_runs_total, 1);
    assert_eq!(stats.decisions_total, 1);
    assert_eq!(stats.decisions_active, 1);
    assert_eq!(stats.latest_seq, Some(5));
    assert!(stats.latest_at_ms.is_some());
    assert!(stats.db_bytes > 0);
    assert_eq!(stats.schema_version, Some(1));
    assert!(stats.rows_by_kind.contains(&("verdict".to_owned(), 2)));
}

#[test]
fn given_deleted_and_recreated_local_repo_at_same_path_when_find_repo_runs_then_returns_none() {
    let temp = Temp::new("recreated-path");
    let store_dir = temp.join("store");
    let repo_dir = temp.join("repo");

    let git = |dir: &Path, args: &[&str]| {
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
    };

    fs::create_dir_all(&repo_dir).unwrap();
    git(&repo_dir, &["init", "-b", "main"]);
    fs::write(repo_dir.join("a.txt"), "first\n").unwrap();
    git(&repo_dir, &["add", "."]);
    git(&repo_dir, &["commit", "-m", "init 1"]);

    let mut store = Store::open(&store_dir).unwrap();
    let first = identity::resolve(&mut store, &repo_dir, "work").unwrap();
    assert_eq!(
        identity::find_repo(store.connection(), &repo_dir).unwrap(),
        Some(first.repo.clone())
    );
    drop(store);

    fs::remove_dir_all(&repo_dir).unwrap();
    fs::create_dir_all(&repo_dir).unwrap();
    git(&repo_dir, &["init", "-b", "main"]);
    fs::write(repo_dir.join("b.txt"), "second\n").unwrap();
    git(&repo_dir, &["add", "."]);
    git(&repo_dir, &["commit", "-m", "init 2"]);

    let db = open_read_only(&store_dir).unwrap();
    assert_eq!(
        identity::find_repo(&db, &repo_dir).unwrap(),
        None,
        "a new repository created at a previously seen path must never inherit the old repo id"
    );
}
