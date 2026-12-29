//! Integration tests for `wk_store::query`: index-plan verification on a
//! 20,000-row ledger, read-only repo lookup & projection queries, FTS5 search,
//! and retention pruning with intact hash chains (#1253 / #1254 Slice 7).
#![allow(clippy::indexing_slicing, clippy::panic, clippy::unwrap_used)]

mod common;

use std::fs;
use std::process::Command;

use common::Temp;
use serde_json::json;
use wk_store::identity;
use wk_store::import::{SourceKind, SourceSpec, import_bytes, import_checkout};
use wk_store::query::{
    CheckFilter, DecisionFilter, EventFilter, SearchFilter, VerdictFilter, decode_hex, list_checks,
    list_decisions, list_events, list_repos, list_verdicts, preview_prune_old_checks,
    prune_old_checks, search_store,
};
use wk_store::{Store, open_read_only};

const BROKEN_LINKS: &str = "SELECT count(*) FROM event e WHERE prev_hash IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM event before WHERE before.source = e.source
                    AND before.nr < e.nr AND before.line_hash = e.prev_hash)";

fn git(dir: &std::path::Path, args: &[&str]) {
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

#[test]
fn given_20k_events_when_indexed_queries_run_then_every_query_uses_an_index_and_hides_noise() {
    let temp = Temp::new("query-plans");
    let mut store = Store::open(&temp.join("store")).unwrap();
    store
        .write(|db| {
            db.execute_batch(
                "INSERT INTO repo VALUES ('r1', 'demo', 'work', 1, NULL);
                 INSERT INTO source (kind, place, repo) VALUES ('ledger', 'c1', 'r1');
                 INSERT INTO branch (repo, name) VALUES ('r1', 'main'), ('r1', 'feat/fast');
                 INSERT INTO event (source, nr, id, repo, branch, type, at, head, pr, fanout, line, line_hash)
                 WITH RECURSIVE n (n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM n WHERE n < 20000)
                 SELECT 1, n, 'e' || n, 'r1', 1 + (n % 40 = 0),
                        iif(n = 100, 'released', iif(n % 7 = 0, 'person.seen', 'check')),
                        1700000000000 + n,
                        iif(n % 500 = 0, x'aabbccdd', NULL),
                        iif(n % 200 = 0, n / 200, NULL),
                        iif(n % 300 = 0, 'fan-' || (n / 300), NULL),
                        '{\"id\":\"e' || n || '\"}',
                        randomblob(32)
                 FROM n;",
            )
        })
        .unwrap();

    let ro = open_read_only(&temp.join("store")).unwrap();

    let newest = list_events(
        &ro,
        &EventFilter {
            repo: "r1",
            ..EventFilter::default()
        },
    )
    .unwrap();
    assert_eq!(newest.len(), 20);
    assert!(newest.iter().all(|e| e.event_type != "person.seen"));
    assert!(newest.windows(2).all(|w| w[0].at >= w[1].at));

    let with_hidden = list_events(
        &ro,
        &EventFilter {
            repo: "r1",
            include_hidden: true,
            limit: Some(50),
            ..EventFilter::default()
        },
    )
    .unwrap();
    assert!(with_hidden.iter().any(|e| e.event_type == "person.seen"));

    let rel = list_events(
        &ro,
        &EventFilter {
            repo: "r1",
            event_type: Some("released"),
            ..EventFilter::default()
        },
    )
    .unwrap();
    assert_eq!(rel.len(), 1);
    assert_eq!(rel[0].id, "e100");

    let on_branch = list_events(
        &ro,
        &EventFilter {
            repo: "r1",
            branch: Some("feat/fast"),
            limit: Some(10),
            ..EventFilter::default()
        },
    )
    .unwrap();
    assert_eq!(on_branch.len(), 10);
    assert!(
        on_branch
            .iter()
            .all(|e| e.branch.as_deref() == Some("feat/fast"))
    );

    let on_pr = list_events(
        &ro,
        &EventFilter {
            repo: "r1",
            pr: Some(6),
            ..EventFilter::default()
        },
    )
    .unwrap();
    assert_eq!(on_pr.len(), 1);
    assert_eq!(on_pr[0].pr, Some(6));

    let hidden_pr = list_events(
        &ro,
        &EventFilter {
            repo: "r1",
            pr: Some(7),
            ..EventFilter::default()
        },
    )
    .unwrap();
    assert!(hidden_pr.is_empty());

    let shown_pr = list_events(
        &ro,
        &EventFilter {
            repo: "r1",
            pr: Some(7),
            include_hidden: true,
            ..EventFilter::default()
        },
    )
    .unwrap();
    assert_eq!(shown_pr.len(), 1);
    assert_eq!(shown_pr[0].event_type, "person.seen");

    let on_fanout = list_events(
        &ro,
        &EventFilter {
            repo: "r1",
            fanout: Some("fan-5"),
            ..EventFilter::default()
        },
    )
    .unwrap();
    assert_eq!(on_fanout.len(), 1);
    assert_eq!(on_fanout[0].fanout.as_deref(), Some("fan-5"));

    let on_head = list_events(
        &ro,
        &EventFilter {
            repo: "r1",
            head: Some(&[0xaa, 0xbb, 0xcc, 0xdd]),
            limit: Some(50),
            ..EventFilter::default()
        },
    )
    .unwrap();
    assert!(!on_head.is_empty());
    assert!(
        on_head
            .iter()
            .all(|e| e.head.as_deref() == Some("aabbccdd"))
    );

    let missing_branch = list_events(
        &ro,
        &EventFilter {
            repo: "r1",
            branch: Some("no-such-branch"),
            ..EventFilter::default()
        },
    )
    .unwrap();
    assert!(missing_branch.is_empty());

    for (name, sql) in [
        (
            "default list",
            "SELECT e.seq, e.id, e.repo, b.name, e.type, e.at, e.head, e.pr, e.fanout, e.mirrored, e.line \
             FROM event e LEFT JOIN branch b ON b.id = e.branch \
             WHERE e.repo = 'r1' AND e.fault IS NULL \
             AND e.type NOT IN ('needs.asked', 'needs.settled', 'person.seen') \
             ORDER BY e.at DESC, e.seq DESC LIMIT 20",
        ),
        (
            "by type",
            "SELECT e.seq, e.id, e.repo, b.name, e.type, e.at, e.head, e.pr, e.fanout, e.mirrored, e.line \
             FROM event e LEFT JOIN branch b ON b.id = e.branch \
             WHERE e.repo = 'r1' AND e.fault IS NULL \
             AND e.type = 'released' ORDER BY e.at DESC, e.seq DESC LIMIT 20",
        ),
        (
            "by branch",
            "SELECT e.seq, e.id, e.repo, b.name, e.type, e.at, e.head, e.pr, e.fanout, e.mirrored, e.line \
             FROM event e LEFT JOIN branch b ON b.id = e.branch \
             WHERE e.repo = 'r1' AND e.fault IS NULL \
             AND e.branch = 2 ORDER BY e.at DESC, e.seq DESC LIMIT 20",
        ),
        (
            "by pr",
            "SELECT e.seq, e.id, e.repo, b.name, e.type, e.at, e.head, e.pr, e.fanout, e.mirrored, e.line \
             FROM event e LEFT JOIN branch b ON b.id = e.branch \
             WHERE e.repo = 'r1' AND e.fault IS NULL \
             AND e.pr = 6 AND e.pr IS NOT NULL ORDER BY e.at DESC, e.seq DESC LIMIT 20",
        ),
        (
            "by fanout",
            "SELECT e.seq, e.id, e.repo, b.name, e.type, e.at, e.head, e.pr, e.fanout, e.mirrored, e.line \
             FROM event e LEFT JOIN branch b ON b.id = e.branch \
             WHERE e.repo = 'r1' AND e.fault IS NULL \
             AND e.fanout = 'fan-5' AND e.fanout IS NOT NULL ORDER BY e.at DESC, e.seq DESC LIMIT 20",
        ),
        (
            "by head",
            "SELECT e.seq, e.id, e.repo, b.name, e.type, e.at, e.head, e.pr, e.fanout, e.mirrored, e.line \
             FROM event e LEFT JOIN branch b ON b.id = e.branch \
             WHERE e.repo = 'r1' AND e.fault IS NULL \
             AND e.head = x'aabbccdd' AND e.head IS NOT NULL ORDER BY e.at DESC, e.seq DESC LIMIT 20",
        ),
    ] {
        let plan: Vec<String> = ro
            .prepare(&format!("EXPLAIN QUERY PLAN {sql}"))
            .unwrap()
            .query_map([], |r| r.get(3))
            .unwrap()
            .map(Result::unwrap)
            .collect();
        assert!(
            plan.iter().any(|p| p.contains("INDEX event_")),
            "{name} did not use an event index: {plan:?}"
        );
        assert!(
            !plan.iter().any(|p| p.starts_with("SCAN e")),
            "{name} performed a full table scan: {plan:?}"
        );
    }
}

#[test]
fn given_imported_checkout_when_read_only_queries_and_fts_search_run_then_projections_match() {
    let temp = Temp::new("ro-queries");
    let store_dir = temp.join("store");
    let repo = temp.join("repo");
    let other_repo = temp.join("other-repo");
    fs::create_dir_all(&repo).unwrap();
    fs::create_dir_all(&other_repo).unwrap();

    for (dir, remote) in [
        (&repo, "https://github.com/acme/alpha.git"),
        (&other_repo, "https://github.com/acme/beta.git"),
    ] {
        git(dir, &["init", "-b", "main"]);
        fs::write(dir.join("f.txt"), "hi\n").unwrap();
        git(dir, &["add", "."]);
        git(dir, &["commit", "-m", "init"]);
        git(dir, &["remote", "add", "origin", remote]);
    }

    let head1 = "1111111111111111111111111111111111111111";
    let head2 = "2222222222222222222222222222222222222222";
    let tree1 = "3333333333333333333333333333333333333333";
    let patch1 = "4444444444444444444444444444444444444444";

    let lines = [
        json!({
            "id": "chk-old",
            "type": "check",
            "at": "2026-01-01T00:00:00.000Z",
            "branch": "feat/x",
            "head": head1,
            "tree": tree1,
            "name": "lint",
            "exitCode": 0,
            "durationMs": 420
        }),
        json!({
            "id": "ver-1",
            "type": "verdict",
            "at": "2026-06-01T00:00:00.000Z",
            "branch": "feat/x",
            "pr": 42,
            "head": head1,
            "patchId": patch1,
            "result": "verified",
            "lane": "full",
            "model": "gemini-4-carbon"
        }),
        json!({
            "id": "void-1",
            "type": "verdict.voided",
            "at": "2026-06-02T00:00:00.000Z",
            "branch": "feat/x",
            "target": "ver-1"
        }),
        json!({
            "id": "ver-2",
            "type": "verdict",
            "at": "2026-06-03T00:00:00.000Z",
            "branch": "feat/x",
            "pr": 42,
            "head": head2,
            "result": "verified",
            "lane": "focused"
        }),
        json!({
            "id": "dec-1",
            "type": "decision",
            "at": "2026-06-04T00:00:00.000Z",
            "branch": "feat/x",
            "what": "Keep foo-bar protocol stable across C++ clients"
        }),
        json!({
            "id": "rul-1",
            "type": "ruling",
            "at": "2026-06-05T00:00:00.000Z",
            "branch": "feat/x",
            "supersedes": "dec-1",
            "what": "Superseding foo-bar ruling for Rust native store"
        }),
    ];
    let ledger = repo.join(".git").join("workit").join("ledger");
    fs::create_dir_all(&ledger).unwrap();
    let payload: String = lines.iter().map(|v| format!("{v}\n")).collect();
    fs::write(ledger.join("ledger.jsonl"), payload).unwrap();

    let mut store = Store::open(&store_dir).unwrap();
    let imported = import_checkout(&mut store, &repo, "work").unwrap();
    assert_eq!(imported.import.events_inserted, 6);
    drop(store);

    let ro = open_read_only(&store_dir).unwrap();

    assert_eq!(
        identity::find_repo(&ro, &repo).unwrap().as_deref(),
        Some(imported.identity.repo.as_str())
    );
    assert_eq!(identity::find_repo(&ro, &other_repo).unwrap(), None);
    assert!(!other_repo.join(".git/workit/clone-id").exists());

    let repos = list_repos(&ro).unwrap();
    assert_eq!(repos.len(), 1);
    assert_eq!(repos[0].id, imported.identity.repo);
    assert_eq!(repos[0].scope, "work");
    assert_eq!(repos[0].events, 6);
    assert_eq!(repos[0].active_clones, 1);
    assert_eq!(repos[0].remotes, vec!["github.com/acme/alpha"]);

    let active_v = list_verdicts(
        &ro,
        &VerdictFilter {
            repo: &imported.identity.repo,
            ..VerdictFilter::default()
        },
    )
    .unwrap();
    assert_eq!(active_v.len(), 1);
    assert_eq!(active_v[0].id, "ver-2");
    assert_eq!(active_v[0].head, head2);

    let all_v = list_verdicts(
        &ro,
        &VerdictFilter {
            repo: &imported.identity.repo,
            include_voided: true,
            ..VerdictFilter::default()
        },
    )
    .unwrap();
    assert_eq!(all_v.len(), 2);

    let by_patch = list_verdicts(
        &ro,
        &VerdictFilter {
            repo: &imported.identity.repo,
            patch_id: decode_hex(patch1).as_deref(),
            include_voided: true,
            ..VerdictFilter::default()
        },
    )
    .unwrap();
    assert_eq!(by_patch.len(), 1);
    assert_eq!(by_patch[0].id, "ver-1");
    assert!(by_patch[0].voided_by.is_some());

    let checks = list_checks(
        &ro,
        &CheckFilter {
            repo: &imported.identity.repo,
            tree: decode_hex(tree1).as_deref(),
            name: Some("lint"),
            ..CheckFilter::default()
        },
    )
    .unwrap();
    assert_eq!(checks.len(), 1);
    assert_eq!(checks[0].id, "chk-old");
    assert_eq!(checks[0].exit, Some(0));
    assert_eq!(checks[0].duration_ms, Some(420));

    let active_d = list_decisions(
        &ro,
        &DecisionFilter {
            repo: &imported.identity.repo,
            ..DecisionFilter::default()
        },
    )
    .unwrap();
    assert_eq!(active_d.len(), 1);
    assert_eq!(active_d[0].id, "rul-1");
    assert_eq!(active_d[0].kind, "ruling");

    let all_d = list_decisions(
        &ro,
        &DecisionFilter {
            repo: &imported.identity.repo,
            include_superseded: true,
            ..DecisionFilter::default()
        },
    )
    .unwrap();
    assert_eq!(all_d.len(), 2);

    let hits = search_store(
        &ro,
        &SearchFilter {
            query: "foo-bar",
            repo: Some(&imported.identity.repo),
            ..SearchFilter::default()
        },
    )
    .unwrap();
    assert_eq!(hits.len(), 2);
    assert!(
        hits.iter()
            .all(|h| h.text.is_some() && h.event_id.is_some())
    );

    let ruling_only = search_store(
        &ro,
        &SearchFilter {
            query: "foo-bar",
            repo: Some(&imported.identity.repo),
            kind: Some("ruling"),
            ..SearchFilter::default()
        },
    )
    .unwrap();
    assert_eq!(ruling_only.len(), 1);
    assert_eq!(ruling_only[0].event_id.as_deref(), Some("rul-1"));

    let empty = search_store(
        &ro,
        &SearchFilter {
            query: "   ",
            ..SearchFilter::default()
        },
    )
    .unwrap();
    assert!(empty.is_empty());
}

#[test]
fn given_old_checks_and_decisions_when_pruned_then_only_old_check_lines_null_and_chain_and_import_hold()
 {
    let temp = Temp::new("retention-prune");
    let mut store = Store::open(&temp.join("store")).unwrap();
    store
        .write(|db| {
            db.execute(
                "INSERT INTO repo VALUES ('r1', 'demo', 'work', 1, NULL)",
                [],
            )
        })
        .unwrap();

    let l1 = json!({
        "id": "chk-old",
        "type": "check",
        "at": "2025-01-01T00:00:00.000Z",
        "name": "test",
        "exitCode": 0,
        "durationMs": 100
    })
    .to_string();
    let h1 = wk_core::sha256::hex(l1.as_bytes());
    let l2 = json!({
        "id": "dec-old",
        "type": "decision",
        "at": "2025-01-02T00:00:00.000Z",
        "what": "Old decision must never be pruned",
        "prevHash": h1
    })
    .to_string();
    let h2 = wk_core::sha256::hex(l2.as_bytes());
    let l3 = json!({
        "id": "chk-new",
        "type": "check",
        "at": "2026-12-20T00:00:00.000Z",
        "name": "lint",
        "exitCode": 0,
        "durationMs": 50,
        "prevHash": h2
    })
    .to_string();

    let spec = SourceSpec {
        kind: SourceKind::Ledger,
        place: "clone-1",
        repo: Some("r1"),
        clone: None,
    };
    let mut initial = format!("{l1}\n{l2}\n{l3}\n");
    let rep = import_bytes(&mut store, spec, initial.as_bytes()).unwrap();
    assert_eq!(rep.events_inserted, 3);

    let cutoff = 1_767_225_600_000_i64;
    let preview = preview_prune_old_checks(store.connection(), Some("r1"), cutoff).unwrap();
    assert_eq!(preview.matched_rows, 1);
    assert!(preview.bytes_reclaimed > 0);
    assert!(preview.dry_run);

    let pruned = prune_old_checks(&mut store, Some("r1"), cutoff, false).unwrap();
    assert_eq!(pruned.matched_rows, 1);
    assert_eq!(pruned.bytes_reclaimed, preview.bytes_reclaimed);
    assert!(!pruned.dry_run);

    let again = prune_old_checks(&mut store, Some("r1"), cutoff, false).unwrap();
    assert_eq!(again.matched_rows, 0);

    let events = list_events(
        store.connection(),
        &EventFilter {
            repo: "r1",
            ..EventFilter::default()
        },
    )
    .unwrap();
    let old_chk = events.iter().find(|e| e.id == "chk-old").unwrap();
    let old_dec = events.iter().find(|e| e.id == "dec-old").unwrap();
    let new_chk = events.iter().find(|e| e.id == "chk-new").unwrap();
    assert!(old_chk.pruned && old_chk.line.is_none());
    assert!(!old_dec.pruned && old_dec.line.is_some());
    assert!(!new_chk.pruned && new_chk.line.is_some());

    let checks = list_checks(
        store.connection(),
        &CheckFilter {
            repo: "r1",
            ..CheckFilter::default()
        },
    )
    .unwrap();
    assert_eq!(checks.len(), 2);
    let broken: i64 = store
        .connection()
        .query_row(BROKEN_LINKS, [], |r| r.get(0))
        .unwrap();
    assert_eq!(broken, 0);

    let h3 = wk_core::sha256::hex(l3.as_bytes());
    let l4 = json!({
        "id": "ver-after",
        "type": "verdict",
        "at": "2026-12-21T00:00:00.000Z",
        "head": "5555555555555555555555555555555555555555",
        "result": "verified",
        "prevHash": h3
    })
    .to_string();
    initial.push_str(&l4);
    initial.push('\n');
    let next = import_bytes(&mut store, spec, initial.as_bytes()).unwrap();
    assert_eq!(next.events_inserted, 1);
    assert_eq!(next.verdicts_projected, 1);
}
