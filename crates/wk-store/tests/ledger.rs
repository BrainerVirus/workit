//! The schema holds real ledgers whole, and answers fast.
#![allow(clippy::indexing_slicing, clippy::panic, clippy::unwrap_used)]

mod common;

use std::collections::HashSet;
use std::time::Instant;

use common::Temp;
use rusqlite::types::Value;
use rusqlite::{Transaction, params};
use serde_json::Value as Json;
use wk_store::Store;

/// Ledgers that `make-ledgers.mjs` wrote with the product's own functions.
const LEDGERS: &str = include_str!("fixtures/ledgers.json");

struct Line {
    bytes: Vec<u8>,
    hash: Vec<u8>,
}

fn lines(ledger: &str) -> Vec<Line> {
    let all: Json = serde_json::from_str(LEDGERS).unwrap();
    let of = |line: &Json, key: &str| line[key].as_str().unwrap().to_owned();
    let lines = all[ledger].as_array().unwrap();
    lines
        .iter()
        .map(|line| Line {
            bytes: of(line, "line").into_bytes(),
            hash: unhex(&of(line, "sha256")).unwrap(),
        })
        .collect()
}

fn unhex(text: &str) -> Option<Vec<u8>> {
    (0..text.len())
        .step_by(2)
        .map(|at| u8::from_str_radix(text.get(at..at + 2)?, 16).ok())
        .collect()
}

/// The rules an import has to follow; it is not built yet.
fn import(db: &Transaction<'_>, kind: &str, place: &str, repo: Option<&str>, lines: &[Line]) {
    db.execute(
        "INSERT INTO source (kind, place, repo) VALUES (?1, ?2, ?3)",
        (kind, place, repo),
    )
    .unwrap();
    let source = db.last_insert_rowid();
    let mut ids = HashSet::new();
    for (at, line) in lines.iter().enumerate() {
        let row: Json = serde_json::from_slice(&line.bytes).unwrap_or_default();
        let text = |key: &str| row[key].as_str();
        let is_row = text("id").and(text("type")).and(text("at")).is_some();
        let fault = match text("id") {
            _ if !is_row => Some("damaged"),
            Some(id) if !ids.insert(id.to_owned()) => Some("repeated"),
            _ => None,
        };
        let branch = text("branch").filter(|_| repo.is_some()).map(|name| {
            db.execute(
                "INSERT OR IGNORE INTO branch (repo, name) VALUES (?1, ?2)",
                (repo, name),
            )
            .unwrap();
            db.query_row(
                "SELECT id FROM branch WHERE repo = ?1 AND name = ?2",
                (repo, name),
                |row| row.get::<_, i64>(0),
            )
            .unwrap()
        });
        let kept = match String::from_utf8(line.bytes.clone()) {
            Ok(text) => Value::Text(text),
            Err(error) => Value::Blob(error.into_bytes()),
        };
        db.execute(
            "INSERT INTO event (source, nr, fault, id, repo, branch, type, at, head, pr, fanout,
                                mirrored, line, line_hash, prev_hash, row_hash)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, unixepoch(?8, 'subsec') * 1000, ?9, ?10, ?11,
                     ?12, ?13, ?14, ?15, ?16)",
            params![
                source,
                i64::try_from(at + 1).unwrap(),
                fault,
                text("id"),
                repo,
                branch,
                text("type"),
                text("at"),
                text("head").and_then(unhex),
                row["pr"].as_i64(),
                text("fanout"),
                text("mirroredFrom").is_some(),
                kept,
                line.hash,
                text("prevHash").and_then(unhex),
                text("rowHash").and_then(unhex),
            ],
        )
        .unwrap_or_else(|error| panic!("{place} line {}: {error}", at + 1));
    }
}

fn store(temp: &Temp) -> Store {
    let mut store = Store::open(&temp.join("store")).unwrap();
    store
        .write(|db| db.execute("INSERT INTO repo VALUES ('r', 'demo', 'work', 1, NULL)", []))
        .unwrap();
    store
}

fn number(store: &Store, sql: &str) -> i64 {
    let db = store.connection();
    db.query_row(sql, [], |row| row.get(0)).unwrap()
}

/// Rows that name a line which none before them in their source is.
const BROKEN_LINKS: &str = "SELECT count(*) FROM event e WHERE prev_hash IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM event before WHERE before.source = e.source
                    AND before.nr < e.nr AND before.line_hash = e.prev_hash)";

#[test]
fn every_line_of_every_ledger_has_a_place_and_its_link() {
    let temp = Temp::new("ledgers");
    let mut store = store(&temp);
    let mut one = lines("one");
    // A write cut inside a character.
    one.push(Line {
        bytes: b"{\"what\":\"\xc3".to_vec(),
        hash: vec![0; 32],
    });
    let (other, mirror, sets) = (lines("other"), lines("mirror"), lines("sets"));
    store
        .write(|db| {
            import(db, "ledger", "clone-1", Some("r"), &one);
            import(db, "ledger", "clone-2", Some("r"), &other);
            import(db, "mirror", "git.example/acme/demo", Some("r"), &mirror);
            import(db, "sets", "sets", None, &sets);
            Ok(())
        })
        .unwrap();

    let mut kept: Vec<Vec<u8>> = Vec::new();
    let db = store.connection();
    let mut all = db
        .prepare("SELECT line FROM event ORDER BY source, nr")
        .unwrap();
    let mut rows = all.query([]).unwrap();
    while let Some(row) = rows.next().unwrap() {
        kept.push(match row.get(0).unwrap() {
            Value::Text(text) => text.into_bytes(),
            Value::Blob(bytes) => bytes,
            other => panic!("{other:?}"),
        });
    }
    drop(rows);
    drop(all);
    let written = [&one, &other, &mirror, &sets].into_iter().flatten();
    assert!(written.map(|line| &line.bytes).eq(kept.iter()));

    assert_eq!(number(&store, BROKEN_LINKS), 0);
    for (what, sql, expected) in [
        ("torn, no row, no UTF-8", "fault = 'damaged'", 3),
        ("written twice", "fault = 'repeated' AND id = 'check-1'", 1),
        (
            "one verdict in three ledgers",
            "id = 'verdict-1' AND type = 'verdict'",
            3,
        ),
        (
            "and as a set",
            "type = 'verdict.set' AND id = 'verdict-1' AND repo IS NULL",
            1,
        ),
        ("no time", "at IS NULL AND fault IS NULL", 1),
        ("before the chain", "row_hash IS NULL AND fault IS NULL", 2),
        ("a release", "type = 'released'", 1),
        (
            "for the person",
            "type IN ('needs.asked', 'needs.settled', 'person.seen')",
            3,
        ),
        (
            "unknown to this build",
            "type = 'a.type.of.a.later.workit'",
            1,
        ),
    ] {
        let sql = format!("SELECT count(*) FROM event WHERE {sql}");
        assert_eq!(number(&store, &sql), expected, "{what}");
    }

    // Retention takes the text of old checks; the chain stays whole.
    store
        .write(|db| db.execute("UPDATE event SET line = NULL WHERE type = 'check'", []))
        .unwrap();
    assert_eq!(number(&store, BROKEN_LINKS), 0);
}

#[test]
fn one_id_is_one_row_in_a_source() {
    let temp = Temp::new("one-id");
    let mut store = store(&temp);
    store
        .write(|db| {
            import(db, "ledger", "clone-1", Some("r"), &lines("other"));
            Ok(())
        })
        .unwrap();
    let again = store.write(|db| {
        db.execute(
            "INSERT INTO event (source, nr, id, type, line_hash) VALUES (1, 99, 'other-1', 'x', x'')",
            [],
        )
    });
    assert!(again.is_err());
}

/// The named queries of `ledger-queries.ts` that read a repository's newest
/// rows. Each finds them by an index and in order, so none reads the ledger
/// whole, whatever its size.
#[test]
fn the_newest_rows_come_from_an_index() {
    let temp = Temp::new("plans");
    let mut store = store(&temp);
    // About the ledger of a year: mostly checks, one release long ago.
    store
        .write(|db| {
            db.execute_batch(
                "INSERT INTO source (kind, place, repo) VALUES ('ledger', 'c', 'r');
                 INSERT INTO branch (repo, name) VALUES ('r', 'main'), ('r', 'feat/demo');
                 INSERT INTO event (source, nr, id, repo, branch, type, at, pr, fanout, line,
                                    line_hash)
                 WITH RECURSIVE n (n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM n WHERE n < 56000)
                 SELECT 1, n, 'e' || n, 'r', 1 + (n % 50 = 0),
                        iif(n = 100, 'released', iif(n % 9 = 0, 'person.seen', 'check')), n,
                        iif(n % 100 = 0, n / 100, NULL), iif(n % 70 = 0, 'f' || (n / 7000), NULL),
                        hex(randomblob(300)), randomblob(32) FROM n;",
            )
        })
        .unwrap();
    let db = store.connection();
    for (name, wanted, limit) in [
        (
            "ledger list",
            "type NOT IN ('needs.asked', 'needs.settled', 'person.seen')",
            20,
        ),
        ("newest released", "type = 'released'", 1),
        ("a branch", "branch = 2", 20),
        ("a pull request", "pr = 7", 20),
        ("a fanout", "fanout = 'f3'", 20),
    ] {
        let sql = format!(
            "SELECT line FROM event WHERE repo = 'r' AND fault IS NULL AND {wanted}
             ORDER BY at DESC, seq DESC LIMIT {limit}"
        );
        let plan: Vec<String> = db
            .prepare(&format!("EXPLAIN QUERY PLAN {sql}"))
            .unwrap()
            .query_map([], |row| row.get(3))
            .unwrap()
            .map(Result::unwrap)
            .collect();
        assert_eq!(plan.len(), 1, "{name}: {plan:?}");
        assert!(
            plan[0].starts_with("SEARCH event USING INDEX"),
            "{name}: {plan:?}"
        );
        let started = Instant::now();
        let mut query = db.prepare(&sql).unwrap();
        let found = query.query_map([], |_| Ok(())).unwrap().count();
        println!("{name}: {found} rows in {:?}, {plan:?}", started.elapsed());
        assert!(found > 0, "{name}");
    }
}
