//! The store opens, or refuses and leaves the file alone.
#![allow(clippy::panic, clippy::unwrap_used)]

mod common;

use std::fs;
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::thread::sleep;
use std::time::{Duration, Instant};

use common::Temp;
use rusqlite::Connection;
use wk_store::schema::{Change, MIGRATIONS, Migration, Versions};
use wk_store::{Store, Why, open_read_only};

/// What a later build could know. The query never ends, so a process that
/// runs it is killed in the middle of the migration.
const ENDLESS: Migration = Migration {
    change: Change::Additive,
    sql: "CREATE TABLE later (n INTEGER) STRICT;
          INSERT INTO later WITH RECURSIVE n (n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM n)
            SELECT n FROM n;",
};
const ADDS: Migration = Migration {
    change: Change::Additive,
    sql: "CREATE TABLE later (n INTEGER) STRICT;",
};
const BREAKS: Migration = Migration {
    change: Change::Breaking,
    sql: "ALTER TABLE repo DROP COLUMN gone_at;",
};

fn and(next: Migration) -> Vec<Migration> {
    let mut all = MIGRATIONS.to_vec();
    all.push(next);
    all
}

fn number(db: &Connection, sql: &str) -> i64 {
    db.query_row(sql, [], |row| row.get(0)).unwrap()
}

fn add_repo(store: &mut Store, id: &str) {
    store
        .write(|db| {
            db.execute(
                "INSERT INTO repo VALUES (?1, 'demo', 'work', 1, NULL)",
                [id],
            )
        })
        .unwrap();
}

/// Not a test: what a second process does, chosen by the variables.
#[test]
fn second_process() {
    let (Some(dir), Ok(job)) = (std::env::var_os("WK_DIR"), std::env::var("WK_JOB")) else {
        return;
    };
    let dir = Path::new(&dir);
    if job == "endless" {
        let _ = Store::open_with(dir, &and(ENDLESS));
        return;
    }
    // All start together, once the parent says so.
    while !dir.with_extension("go").exists() {
        std::hint::spin_loop();
    }
    add_repo(&mut Store::open(dir).unwrap(), &job);
}

fn process(dir: &Path, job: &str) -> Child {
    Command::new(std::env::current_exe().unwrap())
        .args(["--exact", "second_process"])
        .env("WK_DIR", dir)
        .env("WK_JOB", job)
        .stdout(Stdio::null())
        .spawn()
        .unwrap()
}

#[test]
fn a_new_store_has_the_settings_that_cannot_be_changed_later() {
    let temp = Temp::new("new");
    let mut store = Store::open(&temp.join("a/store")).unwrap();
    let db = store.connection();
    assert_eq!(number(db, "PRAGMA auto_vacuum"), 2);
    assert_eq!(number(db, "PRAGMA page_size"), 4096);
    assert_eq!(number(db, "PRAGMA foreign_keys"), 1);
    assert_eq!(number(db, "PRAGMA synchronous"), 1);
    let mode: String = db
        .query_row("PRAGMA journal_mode", [], |row| row.get(0))
        .unwrap();
    assert_eq!(mode, "wal");
    // A decision is found by its text and tells which row it is.
    let found: (String, String) = store
        .write(|db| {
            db.execute(
                "INSERT INTO search (text, repo, thread, kind, ref)
                 VALUES ('one database for all repositories', 'r1', NULL, 'decision', '7')",
                [],
            )?;
            db.query_row(
                "SELECT repo, ref FROM search WHERE search MATCH 'database'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
        })
        .unwrap();
    assert_eq!(found, ("r1".to_owned(), "7".to_owned()));
}

#[cfg(unix)]
#[test]
fn the_store_is_private_and_an_exposed_or_linked_one_is_refused() {
    use std::os::unix::fs::{PermissionsExt, symlink};
    let temp = Temp::new("private");
    let dir = temp.join("store");
    drop(Store::open(&dir).unwrap());
    let mode = |path: &Path| fs::metadata(path).unwrap().permissions().mode() & 0o777;
    assert_eq!(mode(&dir), 0o700);
    for name in ["workit.db", "workit.db-wal", "workit.db-shm"] {
        assert_eq!(mode(&dir.join(name)), 0o600, "{name}");
    }
    let file = Store::path_in(&dir);
    fs::set_permissions(&file, fs::Permissions::from_mode(0o644)).unwrap();
    let error = Store::open(&dir).unwrap_err();
    assert!(matches!(error.why, Why::Exposed(_, 0o644)), "{error}");

    let linked = temp.join("linked");
    fs::create_dir(&linked).unwrap();
    symlink(&file, Store::path_in(&linked)).unwrap();
    let error = Store::open(&linked).unwrap_err();
    assert!(matches!(error.why, Why::NotAFile(_)), "{error}");
}

#[test]
fn processes_that_create_the_store_together_make_one_and_lose_nothing() {
    let temp = Temp::new("together");
    for round in 0..5 {
        let dir = temp.join(&format!("store{round}"));
        let children: Vec<Child> = (0..4).map(|n| process(&dir, &format!("p{n}"))).collect();
        sleep(Duration::from_millis(50));
        fs::write(dir.with_extension("go"), "").unwrap();
        for mut child in children {
            assert!(child.wait().unwrap().success());
        }
        let store = Store::open(&dir).unwrap();
        let db = store.connection();
        assert_eq!(number(db, "SELECT count(*) FROM repo"), 4);
        assert_eq!(number(db, "PRAGMA auto_vacuum"), 2);
        assert_eq!(
            number(db, "SELECT count(*) FROM meta WHERE key = 'machine'"),
            1
        );
    }
}

#[test]
fn a_process_killed_in_a_migration_leaves_the_version_before_it() {
    let temp = Temp::new("killed");
    let dir = temp.join("store");
    let mut store = Store::open(&dir).unwrap();
    add_repo(&mut store, "kept");
    drop(store);

    let mut child = process(&dir, "endless");
    // Its unfinished transaction grows the WAL.
    let wal = dir.join("workit.db-wal");
    let started = Instant::now();
    while fs::metadata(&wal).map_or(0, |wal| wal.len()) < 8_000_000 {
        assert!(started.elapsed() < Duration::from_secs(60), "no migration");
        sleep(Duration::from_millis(5));
    }
    assert!(child.try_wait().unwrap().is_none(), "it ended by itself");
    child.kill().unwrap();
    child.wait().unwrap();

    let store = Store::open(&dir).unwrap();
    let db = store.connection();
    assert_eq!(Versions::read(db).unwrap().unwrap().schema, 1);
    assert_eq!(number(db, "SELECT count(*) FROM repo WHERE id = 'kept'"), 1);
    let check: String = db
        .query_row("PRAGMA integrity_check", [], |row| row.get(0))
        .unwrap();
    assert_eq!(check, "ok");
    drop(store);
    let store = Store::open_with(&dir, &and(ADDS)).unwrap();
    assert_eq!(
        number(store.connection(), "SELECT count(*) FROM later"),
        0,
        "the migration runs again from its start"
    );
}

#[test]
fn a_newer_store_opens_after_an_addition_and_is_refused_after_a_break() {
    let temp = Temp::new("newer");
    let added = temp.join("added");
    drop(Store::open_with(&added, &and(ADDS)).unwrap());
    let mut store = Store::open(&added).unwrap();
    add_repo(&mut store, "old-build");
    let versions = Versions::read(store.connection()).unwrap().unwrap();
    assert_eq!((versions.schema, versions.compat), (2, 1));

    let broken = temp.join("broken");
    let mut store = Store::open_with(&broken, &and(BREAKS)).unwrap();
    store
        .write(|db| db.execute("INSERT INTO repo VALUES ('kept', 'demo', 'work', 1)", []))
        .unwrap();
    drop(store);
    let before = fs::read(Store::path_in(&broken)).unwrap();
    let error = Store::open(&broken).unwrap_err();
    assert!(
        matches!(error.why, Why::Newer { found: 2, known: 1 }),
        "{error}"
    );
    assert_eq!(fs::read(Store::path_in(&broken)).unwrap(), before);
    let db = open_read_only(&broken).unwrap();
    assert_eq!(number(&db, "SELECT count(*) FROM repo"), 1);
}

#[test]
fn a_read_only_store_is_named_so_and_can_still_be_read() {
    let temp = Temp::new("read-only");
    let dir = temp.join("store");
    add_repo(&mut Store::open(&dir).unwrap(), "kept");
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
    let refused = Store::open(&dir);
    // Windows cannot share the memory of a -shm file it may not write.
    let read = open_read_only(&dir)
        .map(|db| db.query_row("SELECT id FROM repo", [], |row| row.get::<_, String>(0)));
    set(false);
    let error = refused.unwrap_err();
    assert!(matches!(error.why, Why::ReadOnly), "{error}");
    if cfg!(unix) {
        assert_eq!(read.unwrap().unwrap(), "kept");
    }
}

#[test]
fn a_file_that_is_no_workit_database_stays_as_it_is() {
    let temp = Temp::new("foreign");
    let text = temp.join("text");
    fs::create_dir(&text).unwrap();
    private(
        &Store::path_in(&text),
        &b"not a database, but dear to somebody\n".repeat(200),
    );
    let error = Store::open(&text).unwrap_err();
    assert!(matches!(error.why, Why::NotADatabase), "{error}");
    assert!(
        fs::read(Store::path_in(&text))
            .unwrap()
            .starts_with(b"not a database")
    );

    let other = temp.join("other");
    fs::create_dir(&other).unwrap();
    let path = Store::path_in(&other);
    private(&path, b"");
    Connection::open(&path)
        .unwrap()
        .execute_batch("CREATE TABLE bookmarks (url TEXT)")
        .unwrap();
    let before = fs::read(&path).unwrap();
    let error = Store::open(&other).unwrap_err();
    assert!(matches!(error.why, Why::NotWorkit), "{error}");
    assert_eq!(fs::read(&path).unwrap(), before);
}

#[test]
fn an_emptied_or_deleted_database_is_not_started_again() {
    let temp = Temp::new("lost");
    for (name, gone, left) in [
        ("emptied", "-shm", "-wal"),
        ("deleted", "-shm", "-wal"),
        ("emptied, -shm left", "-wal", "-shm"),
        ("deleted, -shm left", "-wal", "-shm"),
    ] {
        let dir = temp.join(name);
        add_repo(&mut Store::open(&dir).unwrap(), "lost");
        let path = Store::path_in(&dir);
        fs::remove_file(&path).unwrap();
        fs::remove_file(dir.join(format!("workit.db{gone}"))).unwrap();
        if name.starts_with("emptied") {
            private(&path, b"");
        }
        let error = Store::open(&dir).unwrap_err();
        assert!(matches!(error.why, Why::Lost), "{name}: {error}");
        assert!(dir.join(format!("workit.db{left}")).exists());
    }
}

#[test]
fn a_live_database_copied_without_its_wal_is_an_older_store_not_a_new_one() {
    let temp = Temp::new("live-copy");
    let live = Store::open(&temp.join("live")).unwrap();
    let copy = temp.join("copy");
    fs::create_dir(&copy).unwrap();
    private(
        &Store::path_in(&copy),
        &fs::read(Store::path_in(&temp.join("live"))).unwrap(),
    );
    let machine = "SELECT value FROM meta WHERE key = 'machine'";
    let of = |store: &Store| -> String {
        let db = store.connection();
        db.query_row(machine, [], |row| row.get(0)).unwrap()
    };
    assert_eq!(of(&Store::open(&copy).unwrap()), of(&live));
}

#[test]
fn a_migration_may_make_a_table_anew_but_not_leave_a_row_pointing_at_nothing() {
    let temp = Temp::new("foreign-keys");
    let dir = temp.join("store");
    let mut store = Store::open(&dir).unwrap();
    add_repo(&mut store, "kept");
    store
        .write(|db| {
            db.execute(
                "INSERT INTO repo_alias VALUES ('kept', 'remote', 'git.example/acme/demo')",
                [],
            )
        })
        .unwrap();
    drop(store);
    let forgets = Migration {
        change: Change::Breaking,
        sql: "DELETE FROM repo;",
    };
    let error = Store::open_with(&dir, &and(forgets)).unwrap_err();
    assert!(
        matches!(&error.why, Why::Dangling(table) if table == "repo_alias"),
        "{error}"
    );
    drop(Store::open(&dir).unwrap());

    let anew = Migration {
        change: Change::Breaking,
        sql: "CREATE TABLE new (id TEXT PRIMARY KEY, name TEXT NOT NULL) STRICT;
              INSERT INTO new SELECT id, name FROM repo;
              DROP TABLE repo;
              ALTER TABLE new RENAME TO repo;",
    };
    let store = Store::open_with(&dir, &and(anew)).unwrap();
    let db = store.connection();
    assert_eq!(
        number(db, "SELECT count(*) FROM repo JOIN repo_alias ON repo = id"),
        1
    );
    assert_eq!(number(db, "PRAGMA foreign_keys"), 1);
}

#[test]
fn a_first_open_killed_at_any_moment_leaves_a_store_that_opens() {
    let temp = Temp::new("killed-first");
    for step in 0..40 {
        let dir = temp.join(&format!("store{step}"));
        fs::write(dir.with_extension("go"), "").unwrap();
        let mut child = process(&dir, "first");
        sleep(Duration::from_micros(step * 500));
        let _ = child.kill();
        child.wait().unwrap();
        let store = Store::open(&dir).unwrap_or_else(|error| panic!("{step}: {error}"));
        assert_eq!(
            number(store.connection(), "PRAGMA auto_vacuum"),
            2,
            "{step}"
        );
    }
}

fn private(path: &Path, bytes: &[u8]) {
    fs::write(path, bytes).unwrap();
    #[cfg(unix)]
    fs::set_permissions(path, std::os::unix::fs::PermissionsExt::from_mode(0o600)).unwrap();
}

/// The budget is 5 ms; three times that leaves room for a shared CI machine
/// and for this unoptimized build.
#[test]
fn an_existing_store_opens_in_time() {
    let temp = Temp::new("budget");
    let dir = temp.join("store");
    drop(Store::open(&dir).unwrap());
    let mut times: Vec<Duration> = (0..31)
        .map(|_| {
            let started = Instant::now();
            let store = Store::open(&dir).unwrap();
            let time = started.elapsed();
            drop(store);
            time
        })
        .collect();
    times.sort();
    println!("open: p50 {:?}, p95 {:?}", times[15], times[29]);
    assert!(times[15] < Duration::from_millis(15), "{:?}", times[15]);
}
