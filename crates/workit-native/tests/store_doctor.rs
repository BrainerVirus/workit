//! `store doctor` names every state of a store and changes no byte of it.
#![allow(clippy::indexing_slicing, clippy::panic, clippy::unwrap_used)]

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, SystemTime};

use rusqlite::Connection;
use rusqlite::config::DbConfig;
use serde_json::{Value, json};
use wk_store::Store;
use wk_store::schema::{Change, MIGRATIONS, Migration};

/// A store of its own per test, removed at the end.
struct Temp(PathBuf);

impl Temp {
    fn new(name: &str) -> Self {
        let dir =
            Path::new(env!("CARGO_TARGET_TMPDIR")).join(format!("{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        Self(dir)
    }

    /// A name that must be escaped in SQLite's file URI.
    fn store(&self) -> PathBuf {
        self.0.join("a store #1 100%25 ñ")
    }

    fn healthy(&self) -> PathBuf {
        drop(Store::open(&self.store()).unwrap());
        self.store()
    }
}

impl Drop for Temp {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn run(dir: &Path, args: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_workit-native"))
        .args(["store", "doctor"])
        .args(args)
        .env("WORKIT_STORE_DIR", dir)
        .output()
        .unwrap()
}

type Files = BTreeMap<PathBuf, (Vec<u8>, SystemTime)>;

fn files(dir: &Path) -> Files {
    let Ok(entries) = fs::read_dir(dir) else {
        return Files::new();
    };
    entries
        .map(|entry| {
            let path = entry.unwrap().path();
            let changed = fs::metadata(&path).unwrap().modified().unwrap();
            (path.clone(), (fs::read(&path).unwrap(), changed))
        })
        .collect()
}

/// The JSON report, after checking that both forms agree on the state and the
/// exit code, and that neither changed, made or removed a file.
fn doctor(dir: &Path, state: &str, code: i32) -> Value {
    let before = files(dir);
    let there = dir.exists();
    let text = run(dir, &[]);
    let json = run(dir, &["--json"]);
    let after = files(dir);
    assert_eq!(
        before.keys().collect::<Vec<_>>(),
        after.keys().collect::<Vec<_>>()
    );
    assert!(before == after, "{state}: a file was changed");
    assert_eq!(dir.exists(), there);

    let printed = String::from_utf8_lossy(&text.stdout).into_owned();
    let report: Value = serde_json::from_slice(&json.stdout).unwrap();
    assert_eq!(report["state"], state, "{report:#}");
    assert!(
        printed.contains(&format!("state        {state}\n")),
        "{printed}"
    );
    assert_eq!(text.status.code(), Some(code), "{printed}");
    assert_eq!(json.status.code(), Some(code), "{report:#}");
    for problem in report["problems"].as_array().unwrap() {
        assert!(
            printed.contains(problem["message"].as_str().unwrap()),
            "{printed}"
        );
    }
    report
}

fn problems(report: &Value) -> Vec<&str> {
    let problems = report["problems"].as_array().unwrap();
    problems
        .iter()
        .map(|problem| problem["name"].as_str().unwrap())
        .collect()
}

fn private(path: &Path, bytes: &[u8]) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, bytes).unwrap();
    #[cfg(unix)]
    fs::set_permissions(path, std::os::unix::fs::PermissionsExt::from_mode(0o600)).unwrap();
}

fn with(next: Migration) -> Vec<Migration> {
    let mut all = MIGRATIONS.to_vec();
    all.push(next);
    all
}

/// Leaves its last change in the -wal file, as a killed process does.
fn change_without_checkpoint(dir: &Path, sql: &str) {
    let store = Store::open(dir).unwrap();
    let db = store.connection();
    db.set_db_config(DbConfig::SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE, true)
        .unwrap();
    db.execute_batch(sql).unwrap();
}

#[test]
fn a_healthy_store() {
    let temp = Temp::new("healthy");
    let dir = temp.healthy();
    let report = doctor(&dir, "healthy", 0);
    assert_eq!(report["path"], Store::path_in(&dir).to_str().unwrap());
    assert_eq!(
        report["schema"],
        json!({ "version": MIGRATIONS.len(), "compatible_from": 1 })
    );
    assert_eq!(report["known_schema"], MIGRATIONS.len());
    assert_eq!(report["sqlite"], rusqlite::version());
    assert_eq!(report["journal_mode"], "wal");
    assert_eq!(report["integrity"], "ok");
    assert_eq!(report["file_system"]["network"], false);
    assert_eq!(report["problems"], json!([]));
    let size = fs::metadata(Store::path_in(&dir)).unwrap().len();
    assert_eq!(report["files"]["workit.db"]["bytes"], size);
    if cfg!(unix) {
        assert_eq!(report["directory"]["mode"], "0700");
        assert_eq!(report["files"]["workit.db"]["mode"], "0600");
    }

    // Copied or restored without the two files SQLite keeps beside it.
    for name in ["workit.db-wal", "workit.db-shm"] {
        fs::remove_file(dir.join(name)).unwrap();
    }
    let report = doctor(&dir, "healthy", 0);
    assert_eq!(report["integrity"], "ok");
}

#[test]
fn a_store_in_use_is_read_and_its_writer_goes_on() {
    let temp = Temp::new("in-use");
    let dir = temp.store();
    let mut store = Store::open(&dir).unwrap();
    let mut add = |id: &str| {
        store
            .write(|db| {
                db.execute(
                    "INSERT INTO repo VALUES (?1, 'demo', 'work', 1, NULL)",
                    [id],
                )
            })
            .unwrap()
    };
    add("before");
    let output = run(&dir, &["--json"]);
    let report: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(report["state"], "healthy", "{report:#}");
    add("after");
}

/// Big enough that a command of somebody else ends while the doctor reads.
fn filled(dir: &Path) {
    let store = Store::open(dir).unwrap();
    let rows = "WITH RECURSIVE n (n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM n WHERE n < 60000)
                INSERT INTO repo SELECT hex(randomblob(16)), hex(randomblob(150)), 'work', n, NULL FROM n;
                PRAGMA wal_checkpoint(TRUNCATE);";
    store.connection().execute_batch(rows).unwrap();
}

/// One short command: opens, changes pages everywhere, commits and closes.
fn short_command(dir: &Path) {
    let store = Store::open(dir).unwrap();
    let change = "DELETE FROM repo WHERE rowid IN (SELECT abs(random()) % 60000 FROM repo LIMIT 300);
                  INSERT INTO repo SELECT hex(randomblob(16)), hex(randomblob(150)), 'work', created_at, NULL
                    FROM repo LIMIT 300;
                  PRAGMA wal_checkpoint(TRUNCATE);";
    store.connection().execute_batch(change).unwrap();
}

#[test]
fn short_commands_of_others_never_make_a_healthy_store_look_damaged() {
    let temp = Temp::new("others");
    let dir = temp.store();
    filled(&dir);
    let done = AtomicBool::new(false);
    let states: Vec<String> = std::thread::scope(|scope| {
        scope.spawn(|| {
            while !done.load(Ordering::Relaxed) {
                short_command(&dir);
            }
        });
        let states = (0..25).map(|_| state(&run(&dir, &["--json"]))).collect();
        done.store(true, Ordering::Relaxed);
        states
    });
    assert!(states.iter().all(|state| state == "healthy"), "{states:?}");
}

#[test]
fn a_command_that_starts_during_the_check_is_busy_and_not_damage() {
    let temp = Temp::new("starts");
    let dir = temp.store();
    filled(&dir);
    let mut states = Vec::new();
    // Later and later, until one starts in the middle of a check.
    for round in 0..20 {
        for name in ["workit.db-wal", "workit.db-shm"] {
            fs::remove_file(dir.join(name)).unwrap();
        }
        states.push(std::thread::scope(|scope| {
            let doctor = scope.spawn(|| state(&run(&dir, &["--json"])));
            std::thread::sleep(Duration::from_millis(8 * round));
            short_command(&dir);
            doctor.join().unwrap()
        }));
        if states.last().unwrap() != "healthy" {
            break;
        }
    }
    assert_eq!(states.last().unwrap(), "busy", "{states:?}");
}

fn state(output: &Output) -> String {
    let report: Value = serde_json::from_slice(&output.stdout).unwrap();
    report["state"].as_str().unwrap().to_owned()
}

#[test]
fn changes_that_are_only_in_the_wal_are_read_or_said_to_be_unread() {
    let temp = Temp::new("wal");
    let dir = temp.healthy();
    change_without_checkpoint(
        &dir,
        "UPDATE meta SET value = '7' WHERE key = 'schema_version'",
    );
    let report = doctor(&dir, "healthy", 0);
    assert_eq!(report["schema"]["version"], 7, "{report:#}");
    assert_eq!(report["notes"].as_array().unwrap().len(), 1, "{report:#}");

    fs::remove_file(dir.join("workit.db-shm")).unwrap();
    let report = doctor(&dir, "unread", 1);
    assert_eq!(report["integrity"], "not checked");
    drop(Store::open(&dir).unwrap());
    doctor(&dir, "healthy", 0);
}

#[test]
fn no_store_yet() {
    let temp = Temp::new("missing");
    let report = doctor(&temp.store(), "missing", 3);
    assert_eq!(report["directory"], Value::Null);
    assert_eq!(report["schema"], Value::Null);
    assert_ne!(report["file_system"], Value::Null);
    assert_eq!(fs::read_dir(&temp.0).unwrap().count(), 0);

    private(&Store::path_in(&temp.store()), b"");
    doctor(&temp.store(), "missing", 3);
}

#[test]
fn a_damaged_store() {
    let temp = Temp::new("damaged");
    let dir = temp.healthy();
    let path = Store::path_in(&dir);
    let whole = fs::read(&path).unwrap();

    // Every page but the first two, so the versions may still be read.
    let mut bytes = whole.clone();
    bytes[8192..].fill(0xA5);
    private(&path, &bytes);
    let report = doctor(&dir, "damaged", 1);
    assert_eq!(report["integrity"], "damaged");

    private(&path, &whole[..whole.len() / 2]);
    doctor(&dir, "damaged", 1);
    private(&path, &whole[..50]);
    doctor(&dir, "damaged", 1);

    // Not a byte of the header is left: nothing tells what it was.
    private(&path, &vec![0; whole.len()]);
    doctor(&dir, "not-a-database", 1);
}

#[test]
fn a_store_whose_database_is_gone() {
    let temp = Temp::new("lost");
    let dir = temp.healthy();
    fs::remove_file(Store::path_in(&dir)).unwrap();
    doctor(&dir, "lost", 1);
}

#[test]
fn a_newer_store() {
    let temp = Temp::new("newer");
    let dir = temp.store();
    let adds = Migration {
        change: Change::Additive,
        sql: "CREATE TABLE later (n INTEGER) STRICT;",
    };
    drop(Store::open_with(&dir, &with(adds)).unwrap());
    let report = doctor(&dir, "healthy", 0);
    assert_eq!(report["notes"].as_array().unwrap().len(), 1, "{report:#}");

    let dir = temp.0.join("breaks");
    let breaks = Migration {
        change: Change::Breaking,
        sql: "ALTER TABLE repo DROP COLUMN gone_at;",
    };
    drop(Store::open_with(&dir, &with(breaks)).unwrap());
    let report = doctor(&dir, "newer", 1);
    assert_eq!(
        report["schema"],
        json!({ "version": MIGRATIONS.len() + 1, "compatible_from": MIGRATIONS.len() + 1 })
    );
    assert_eq!(report["integrity"], "ok");
}

#[test]
fn a_read_only_store() {
    let temp = Temp::new("read-only");
    let dir = temp.healthy();
    let set = |on: bool| {
        for name in ["workit.db", "workit.db-wal", "workit.db-shm"] {
            let file = dir.join(name);
            #[cfg(unix)]
            let permissions = {
                use std::os::unix::fs::PermissionsExt;
                fs::Permissions::from_mode(if on { 0o400 } else { 0o600 })
            };
            #[cfg(windows)]
            let permissions = {
                let mut permissions = fs::metadata(&file).unwrap().permissions();
                permissions.set_readonly(on);
                permissions
            };
            fs::set_permissions(&file, permissions).unwrap();
        }
    };
    set(true);
    let report = std::panic::catch_unwind(|| doctor(&dir, "read-only", 1));
    set(false);
    let report = report.unwrap();
    assert_eq!(report["integrity"], "ok", "{report:#}");
    assert_eq!(problems(&report), ["read-only"]);
}

/// SQLite has to make -wal and -shm, and a new store its database.
#[cfg(unix)]
#[test]
fn a_directory_nobody_may_write() {
    use std::os::unix::fs::PermissionsExt;
    let temp = Temp::new("read-only-dir");
    let dir = temp.healthy();
    for name in ["workit.db-wal", "workit.db-shm"] {
        fs::remove_file(dir.join(name)).unwrap();
    }
    let empty = temp.0.join("empty");
    fs::create_dir(&empty).unwrap();
    let set = |mode| {
        for dir in [&dir, &empty] {
            fs::set_permissions(dir, fs::Permissions::from_mode(mode)).unwrap();
        }
    };
    set(0o500);
    let opened = [&dir, &empty].map(|dir| Store::open(dir).is_ok());
    let reports = std::panic::catch_unwind(|| {
        let report = doctor(&dir, "read-only", 1);
        assert_eq!(report["integrity"], "ok");
        doctor(&empty, "read-only", 1);
        doctor(&empty.join("below"), "read-only", 1);
    });
    set(0o700);
    assert_eq!(opened, [false, false]);
    reports.unwrap();
}

#[test]
fn the_unfinished_change_of_a_dead_process() {
    let temp = Temp::new("hot-journal");
    let dir = temp.healthy();
    let db = Connection::open(Store::path_in(&dir)).unwrap();
    // More than the cache holds, so a part is in the database already.
    db.execute_batch(
        "PRAGMA journal_mode = DELETE; PRAGMA cache_size = 1; BEGIN;
         INSERT INTO repo VALUES ('half', hex(randomblob(100000)), 'work', 1, NULL);
         INSERT INTO repo VALUES ('done', hex(randomblob(100000)), 'work', 1, NULL);",
    )
    .unwrap();
    let dead = temp.0.join("dead");
    for name in ["workit.db", "workit.db-journal"] {
        private(&dead.join(name), &fs::read(dir.join(name)).unwrap());
    }
    drop(db);

    let report = doctor(&dead, "unread", 1);
    assert_eq!(problems(&report), ["unread"]);
    drop(Store::open(&dead).unwrap());
    doctor(&dead, "healthy", 0);
}

#[test]
fn a_file_of_somebody_else() {
    let temp = Temp::new("foreign");
    let dir = temp.store();
    let path = Store::path_in(&dir);
    private(
        &path,
        &b"not a database, but dear to somebody\n".repeat(200),
    );
    doctor(&dir, "not-a-database", 1);

    for mode in ["DELETE", "WAL"] {
        let _ = fs::remove_file(&path);
        private(&path, b"");
        let db = Connection::open(&path).unwrap();
        db.execute_batch(&format!(
            "PRAGMA journal_mode = {mode}; CREATE TABLE bookmarks (url TEXT)"
        ))
        .unwrap();
        drop(db);
        let report = doctor(&dir, "foreign", 1);
        assert_eq!(report["schema"], Value::Null);
    }
}

#[cfg(unix)]
#[test]
fn an_exposed_or_linked_store() {
    use std::os::unix::fs::{PermissionsExt, symlink};
    let temp = Temp::new("exposed");
    let dir = temp.healthy();
    let path = Store::path_in(&dir);
    fs::set_permissions(&path, fs::Permissions::from_mode(0o644)).unwrap();
    let report = doctor(&dir, "exposed", 1);
    assert_eq!(report["files"]["workit.db"]["mode"], "0644");

    let linked = temp.0.join("linked");
    fs::create_dir(&linked).unwrap();
    symlink(&path, Store::path_in(&linked)).unwrap();
    doctor(&linked, "not-a-file", 1);
}
