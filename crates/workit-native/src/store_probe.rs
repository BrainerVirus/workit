//! Two processes append to one WAL database; one is killed half way. Shows
//! that SQLite's locks, shared memory and recovery work on this system.

use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::path::Path;
use std::process::{Child, ChildStdout, Command, Stdio};
use std::sync::mpsc::{Receiver, channel};
use std::thread;
use std::time::{Duration, Instant};

use rusqlite::{Connection, TransactionBehavior};
use serde_json::json;
use wk_core::filesystem::FileSystem;
use wk_core::sqlite;
use wk_store::filesystem;

use crate::Failure;

/// The hidden command that runs the second process.
pub const WRITER: &str = "__store-writer";

const ROWS: usize = 1_000;
const KILL_AFTER: usize = 500;
/// About the size of a ledger line.
const BODY: usize = 1_000;

/// Prints the result as JSON; `false` when the store lost or broke something.
pub fn run(dir: &Path) -> Result<bool, Failure> {
    let on = filesystem::of(dir)?;
    let work = dir.join(format!("workit-store-probe-{}", std::process::id()));
    fs::create_dir(&work).map_err(|error| format!("{}: {error}", work.display()))?;
    let result = probe(&work, &on);
    if matches!(result, Ok(true)) {
        // An antivirus may still hold a file; the result stands without this.
        if let Err(error) = fs::remove_dir_all(&work) {
            eprintln!("workit-native: {} is left: {error}", work.display());
        }
    } else {
        eprintln!("workit-native: the database is kept in {}", work.display());
    }
    result
}

fn probe(work: &Path, on: &FileSystem) -> Result<bool, Failure> {
    let database = work.join("probe.db");

    let started = Instant::now();
    let mut store = open(&database)?;
    store.execute_batch(
        "CREATE TABLE event (writer TEXT NOT NULL, seq INTEGER NOT NULL, body TEXT NOT NULL,
                             PRIMARY KEY (writer, seq)) STRICT;
         CREATE TABLE tally (writer TEXT PRIMARY KEY, events INTEGER NOT NULL) STRICT;
         INSERT INTO tally VALUES ('parent', 0), ('child', 0);",
    )?;
    let open_ms = ms(started);

    let mut other = Writer::spawn(&database)?;
    let mut times = Vec::with_capacity(ROWS);
    let mut acknowledged = 0;
    let appending = Instant::now();
    for seq in 1..=ROWS {
        let one = Instant::now();
        append(&mut store, "parent", seq)?;
        times.push(ms(one));
        if seq == KILL_AFTER {
            acknowledged = other.kill()?;
        }
    }
    let append_ms = ms(appending);
    drop(store);

    let checking = Instant::now();
    let store = open(&database)?;
    let integrity: String = store.query_row("PRAGMA integrity_check", [], |row| row.get(0))?;
    let check_ms = ms(checking);
    let (parent, parent_tally) = count(&store, "parent")?;
    let (child, child_tally) = count(&store, "child")?;
    drop(store);

    let mut problems = Vec::new();
    if !sqlite::may_write_store(rusqlite::version_number()) {
        problems.push(format!("SQLite {} is too old", rusqlite::version()));
    }
    if integrity != "ok" {
        problems.push(format!("integrity_check: {integrity}"));
    }
    if parent != ROWS {
        problems.push(format!(
            "this process appended {ROWS} rows, {parent} are there"
        ));
    }
    // It may die between a commit and its report, so one more is right.
    if child < acknowledged || child > acknowledged + 1 {
        problems.push(format!(
            "the killed process reported {acknowledged} rows, {child} are there"
        ));
    }
    if parent != parent_tally || child != child_tally {
        problems.push("a transaction was half applied".to_owned());
    }

    let (together, alone) = times.split_at(KILL_AFTER);
    let report = json!({
        "ok": problems.is_empty(),
        "problems": problems,
        "os": std::env::consts::OS,
        "arch": std::env::consts::ARCH,
        "file_system": on.name,
        "network": on.network,
        "sqlite": rusqlite::version(),
        "rows": parent,
        "killed_process": { "reported": acknowledged, "rows": child },
        "bytes": fs::metadata(&database)?.len(),
        "ms": {
            "open_and_create": open_ms,
            "append_all": append_ms,
            "append_beside_other": spread(together),
            "append_alone": spread(alone),
            "first_append_after_kill": alone.first(),
            "reopen_and_check": check_ms,
        },
    });
    println!("{report:#}");

    Ok(problems.is_empty())
}

/// The second process: appends and reports each commit until it is killed, or
/// until nobody reads the reports any more.
pub fn write_until_killed(database: &Path) -> Result<(), Failure> {
    let mut store = open(database)?;
    let mut reports = std::io::stdout().lock();
    for seq in 1.. {
        append(&mut store, "child", seq)?;
        if writeln!(reports, "{seq}")
            .and_then(|()| reports.flush())
            .is_err()
        {
            break;
        }
    }
    Ok(())
}

fn open(database: &Path) -> Result<Connection, Failure> {
    let store = Connection::open(database)?;
    store.busy_timeout(Duration::from_secs(5))?;
    let mode: String = store.query_row("PRAGMA journal_mode = WAL", [], |row| row.get(0))?;
    if mode != "wal" {
        return Err(format!("SQLite kept journal_mode {mode}, not wal").into());
    }
    store.execute_batch("PRAGMA synchronous = NORMAL")?;
    Ok(store)
}

/// One short transaction over two tables, so a torn one shows.
fn append(store: &mut Connection, writer: &str, seq: usize) -> rusqlite::Result<()> {
    let body = "x".repeat(BODY);
    let seq = i64::try_from(seq).unwrap_or(i64::MAX);
    let change = store.transaction_with_behavior(TransactionBehavior::Immediate)?;
    change.execute(
        "INSERT INTO event VALUES (?1, ?2, ?3)",
        (writer, seq, &body),
    )?;
    change.execute(
        "UPDATE tally SET events = events + 1 WHERE writer = ?1",
        [writer],
    )?;
    change.commit()
}

/// The rows of one writer, and the number its transactions counted.
fn count(store: &Connection, writer: &str) -> Result<(usize, usize), Failure> {
    let (rows, tally): (i64, i64) = store.query_row(
        "SELECT (SELECT count(*) FROM event WHERE writer = ?1), events FROM tally WHERE writer = ?1",
        [writer],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    Ok((usize::try_from(rows)?, usize::try_from(tally)?))
}

/// The second process; never outlives this value.
struct Writer {
    process: Child,
    reports: Receiver<usize>,
    /// The highest row it reported so far.
    last: usize,
}

impl Writer {
    /// Returns once the process has committed its first row.
    fn spawn(database: &Path) -> Result<Self, Failure> {
        let mut process = Command::new(std::env::current_exe()?)
            .arg(WRITER)
            .arg(database)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .spawn()?;
        let output = process.stdout.take();
        let mut writer = Self {
            process,
            reports: channel().1,
            last: 0,
        };
        writer.reports = read_reports(output.ok_or("the second process has no output")?);
        writer.last = writer
            .reports
            .recv_timeout(Duration::from_secs(30))
            .map_err(|_| "the second process wrote no row")?;
        Ok(writer)
    }

    /// Kills it wherever it is and returns the last row it reported.
    fn kill(&mut self) -> Result<usize, Failure> {
        if let Some(status) = self.process.try_wait()? {
            return Err(format!("the second process ended by itself: {status}").into());
        }
        self.process.kill()?;
        self.process.wait()?;
        // Its end closes the pipe, which ends this loop.
        while let Ok(seq) = self.reports.recv() {
            self.last = seq;
        }
        Ok(self.last)
    }
}

impl Drop for Writer {
    fn drop(&mut self) {
        // Already ended after `kill`; both calls are then no-ops.
        let _ = self.process.kill();
        let _ = self.process.wait();
    }
}

fn read_reports(output: ChildStdout) -> Receiver<usize> {
    let (sender, receiver) = channel();
    thread::spawn(move || {
        for line in BufReader::new(output).lines().map_while(Result::ok) {
            let Ok(seq) = line.parse() else { break };
            if sender.send(seq).is_err() {
                break;
            }
        }
    });
    receiver
}

fn ms(since: Instant) -> f64 {
    (since.elapsed().as_secs_f64() * 1e6).round() / 1e3
}

fn spread(times: &[f64]) -> serde_json::Value {
    let mut sorted = times.to_vec();
    sorted.sort_by(f64::total_cmp);
    let at = |percent: usize| sorted.get((sorted.len() * percent / 100).min(sorted.len() - 1));
    json!({ "p50": at(50), "p95": at(95), "max": sorted.last() })
}
