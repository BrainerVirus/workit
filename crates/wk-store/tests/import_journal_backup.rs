//! Integration tests for `wk_store::import`, `wk_store::journal`, and
//! `wk_store::backup` (#1254 Slice 4).
#![allow(clippy::indexing_slicing, clippy::panic, clippy::unwrap_used)]

mod common;

use std::collections::HashMap;
use std::ffi::OsString;
use std::fs;
use std::path::Path;
use std::process::Command;

use common::Temp;
use serde_json::Value as Json;
use wk_core::store_dir::Platform;
use wk_store::import::{SourceKind, SourceSpec, import_bytes, import_checkout};
use wk_store::journal::{GateRecord, append_entry, read_journal, resolve_target_with};
use wk_store::schema::{Change, MIGRATIONS, Migration};
use wk_store::{Store, open_read_only};

const LEDGERS: &str = include_str!("fixtures/ledgers.json");

fn fixture_bytes(ledger: &str) -> Vec<u8> {
    let all: Json = serde_json::from_str(LEDGERS).unwrap();
    let mut out = Vec::new();
    for row in all[ledger].as_array().unwrap() {
        out.extend_from_slice(row["line"].as_str().unwrap().as_bytes());
        out.push(b'\n');
    }
    out
}

fn number(store: &Store, sql: &str) -> i64 {
    store.connection().query_row(sql, [], |r| r.get(0)).unwrap()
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

#[test]
fn given_real_ledgers_when_imported_then_events_projections_voids_and_fts_populate() {
    let temp = Temp::new("import-full");
    let mut store = Store::open(&temp.join("store")).unwrap();
    store
        .write(|db| db.execute("INSERT INTO repo VALUES ('r', 'demo', 'work', 1, NULL)", []))
        .unwrap();

    let mut one = fixture_bytes("one");
    one.extend_from_slice(b"{\"what\":\"\xc3\n");
    let other = fixture_bytes("other");
    let mirror = fixture_bytes("mirror");
    let sets = fixture_bytes("sets");

    let r1 = import_bytes(
        &mut store,
        SourceSpec {
            kind: SourceKind::Ledger,
            place: "clone-1",
            repo: Some("r"),
            clone: None,
        },
        &one,
    )
    .unwrap();
    assert!(!r1.unchanged);
    assert!(!r1.skipped_foreign_ledger);
    assert_eq!(r1.fault_damaged, 3);
    assert_eq!(r1.fault_repeated, 1);
    assert_eq!(r1.verdicts_projected, 1);
    assert_eq!(r1.verdicts_voided, 1);
    assert_eq!(r1.checks_projected, 2);
    assert_eq!(r1.decisions_projected, 4);
    assert_eq!(r1.decisions_superseded, 1);

    let r2 = import_bytes(
        &mut store,
        SourceSpec {
            kind: SourceKind::Ledger,
            place: "clone-2",
            repo: Some("r"),
            clone: None,
        },
        &other,
    )
    .unwrap();
    assert_eq!(r2.verdicts_projected, 1);
    assert_eq!(r2.checks_projected, 1);

    import_bytes(
        &mut store,
        SourceSpec {
            kind: SourceKind::Mirror,
            place: "git.example/acme/demo",
            repo: Some("r"),
            clone: None,
        },
        &mirror,
    )
    .unwrap();
    import_bytes(
        &mut store,
        SourceSpec {
            kind: SourceKind::Sets,
            place: "sets",
            repo: None,
            clone: None,
        },
        &sets,
    )
    .unwrap();

    assert_eq!(
        number(
            &store,
            "SELECT count(*) FROM event e WHERE prev_hash IS NOT NULL
             AND NOT EXISTS (SELECT 1 FROM event b WHERE b.source = e.source
                             AND b.nr < e.nr AND b.line_hash = e.prev_hash)"
        ),
        0
    );
    assert_eq!(
        number(
            &store,
            "SELECT count(*) FROM verdict WHERE voided_by IS NOT NULL"
        ),
        3
    );
    assert_eq!(
        number(
            &store,
            "SELECT count(*) FROM verdict WHERE voided_by IS NULL"
        ),
        0
    );
    assert_eq!(
        number(
            &store,
            "SELECT count(*) FROM decision WHERE superseded_by IS NOT NULL"
        ),
        1
    );
    assert_eq!(
        number(
            &store,
            "SELECT count(*) FROM search WHERE search MATCH 'Rust'"
        ),
        1
    );
    assert_eq!(
        number(
            &store,
            "SELECT count(*) FROM check_run WHERE name = 'test' AND exit = 0"
        ),
        2
    );
}

#[test]
fn given_superseding_ruling_imported_before_superseded_decision_then_both_orders_link() {
    let temp = Temp::new("import-out-of-order");
    let mut store = Store::open(&temp.join("store")).unwrap();
    store
        .write(|db| db.execute("INSERT INTO repo VALUES ('r', 'demo', 'work', 1, NULL)", []))
        .unwrap();

    let newer = br#"{"v":1,"id":"rul-2","at":"2026-01-05T00:00:02.000Z","type":"ruling","what":"new rule","supersedes":"dec-1"}"#;
    let older = br#"{"v":1,"id":"dec-1","at":"2026-01-05T00:00:01.000Z","type":"decision","what":"old rule"}"#;

    let r_new = import_bytes(
        &mut store,
        SourceSpec {
            kind: SourceKind::Ledger,
            place: "clone-b",
            repo: Some("r"),
            clone: None,
        },
        newer,
    )
    .unwrap();
    assert_eq!(r_new.decisions_projected, 1);
    assert_eq!(r_new.decisions_superseded, 0);

    let r_old = import_bytes(
        &mut store,
        SourceSpec {
            kind: SourceKind::Ledger,
            place: "clone-a",
            repo: Some("r"),
            clone: None,
        },
        older,
    )
    .unwrap();
    assert_eq!(r_old.decisions_projected, 1);
    assert_eq!(r_old.decisions_superseded, 1);
    assert_eq!(
        number(
            &store,
            "SELECT count(*) FROM decision WHERE kind = 'decision' AND superseded_by IS NOT NULL"
        ),
        1
    );
}

#[test]
fn given_appended_or_rewritten_ledger_when_reimported_then_deltas_append_and_rewrites_refuse() {
    let temp = Temp::new("import-incremental");
    let mut store = Store::open(&temp.join("store")).unwrap();
    store
        .write(|db| db.execute("INSERT INTO repo VALUES ('r', 'demo', 'work', 1, NULL)", []))
        .unwrap();

    let all: Json = serde_json::from_str(LEDGERS).unwrap();
    let other_lines = all["other"].as_array().unwrap();
    let mut first_part = Vec::new();
    first_part.extend_from_slice(other_lines[0]["line"].as_str().unwrap().as_bytes());
    first_part.push(b'\n');

    let spec = SourceSpec {
        kind: SourceKind::Ledger,
        place: "clone-inc",
        repo: Some("r"),
        clone: None,
    };
    let a = import_bytes(&mut store, spec, &first_part).unwrap();
    assert_eq!(a.events_inserted, 1);

    let same = import_bytes(&mut store, spec, &first_part).unwrap();
    assert!(same.unchanged);
    assert_eq!(same.events_inserted, 0);

    let mut extended = first_part.clone();
    for item in &other_lines[1..] {
        extended.extend_from_slice(item["line"].as_str().unwrap().as_bytes());
        extended.push(b'\n');
    }
    let delta = import_bytes(&mut store, spec, &extended).unwrap();
    assert!(!delta.unchanged);
    assert_eq!(delta.events_inserted, other_lines.len() - 1);
    assert_eq!(
        number(&store, "SELECT count(*) FROM event"),
        other_lines.len() as i64
    );

    assert!(import_bytes(&mut store, spec, &first_part).is_err());
    let mut tampered = extended.clone();
    tampered[0] = b' ';
    assert!(import_bytes(&mut store, spec, &tampered).is_err());
}

#[test]
fn given_clone_that_changes_origin_when_reimported_then_old_ledger_is_not_imported_into_new_repo() {
    let temp = Temp::new("foreign-ledger");
    let mut store = Store::open(&temp.join("store")).unwrap();
    let repo = temp.join("repo");
    fs::create_dir_all(&repo).unwrap();
    git(&repo, &["init", "-b", "main"]);
    fs::write(repo.join("README.md"), "hi\n").unwrap();
    git(&repo, &["add", "."]);
    git(&repo, &["commit", "-m", "init"]);
    git(
        &repo,
        &[
            "remote",
            "add",
            "origin",
            "https://github.com/acme/alpha.git",
        ],
    );

    let ledger_dir = repo.join(".git").join("workit").join("ledger");
    fs::create_dir_all(&ledger_dir).unwrap();
    fs::write(ledger_dir.join("ledger.jsonl"), fixture_bytes("other")).unwrap();

    let first = import_checkout(&mut store, &repo, "work").unwrap();
    assert!(first.ledger_found);
    assert_eq!(first.import.events_inserted, 3);

    git(
        &repo,
        &[
            "remote",
            "add",
            "upstream",
            "https://github.com/acme/alpha.git",
        ],
    );
    git(
        &repo,
        &[
            "remote",
            "set-url",
            "origin",
            "https://github.com/acme/beta.git",
        ],
    );

    let second = import_checkout(&mut store, &repo, "work").unwrap();
    assert_ne!(second.identity.repo, first.identity.repo);
    assert!(second.import.skipped_foreign_ledger);
    assert_eq!(second.import.events_inserted, 0);
    assert_eq!(
        number(
            &store,
            &format!(
                "SELECT count(*) FROM event WHERE repo = '{}'",
                second.identity.repo
            )
        ),
        0
    );
}

#[test]
fn given_gate_journal_when_appended_voided_and_tampered_then_target_and_chain_rules_hold() {
    let env_map: HashMap<&str, &str> = HashMap::from([
        ("HOME", "/tmp/spoofed-home"),
        ("XDG_DATA_HOME", "/tmp/spoofed-xdg"),
        ("LOCALAPPDATA", r"C:\spoofed"),
    ]);
    let target = resolve_target_with(
        Platform::Linux,
        |k| env_map.get(k).map(OsString::from),
        Some(Path::new("/home/real")),
    )
    .unwrap();
    assert!(target.counted_by_gate);
    assert_eq!(
        target.dir,
        Path::new("/home/real/.local/share/workit/store")
    );

    let temp = Temp::new("journal");
    let custom_dir = temp.join("custom-store");
    let test_target = resolve_target_with(
        Platform::CURRENT,
        |k| (k == "WORKIT_STORE_DIR").then(|| custom_dir.as_os_str().to_owned()),
        Some(Path::new("/home/real")),
    )
    .unwrap();
    assert!(!test_target.counted_by_gate);
    assert_eq!(test_target.dir, custom_dir);

    let r1 = append_entry(
        &test_target,
        &GateRecord {
            kind: "verdict".to_owned(),
            id: "v-1".to_owned(),
            at: "2026-01-05T00:00:01.000Z".to_owned(),
            repo: Some("repo-1".to_owned()),
            head: Some("a".repeat(40)),
            result: Some("verified".to_owned()),
            target: None,
        },
    )
    .unwrap();
    assert_eq!(r1.seq, 1);
    assert!(!r1.counted_by_gate);

    let state = read_journal(&custom_dir).unwrap();
    assert!(state.chain_ok);
    assert_eq!(state.entries.len(), 1);
    assert_eq!(
        state
            .active_verdict("repo-1", &"a".repeat(40))
            .map(|e| e.record.id.as_str()),
        Some("v-1")
    );

    append_entry(
        &test_target,
        &GateRecord {
            kind: "verdict.voided".to_owned(),
            id: "v-void-1".to_owned(),
            at: "2026-01-05T00:00:02.000Z".to_owned(),
            repo: Some("repo-1".to_owned()),
            head: None,
            result: None,
            target: Some("v-1".to_owned()),
        },
    )
    .unwrap();
    let state2 = read_journal(&custom_dir).unwrap();
    assert!(state2.chain_ok);
    assert!(state2.active_verdict("repo-1", &"a".repeat(40)).is_none());

    let raw = fs::read_to_string(test_target.file_path()).unwrap();
    fs::write(test_target.file_path(), raw.replace("verified", "forged")).unwrap();
    let tampered = read_journal(&custom_dir).unwrap();
    assert!(!tampered.chain_ok);
}

#[test]
fn given_live_store_when_backed_up_or_migrated_then_vacuum_copy_is_standalone_and_safe() {
    let temp = Temp::new("backup");
    let store_dir = temp.join("store");
    let mut store = Store::open(&store_dir).unwrap();
    store
        .write(|db| db.execute("INSERT INTO repo VALUES ('r', 'demo', 'work', 1, NULL)", []))
        .unwrap();

    let dest = temp.join("copies").join("snap.db");
    store.backup_to(&dest).unwrap();
    assert!(store.backup_to(&dest).is_err());

    let copy_dir = temp.join("verify-copy");
    fs::create_dir_all(&copy_dir).unwrap();
    fs::copy(&dest, Store::path_in(&copy_dir)).unwrap();
    let ro = open_read_only(&copy_dir).unwrap();
    let count: i64 = ro
        .query_row("SELECT count(*) FROM repo WHERE id = 'r'", [], |r| r.get(0))
        .unwrap();
    assert_eq!(count, 1);
    drop(ro);
    drop(store);

    let v2: Vec<Migration> = MIGRATIONS
        .iter()
        .copied()
        .chain(std::iter::once(Migration {
            change: Change::Additive,
            sql: "CREATE TABLE extra_v2 (id INTEGER PRIMARY KEY) STRICT;",
        }))
        .collect();
    let upgraded = Store::open_with(&store_dir, &v2).unwrap();
    drop(upgraded);

    let backups_dir = store_dir.join("backups");
    let entries: Vec<_> = fs::read_dir(&backups_dir)
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    assert!(
        entries
            .iter()
            .any(|name| name.starts_with("workit.v1.") && name.ends_with(".db")),
        "expected pre-migration backup in {entries:?}"
    );
}
