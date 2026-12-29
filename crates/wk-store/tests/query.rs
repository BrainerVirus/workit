//! Integration tests for indexed store queries (`wk_store::query`):
//! `query_ledger`, `query_verdicts`, `store_stats`, and `EXPLAIN QUERY PLAN`
//! index checks (#1253, #1254).
#![allow(clippy::indexing_slicing, clippy::panic, clippy::unwrap_used)]

mod common;

use std::ffi::OsString;
use std::fs;
use std::path::Path;
use std::process::Command;

use common::Temp;
use rusqlite::params;
use wk_core::store_dir::Platform;
use wk_store::identity;
use wk_store::import::{SourceKind, SourceSpec, import_bytes};
use wk_store::journal::{GateRecord, append_entry, read_journal, resolve_target_with};
use wk_store::query::{LedgerQuery, VerdictQuery, query_ledger, query_verdicts, store_stats};
use wk_store::{Store, open_read_only};

#[test]
fn given_2500_synthetic_events_when_query_ledger_runs_then_last_10_returns_newest_via_index() {
    let temp = Temp::new("query-bench");
    let store_dir = temp.join("store");
    let mut store = Store::open(&store_dir).unwrap();
    store
        .write(|db| {
            db.execute_batch(
                "INSERT INTO repo VALUES ('repo-a', 'alpha', 'work', 1, NULL);
                 INSERT INTO repo VALUES ('repo-b', 'beta', 'personal', 1, NULL);
                 INSERT INTO source (kind, place, repo) VALUES ('ledger', 'clone-a', 'repo-a');
                 INSERT INTO source (kind, place, repo) VALUES ('ledger', 'clone-b', 'repo-b');
                 INSERT INTO branch (repo, name) VALUES ('repo-a', 'main'), ('repo-a', 'feat/fast');
                 INSERT INTO branch (repo, name) VALUES ('repo-b', 'main');
                 INSERT INTO event (source, nr, id, repo, branch, type, at, pr, line, line_hash)
                 WITH RECURSIVE n(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM n WHERE n < 2400)
                 SELECT 1, n, 'ev-a-' || n, 'repo-a',
                        CASE WHEN n % 4 = 0 THEN 2 ELSE 1 END,
                        CASE WHEN n % 10 = 0 THEN 'decision' ELSE 'check' END,
                        1700000000000 + n * 1000,
                        CASE WHEN n % 20 = 0 THEN 42 ELSE NULL END,
                        json_object('id', 'ev-a-' || n, 'n', n),
                        randomblob(32)
                 FROM n;
                 INSERT INTO event (source, nr, id, repo, branch, type, at, pr, line, line_hash)
                 WITH RECURSIVE n(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM n WHERE n < 200)
                 SELECT 2, n, 'ev-b-' || n, 'repo-b', 3, 'check',
                        1700005000000 + n * 1000, NULL,
                        json_object('id', 'ev-b-' || n, 'n', n),
                        randomblob(32)
                 FROM n;",
            )
        })
        .unwrap();
    drop(store);

    let db = open_read_only(&store_dir).unwrap();

    // Verify SQLite uses indexes rather than scanning `event` for each scoped filter.
    for (label, sql) in [
        (
            "repo only",
            "SELECT e.seq FROM event e LEFT JOIN repo r ON r.id = e.repo LEFT JOIN branch b ON b.id = e.branch
             WHERE e.fault IS NULL AND e.repo = 'repo-a' ORDER BY e.at DESC, e.seq DESC LIMIT 10",
        ),
        (
            "repo + kind",
            "SELECT e.seq FROM event e LEFT JOIN repo r ON r.id = e.repo LEFT JOIN branch b ON b.id = e.branch
             WHERE e.fault IS NULL AND e.repo = 'repo-a' AND e.type = 'decision' ORDER BY e.at DESC, e.seq DESC LIMIT 10",
        ),
        (
            "repo + branch",
            "SELECT e.seq FROM event e LEFT JOIN repo r ON r.id = e.repo LEFT JOIN branch b ON b.id = e.branch
             WHERE e.fault IS NULL AND e.repo = 'repo-a' AND e.branch = 2 ORDER BY e.at DESC, e.seq DESC LIMIT 10",
        ),
        (
            "repo + pr",
            "SELECT e.seq FROM event e LEFT JOIN repo r ON r.id = e.repo LEFT JOIN branch b ON b.id = e.branch
             WHERE e.fault IS NULL AND e.repo = 'repo-a' AND e.pr = 42 ORDER BY e.at DESC, e.seq DESC LIMIT 10",
        ),
    ] {
        let plans: Vec<String> = db
            .prepare(&format!("EXPLAIN QUERY PLAN {sql}"))
            .unwrap()
            .query_map([], |r| r.get(3))
            .unwrap()
            .map(Result::unwrap)
            .collect();
        assert!(
            plans.first().is_some_and(|p| {
                p.starts_with("SEARCH e USING INDEX event_")
                    || p.starts_with("SEARCH e USING COVERING INDEX event_")
            }),
            "{label}: expected indexed SEARCH on event, got {plans:?}"
        );
        assert!(
            !plans.iter().any(|p| p.contains("USE TEMP B-TREE FOR ORDER BY")),
            "{label}: unexpected temp B-tree sort in {plans:?}"
        );
    }

    let last_10 = query_ledger(
        &db,
        &LedgerQuery {
            repo: Some("repo-a"),
            limit: 10,
            ..LedgerQuery::default()
        },
    )
    .unwrap();
    assert_eq!(last_10.len(), 10);
    assert_eq!(last_10[0].id.as_deref(), Some("ev-a-2400"));
    assert_eq!(last_10[9].id.as_deref(), Some("ev-a-2391"));
    assert_eq!(last_10[0].repo_name.as_deref(), Some("alpha"));
    assert_eq!(last_10[0].branch.as_deref(), Some("feat/fast"));
    assert_eq!(
        last_10[0].line.as_ref().and_then(|v| v["n"].as_i64()),
        Some(2400)
    );

    let by_kind_and_branch = query_ledger(
        &db,
        &LedgerQuery {
            repo: Some("repo-a"),
            kind: Some("decision"),
            branch: Some("feat/fast"),
            limit: 5,
            ..LedgerQuery::default()
        },
    )
    .unwrap();
    assert_eq!(by_kind_and_branch.len(), 5);
    assert_eq!(by_kind_and_branch[0].id.as_deref(), Some("ev-a-2400"));
    assert_eq!(by_kind_and_branch[1].id.as_deref(), Some("ev-a-2380"));
    assert!(
        by_kind_and_branch
            .iter()
            .all(|r| r.kind.as_deref() == Some("decision"))
    );
    assert!(
        by_kind_and_branch
            .iter()
            .all(|r| r.branch.as_deref() == Some("feat/fast"))
    );

    let missing_branch = query_ledger(
        &db,
        &LedgerQuery {
            repo: Some("repo-a"),
            branch: Some("no-such-branch"),
            limit: 10,
            ..LedgerQuery::default()
        },
    )
    .unwrap();
    assert!(missing_branch.is_empty());

    let across_all = query_ledger(
        &db,
        &LedgerQuery {
            repo: None,
            limit: 5,
            ..LedgerQuery::default()
        },
    )
    .unwrap();
    assert_eq!(across_all.len(), 5);
    assert_eq!(across_all[0].repo.as_deref(), Some("repo-b"));
    assert_eq!(across_all[0].id.as_deref(), Some("ev-b-200"));
}

#[test]
fn given_verdicts_and_gate_journal_when_queried_then_matching_voided_and_tampered_states_report_accurately()
 {
    let temp = Temp::new("query-verdicts");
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
            head: Some(head1.clone()),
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
            head: Some(head2.clone()),
            result: Some("verified".to_owned()),
            target: None,
        },
    )
    .unwrap();

    let journal = read_journal(&store_dir).unwrap();
    let db = open_read_only(&store_dir).unwrap();

    let report = query_verdicts(
        &db,
        &VerdictQuery {
            repo: Some("repo-v"),
            limit: 10,
            ..VerdictQuery::default()
        },
        Some(&journal),
    )
    .unwrap();
    assert!(report.journal_chain_ok);
    assert_eq!(report.verdicts.len(), 2);
    // Newest first: ver-2 (voided) then ver-1 (active + journal_match).
    assert_eq!(report.verdicts[0].id.as_deref(), Some("ver-2"));
    assert!(report.verdicts[0].voided_by.is_some());
    assert!(!report.verdicts[0].journal_match);

    assert_eq!(report.verdicts[1].id.as_deref(), Some("ver-1"));
    assert!(report.verdicts[1].voided_by.is_none());
    assert!(report.verdicts[1].journal_match);
    assert_eq!(report.verdicts[1].pr, Some(11));

    // Exact 40-char head filter and short prefix filter both find ver-1.
    let by_full = query_verdicts(
        &db,
        &VerdictQuery {
            repo: Some("repo-v"),
            head: Some(&head1),
            limit: 10,
            ..VerdictQuery::default()
        },
        Some(&journal),
    )
    .unwrap();
    assert_eq!(by_full.verdicts.len(), 1);
    assert_eq!(by_full.verdicts[0].id.as_deref(), Some("ver-1"));

    let by_prefix = query_verdicts(
        &db,
        &VerdictQuery {
            repo: Some("repo-v"),
            head: Some("aaaaaaa"),
            limit: 10,
            ..VerdictQuery::default()
        },
        Some(&journal),
    )
    .unwrap();
    assert_eq!(by_prefix.verdicts.len(), 1);
    assert_eq!(by_prefix.verdicts[0].id.as_deref(), Some("ver-1"));

    // Stats check.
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

    // Unused params sanity check (ensures sqlite parameter binding works cleanly for PR filter).
    let by_pr = query_verdicts(
        &db,
        &VerdictQuery {
            repo: Some("repo-v"),
            pr: Some(11),
            limit: 5,
            ..VerdictQuery::default()
        },
        Some(&journal),
    )
    .unwrap();
    assert_eq!(by_pr.verdicts.len(), 1);
    assert_eq!(by_pr.verdicts[0].id.as_deref(), Some("ver-1"));

    // Verify invalid non-hex head returns empty without error.
    let invalid_head = query_verdicts(
        &db,
        &VerdictQuery {
            repo: Some("repo-v"),
            head: Some("zzzz-not-hex"),
            limit: 5,
            ..VerdictQuery::default()
        },
        Some(&journal),
    )
    .unwrap();
    assert!(invalid_head.verdicts.is_empty());

    // Tampered journal forces journal_match = false.
    let mut bad_journal = journal;
    bad_journal.chain_ok = false;
    let tampered = query_verdicts(
        &db,
        &VerdictQuery {
            repo: Some("repo-v"),
            head: Some(&head1),
            limit: 5,
            ..VerdictQuery::default()
        },
        Some(&bad_journal),
    )
    .unwrap();
    assert!(!tampered.journal_chain_ok);
    assert!(!tampered.verdicts[0].journal_match);

    // Silence unused import warning if params isn't needed directly.
    let _ = params![];
}

#[test]
fn given_deleted_and_recreated_local_repo_at_same_path_when_resolve_readonly_runs_then_returns_none()
 {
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
        identity::resolve_readonly(store.connection(), &repo_dir).unwrap(),
        Some(first.repo.clone())
    );
    drop(store);

    // Delete the repo and create a brand-new local repository at the exact same path.
    fs::remove_dir_all(&repo_dir).unwrap();
    fs::create_dir_all(&repo_dir).unwrap();
    git(&repo_dir, &["init", "-b", "main"]);
    fs::write(repo_dir.join("b.txt"), "second\n").unwrap();
    git(&repo_dir, &["add", "."]);
    git(&repo_dir, &["commit", "-m", "init 2"]);

    let db = open_read_only(&store_dir).unwrap();
    assert_eq!(
        identity::resolve_readonly(&db, &repo_dir).unwrap(),
        None,
        "a new repository created at a previously seen path must never inherit the old repo id"
    );
}
