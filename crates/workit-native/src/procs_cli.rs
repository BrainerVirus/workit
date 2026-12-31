//! Native `workit-native ps` and `workit-native stop` (#1254 slice 15).
//!
//! Reads and settles the per-user process registry at `<stateDir>/threads.db`
//! alongside `<stateDir>/procs/rows/<id>.json`, matching `packages/workit-core/src/core/procs.ts`
//! and `packages/workit-core/src/store/threads/store.ts`.

use std::collections::HashMap;
use std::ffi::OsString;
use std::fs;
use std::path::{Path, PathBuf};
#[cfg(unix)]
use std::process::Command;
use std::process::ExitCode;
#[cfg(unix)]
use std::sync::OnceLock;
#[cfg(unix)]
use std::time::Instant;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use rusqlite::{Connection, OpenFlags, OptionalExtension, params};
use serde_json::{Map, Value, json};
use wk_core::store_dir::{Platform, state_dir};

use crate::Failure;

const THREADS_DB: &str = "threads.db";
const KNOWN_THREADS_SCHEMA: i64 = 2;
const DEFAULT_PROC_NAME: &str = "dev";
const RECENT_LIMIT: i64 = 50;
const START_HOLD_MS: i64 = 60_000;
const DEFAULT_STOP_GRACE_MS: u64 = 10_000;
#[cfg(unix)]
const STOP_POLL_MS: u64 = 50;

#[derive(Debug, Clone)]
struct ProcRow {
    id: String,
    session: Option<String>,
    lead: Option<String>,
    host: Option<String>,
    host_pid: Option<i64>,
    repo: Option<String>,
    cwd: String,
    branch: Option<String>,
    pgid: Option<i64>,
    pid: Option<i64>,
    pid_start: Option<String>,
    cmd: String,
    kind: String,
    port: Option<i64>,
    started_at: String,
    rss: Option<i64>,
    rss_at: Option<String>,
    keep: bool,
    keep_ref: Option<String>,
    ended_at: Option<String>,
    end_reason: Option<String>,
}

#[derive(Debug, Clone, Default)]
struct ProcExtra {
    name: String,
    state: String,
    starter_pid: Option<i64>,
    starter_start: Option<String>,
    supervisor_pid: Option<i64>,
    supervisor_start: Option<String>,
    containers_present: bool,
    docker_open: bool,
    docker_uses_non_empty: bool,
    retry: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PidIdentity {
    Same,
    Gone,
    Reused,
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RowState {
    Running,
    Gone,
    Reused,
}

pub fn run_ps(args: &[OsString]) -> Result<ExitCode, Failure> {
    let mut all = false;
    let mut json_mode = false;
    for raw in args {
        match raw.to_str() {
            Some("--all") => all = true,
            Some("--json") => json_mode = true,
            Some(other) => {
                return Err(
                    format!("unknown argument {other}: workit-native ps [--all] [--json]").into(),
                );
            }
            None => return Err("non-utf8 argument to ps".into()),
        }
    }

    let state = resolve_state_dir()?;
    let db_path = state.join(THREADS_DB);
    let rows = if db_path.exists() || wal_or_shm_exists(&db_path) {
        let mut conn = open_threads_db(&db_path)?;
        let live = settle_procs(&mut conn, &state)?;
        if all {
            recent_procs(&conn, RECENT_LIMIT)?
        } else {
            live
        }
    } else {
        Vec::new()
    };

    let now_ms = now_epoch_ms();
    let listed: Vec<Value> = rows.iter().map(|row| listed_json(&state, row)).collect();

    if json_mode {
        let payload = json!({ "processes": listed });
        println!("{}", serde_json::to_string(&payload)?);
        return Ok(ExitCode::SUCCESS);
    }

    if rows.is_empty() {
        println!(
            "no registered background processes{}",
            if all { "" } else { " running" }
        );
        return Ok(ExitCode::SUCCESS);
    }

    for row in &rows {
        let extra = read_extra(&state, &row.id);
        let name = extra
            .as_ref()
            .map(|e| e.name.as_str())
            .unwrap_or(DEFAULT_PROC_NAME);
        let note = docker_note(&state, row, extra.as_ref());
        println!("{}", format_ps_line(row, name, note.as_deref(), now_ms));
    }
    Ok(ExitCode::SUCCESS)
}

pub fn run_stop(args: &[OsString]) -> Result<ExitCode, Failure> {
    let mut ids: Vec<String> = Vec::new();
    let mut session: Option<String> = None;
    let mut within: Option<PathBuf> = None;
    let mut orphans = false;
    let mut idle = false;
    let mut reason: Option<String> = None;
    let mut grace_ms = DEFAULT_STOP_GRACE_MS;
    let mut json_mode = false;

    let mut i = 0usize;
    while let Some(raw) = args.get(i) {
        let arg = raw.to_str().ok_or("non-utf8 argument to stop")?;
        match arg {
            "--json" => json_mode = true,
            "--orphans" => orphans = true,
            "--idle" => idle = true,
            "--" => {
                for tail in args.get(i + 1..).unwrap_or_default() {
                    ids.push(tail.to_string_lossy().into_owned());
                }
                break;
            }
            "--session" => {
                i += 1;
                let value = args
                    .get(i)
                    .and_then(|v| v.to_str())
                    .filter(|v| !v.starts_with("--"))
                    .ok_or("--session takes a session id")?;
                session = Some(value.to_owned());
            }
            "--within" => {
                i += 1;
                let value = args
                    .get(i)
                    .and_then(|v| v.to_str())
                    .filter(|v| !v.starts_with("--"))
                    .ok_or("--within takes a directory")?;
                let base = std::env::current_dir()?;
                within = Some(resolve_path(&base, Path::new(value)));
            }
            "--reason" => {
                i += 1;
                let value = args
                    .get(i)
                    .and_then(|v| v.to_str())
                    .filter(|v| !v.starts_with("--"))
                    .ok_or("--reason takes \"<why>\"")?;
                reason = Some(value.to_owned());
            }
            "--grace-ms" => {
                i += 1;
                let value = args
                    .get(i)
                    .and_then(|v| v.to_str())
                    .ok_or("--grace-ms takes milliseconds")?;
                grace_ms = value
                    .parse::<u64>()
                    .map_err(|_| format!("invalid --grace-ms: {value}"))?;
            }
            other if other.starts_with('-') => {
                return Err(format!("unknown argument {other}").into());
            }
            other => ids.push(other.to_owned()),
        }
        i += 1;
    }

    let forms = usize::from(!ids.is_empty())
        + usize::from(session.is_some())
        + usize::from(within.is_some())
        + usize::from(orphans)
        + usize::from(idle);
    if forms == 0 {
        eprintln!("workit-native stop: name what to stop");
        return Ok(ExitCode::from(2));
    }
    if forms > 1 {
        eprintln!(
            "workit-native stop: pass ids, --session, --within, --orphans or --idle, one of them"
        );
        return Ok(ExitCode::from(2));
    }

    if orphans || idle {
        let why = if orphans {
            "orphan_reap_needs_runtime"
        } else {
            "idle_stop_needs_runtime"
        };
        if json_mode {
            println!("{}", json!({ "needsRuntime": true, "reason": why }));
        }
        return Ok(ExitCode::from(4));
    }

    let state = resolve_state_dir()?;
    let db_path = state.join(THREADS_DB);
    let reason_text = reason.as_deref().unwrap_or("stopped by workit stop");
    let caller = caller_session_from_env();

    let mut stopped: Vec<Value> = Vec::new();
    let mut skipped: Vec<Value> = Vec::new();
    let mut failed: Vec<Value> = Vec::new();

    if !db_path.exists() && !wal_or_shm_exists(&db_path) {
        for id in &ids {
            skipped.push(json!({
                "id": id,
                "cmd": "",
                "reason": "no such registered process"
            }));
        }
    } else {
        let mut conn = open_threads_db(&db_path)?;
        let selected = select_targets(&conn, &ids, session.as_deref(), within.as_deref())?;

        // Docker rows require `docker compose down` / container cleanup handled by runtime.
        if selected
            .iter()
            .any(|row| row.kind == "docker" && row.ended_at.is_none())
        {
            if json_mode {
                println!(
                    "{}",
                    json!({ "needsRuntime": true, "reason": "docker_proc_needs_runtime" })
                );
            }
            return Ok(ExitCode::from(4));
        }

        let explicit = !ids.is_empty();
        if explicit {
            let by_id: HashMap<&str, &ProcRow> =
                selected.iter().map(|r| (r.id.as_str(), r)).collect();
            for id in &ids {
                if !by_id.contains_key(id.as_str()) {
                    skipped.push(json!({
                        "id": id,
                        "cmd": "",
                        "reason": "no such registered process"
                    }));
                }
            }
        }

        for row in &selected {
            if row.ended_at.is_some() {
                if explicit {
                    skipped.push(json!({
                        "id": row.id,
                        "cmd": row.cmd,
                        "reason": format!(
                            "already ended ({})",
                            row.end_reason.as_deref().unwrap_or("ended")
                        )
                    }));
                }
                continue;
            }
            if let Some(ref caller_id) = caller
                && !owns_row(caller_id, row)
            {
                skipped.push(json!({
                    "id": row.id,
                    "cmd": row.cmd,
                    "reason": format!(
                        "owned by another session ({})",
                        row.session.as_deref().unwrap_or("terminal")
                    )
                }));
                continue;
            }
            if !explicit && row.keep {
                skipped.push(json!({
                    "id": row.id,
                    "cmd": row.cmd,
                    "reason": "marked keep; name its id to stop it"
                }));
                continue;
            }
            if !explicit && is_terminal_row(row) {
                skipped.push(json!({
                    "id": row.id,
                    "cmd": row.cmd,
                    "reason": "started from a terminal; name its id to stop it"
                }));
                continue;
            }

            let single = row.kind == "browser";
            match stop_group(row, single, grace_ms) {
                GroupStop::Stopped(sig) => {
                    end_proc(&mut conn, &row.id, reason_text, true)?;
                    stopped.push(json!({
                        "id": row.id,
                        "cmd": row.cmd,
                        "cwd": row.cwd,
                        "outcome": "stopped",
                        "signal": sig,
                        "containers": [],
                        "notes": [],
                        "recorded": { "error": "native stop does not append ledger rows" }
                    }));
                }
                GroupStop::Gone => {
                    end_proc(&mut conn, &row.id, "found gone", false)?;
                    stopped.push(json!({
                        "id": row.id,
                        "cmd": row.cmd,
                        "cwd": row.cwd,
                        "outcome": "gone",
                        "signal": Value::Null,
                        "containers": [],
                        "notes": [],
                        "recorded": { "error": "native stop does not append ledger rows" }
                    }));
                }
                GroupStop::Reused => {
                    end_proc(&mut conn, &row.id, "found gone (pid reused)", false)?;
                    stopped.push(json!({
                        "id": row.id,
                        "cmd": row.cmd,
                        "cwd": row.cwd,
                        "outcome": "reused",
                        "signal": Value::Null,
                        "containers": [],
                        "notes": [],
                        "recorded": { "error": "native stop does not append ledger rows" }
                    }));
                }
                GroupStop::Refused(detail) => {
                    failed.push(json!({
                        "id": row.id,
                        "cmd": row.cmd,
                        "reason": detail
                    }));
                }
            }
        }
    }

    let missed = !failed.is_empty()
        || (!ids.is_empty()
            && skipped.iter().any(|entry| {
                entry.get("reason").and_then(Value::as_str) == Some("no such registered process")
            }));

    let report = json!({
        "stopped": stopped,
        "skipped": skipped,
        "failed": failed
    });

    if json_mode {
        println!("{}", serde_json::to_string(&report)?);
    } else {
        print_stop_lines(&report);
    }

    if missed {
        Ok(ExitCode::FAILURE)
    } else {
        Ok(ExitCode::SUCCESS)
    }
}

fn print_stop_lines(report: &Value) {
    let mut printed = false;
    if let Some(items) = report.get("stopped").and_then(Value::as_array) {
        for entry in items {
            printed = true;
            let id = entry.get("id").and_then(Value::as_str).unwrap_or("");
            let cmd = entry.get("cmd").and_then(Value::as_str).unwrap_or("");
            let outcome = entry.get("outcome").and_then(Value::as_str).unwrap_or("");
            let sig = entry.get("signal").and_then(Value::as_str).unwrap_or("");
            let verb = match outcome {
                "stopped" => format!("stopped ({sig})"),
                "reused" => {
                    "ended; its pid now belongs to another process, nothing signalled".into()
                }
                _ => "already gone; ended".into(),
            };
            println!("{verb} {id} -- {cmd}");
        }
    }
    if let Some(items) = report.get("skipped").and_then(Value::as_array) {
        for entry in items {
            printed = true;
            let id = entry.get("id").and_then(Value::as_str).unwrap_or("");
            let why = entry.get("reason").and_then(Value::as_str).unwrap_or("");
            println!("skipped {id}: {why}");
        }
    }
    if let Some(items) = report.get("failed").and_then(Value::as_array) {
        for entry in items {
            printed = true;
            let id = entry.get("id").and_then(Value::as_str).unwrap_or("");
            let why = entry.get("reason").and_then(Value::as_str).unwrap_or("");
            println!("not stopped {id}: {why}");
        }
    }
    if !printed {
        println!("nothing to stop");
    }
}

fn select_targets(
    conn: &Connection,
    ids: &[String],
    session: Option<&str>,
    within: Option<&Path>,
) -> Result<Vec<ProcRow>, Failure> {
    if !ids.is_empty() {
        let mut out = Vec::new();
        for id in ids {
            if let Some(row) = read_proc(conn, id)? {
                out.push(row);
            }
        }
        return Ok(out);
    }
    let live = live_procs(conn)?;
    if let Some(target_session) = session {
        let target_lead = lead_of(target_session);
        return Ok(live
            .into_iter()
            .filter(|row| {
                row.session.as_deref() == Some(target_session)
                    || row.lead.as_deref() == Some(target_lead)
                    || row
                        .session
                        .as_deref()
                        .map(lead_of)
                        .is_some_and(|l| l == target_lead)
            })
            .collect());
    }
    if let Some(dir) = within {
        return Ok(live
            .into_iter()
            .filter(|row| is_within(Path::new(&row.cwd), dir))
            .collect());
    }
    Ok(Vec::new())
}

fn is_within(child: &Path, parent: &Path) -> bool {
    let abs_child = fs::canonicalize(child).unwrap_or_else(|_| child.to_path_buf());
    let abs_parent = fs::canonicalize(parent).unwrap_or_else(|_| parent.to_path_buf());
    abs_child.starts_with(&abs_parent)
}

fn resolve_path(base: &Path, raw: &Path) -> PathBuf {
    if raw.is_absolute() {
        raw.to_path_buf()
    } else {
        base.join(raw)
    }
}

fn is_terminal_row(row: &ProcRow) -> bool {
    row.host.is_none()
}

fn lead_of(session: &str) -> &str {
    session.split_once(':').map_or(session, |(head, _)| head)
}

fn owns_row(caller: &str, row: &ProcRow) -> bool {
    if row.session.as_deref() == Some(caller) {
        return true;
    }
    let row_lead = row
        .lead
        .as_deref()
        .or_else(|| row.session.as_deref().map(lead_of));
    row_lead == Some(lead_of(caller))
}

fn caller_session_from_env() -> Option<String> {
    for key in [
        "CLAUDE_SESSION_ID",
        "CODEX_THREAD_ID",
        "ANTIGRAVITY_CONVERSATION_ID",
        "OPENCODE_SESSION_ID",
    ] {
        if let Ok(value) = std::env::var(key) {
            let trimmed = value.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_owned());
            }
        }
    }
    None
}

fn resolve_state_dir() -> Result<PathBuf, Failure> {
    state_dir(Platform::CURRENT, |k| std::env::var_os(k), None)
        .ok_or_else(|| "cannot determine Workit state directory from environment".into())
}

fn wal_or_shm_exists(db_path: &Path) -> bool {
    sidecar_path(db_path, "-wal").symlink_metadata().is_ok()
        || sidecar_path(db_path, "-shm").symlink_metadata().is_ok()
}

fn sidecar_path(db_path: &Path, suffix: &str) -> PathBuf {
    let mut os = db_path.as_os_str().to_os_string();
    os.push(suffix);
    PathBuf::from(os)
}

/// Validates `<file>`, `<file>-wal`, `<file>-shm` before SQLite opens them
/// (matches `ThreadsUnsafeError` in `packages/workit-core/src/store/threads/store.ts`).
pub(crate) fn check_sqlite_files_safe(file: &Path, required: bool) -> Result<(), Failure> {
    let wal = check_single_safe(&sidecar_path(file, "-wal"), false)?;
    let shm = check_single_safe(&sidecar_path(file, "-shm"), false)?;
    let db = check_single_safe(file, required)?;
    if (wal.is_some() || shm.is_some()) && db.is_none_or(|len| len == 0) {
        return Err(format!(
            "{} is not safe to open: a -wal or -shm file exists beside a missing or empty database file",
            file.display()
        )
        .into());
    }
    Ok(())
}

fn check_single_safe(file: &Path, required: bool) -> Result<Option<u64>, Failure> {
    let meta = match fs::symlink_metadata(file) {
        Ok(m) => m,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound && !required => return Ok(None),
        Err(err) => return Err(format!("cannot stat {}: {err}", file.display()).into()),
    };
    if meta.file_type().is_symlink() {
        return Err(format!("{} is not safe to open: symbolic link", file.display()).into());
    }
    if !meta.file_type().is_file() {
        return Err(format!("{} is not safe to open: not a regular file", file.display()).into());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if let Some(uid) = current_unix_uid()
            && meta.uid() != uid
        {
            return Err(format!(
                "{} is not safe to open: owned by uid {} (expected {})",
                file.display(),
                meta.uid(),
                uid
            )
            .into());
        }
        let mode = meta.mode() & 0o777;
        if mode & 0o077 != 0 {
            return Err(format!(
                "{} is not safe to open: mode {:04o} is accessible to group or other",
                file.display(),
                mode
            )
            .into());
        }
    }
    Ok(Some(meta.len()))
}

#[cfg(unix)]
fn current_unix_uid() -> Option<u32> {
    static UID: OnceLock<Option<u32>> = OnceLock::new();
    *UID.get_or_init(|| {
        #[cfg(target_os = "linux")]
        {
            use std::os::unix::fs::MetadataExt;
            if let Ok(meta) = fs::metadata("/proc/self") {
                return Some(meta.uid());
            }
        }
        let out = Command::new("id").arg("-u").output().ok()?;
        if !out.status.success() {
            return None;
        }
        String::from_utf8_lossy(&out.stdout)
            .trim()
            .parse::<u32>()
            .ok()
    })
}

fn open_threads_db(db_path: &Path) -> Result<Connection, Failure> {
    check_sqlite_files_safe(db_path, true)?;
    let conn = Connection::open_with_flags(db_path, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
    conn.busy_timeout(Duration::from_millis(5_000))?;
    check_schema_writable(&conn, db_path, KNOWN_THREADS_SCHEMA)?;
    Ok(conn)
}

pub(crate) fn check_schema_writable(
    conn: &Connection,
    file: &Path,
    known: i64,
) -> Result<(), Failure> {
    let has_meta: Option<i64> = conn
        .query_row(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'",
            [],
            |r| r.get(0),
        )
        .optional()?;
    if has_meta.is_none() {
        return Ok(());
    }
    let read_int = |key: &str| -> Result<Option<i64>, Failure> {
        let raw: Option<String> = conn
            .query_row("SELECT value FROM meta WHERE key = ?1", [key], |r| r.get(0))
            .optional()?;
        match raw {
            None => Ok(None),
            Some(s) => s.trim().parse::<i64>().map(Some).map_err(|_| {
                format!("invalid meta.{key} value '{s}' in {}", file.display()).into()
            }),
        }
    };
    let schema = read_int("schema_version")?.unwrap_or(0);
    let compat = read_int("compat_version")?.unwrap_or(schema);
    if schema > known && compat > known {
        return Err(format!(
            "{} is at schema v{schema} (compat v{compat}), newer than known v{known}; nothing was written",
            file.display()
        )
        .into());
    }
    Ok(())
}

fn row_from_sqlite(row: &rusqlite::Row<'_>) -> rusqlite::Result<ProcRow> {
    Ok(ProcRow {
        id: row.get("id")?,
        session: row.get("session")?,
        lead: row.get("lead")?,
        host: row.get("host")?,
        host_pid: row.get("host_pid")?,
        repo: row.get("repo")?,
        cwd: row.get("cwd")?,
        branch: row.get("branch")?,
        pgid: row.get("pgid")?,
        pid: row.get("pid")?,
        pid_start: row.get("pid_start")?,
        cmd: row.get("cmd")?,
        kind: row.get("kind")?,
        port: row.get("port")?,
        started_at: row.get("started_at")?,
        rss: row.get("rss")?,
        rss_at: row.get("rss_at")?,
        keep: row.get::<_, i64>("keep")? == 1,
        keep_ref: row.get("keep_ref")?,
        ended_at: row.get("ended_at")?,
        end_reason: row.get("end_reason")?,
    })
}

fn read_proc(conn: &Connection, id: &str) -> Result<Option<ProcRow>, Failure> {
    let row = conn
        .query_row("SELECT * FROM procs WHERE id = ?1", [id], row_from_sqlite)
        .optional()?;
    Ok(row)
}

fn live_procs(conn: &Connection) -> Result<Vec<ProcRow>, Failure> {
    let mut stmt =
        conn.prepare("SELECT * FROM procs WHERE ended_at IS NULL ORDER BY started_at, id")?;
    let rows = stmt
        .query_map([], row_from_sqlite)?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

fn recent_procs(conn: &Connection, limit: i64) -> Result<Vec<ProcRow>, Failure> {
    let mut stmt =
        conn.prepare("SELECT * FROM procs ORDER BY started_at DESC, id DESC LIMIT ?1")?;
    let rows = stmt
        .query_map([limit], row_from_sqlite)?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

fn end_proc(conn: &mut Connection, id: &str, reason: &str, overwrite: bool) -> Result<(), Failure> {
    let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let now = now_iso_utc();
    if overwrite {
        tx.execute(
            "UPDATE procs SET ended_at = COALESCE(ended_at, ?1), end_reason = ?2 WHERE id = ?3",
            params![now, reason, id],
        )?;
    } else {
        tx.execute(
            "UPDATE procs SET ended_at = ?1, end_reason = ?2 WHERE id = ?3 AND ended_at IS NULL",
            params![now, reason, id],
        )?;
    }
    tx.commit()?;
    Ok(())
}

fn settle_procs(conn: &mut Connection, state: &Path) -> Result<Vec<ProcRow>, Failure> {
    let rows = live_procs(conn)?;
    let mut still_live = Vec::new();
    for row in rows {
        if row_running(state, &row) == RowState::Running {
            still_live.push(row);
            continue;
        }
        let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let current = tx
            .query_row(
                "SELECT * FROM procs WHERE id = ?1",
                [row.id.as_str()],
                row_from_sqlite,
            )
            .optional()?;
        let mut keep_live = None;
        if let Some(cur) = current
            && cur.ended_at.is_none()
        {
            let recheck = row_running(state, &cur);
            if recheck == RowState::Running {
                keep_live = Some(cur);
            } else {
                let end_reason = if recheck == RowState::Reused {
                    "found gone (pid reused)"
                } else {
                    "found gone"
                };
                tx.execute(
                    "UPDATE procs SET ended_at = ?1, end_reason = ?2 WHERE id = ?3",
                    params![now_iso_utc(), end_reason, cur.id],
                )?;
            }
        }
        tx.commit()?;
        if let Some(live_row) = keep_live {
            still_live.push(live_row);
        }
    }
    Ok(still_live)
}

fn read_extra(state: &Path, id: &str) -> Option<ProcExtra> {
    let file = state.join("procs").join("rows").join(format!("{id}.json"));
    let text = fs::read_to_string(file).ok()?;
    let val: Value = serde_json::from_str(&text).ok()?;
    if val.get("version").and_then(Value::as_i64) != Some(1) {
        return None;
    }
    let name = val.get("name").and_then(Value::as_str)?.to_owned();
    let state_str = val
        .get("state")
        .and_then(Value::as_str)
        .unwrap_or("starting")
        .to_owned();
    let starter_pid = val.get("starterPid").and_then(Value::as_i64);
    let starter_start = val
        .get("starterStart")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let supervisor_pid = val.get("supervisorPid").and_then(Value::as_i64);
    let supervisor_start = val
        .get("supervisorStart")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let containers_present = match val.get("containers") {
        Some(Value::Array(arr)) => !arr.is_empty(),
        Some(Value::Null) | None => true,
        _ => false,
    };
    let docker = val.get("docker").and_then(Value::as_object);
    let docker_open = docker.is_some_and(|d| {
        d.get("settled").and_then(Value::as_bool) == Some(false)
            && (!d.get("before").is_none_or(Value::is_null)
                || supervisor_pid.is_some_and(|pid| {
                    matches!(
                        pid_identity(pid, supervisor_start.as_deref()),
                        PidIdentity::Same | PidIdentity::Unknown
                    )
                }))
    });
    let docker_uses_non_empty = docker
        .and_then(|d| d.get("uses"))
        .and_then(Value::as_array)
        .is_some_and(|arr| !arr.is_empty());
    let retry = val.get("retry").and_then(Value::as_str).map(str::to_owned);
    Some(ProcExtra {
        name,
        state: state_str,
        starter_pid,
        starter_start,
        supervisor_pid,
        supervisor_start,
        containers_present,
        docker_open,
        docker_uses_non_empty,
        retry,
    })
}

fn starting(state: &Path, row: &ProcRow) -> bool {
    let Some(extra) = read_extra(state, &row.id) else {
        return false;
    };
    if extra.state != "starting" {
        return false;
    }
    let recent = parse_iso_ms(&row.started_at)
        .map(|ts| now_epoch_ms().saturating_sub(ts) < START_HOLD_MS)
        .unwrap_or(false);
    let pairs = [
        (extra.starter_pid, extra.starter_start.as_deref()),
        (extra.supervisor_pid, extra.supervisor_start.as_deref()),
    ];
    pairs.iter().any(|(pid, start)| {
        pid.is_some_and(|p| {
            matches!(pid_identity(p, *start), PidIdentity::Same)
                || (pid_identity(p, *start) == PidIdentity::Unknown && recent)
        })
    })
}

fn row_running(state: &Path, row: &ProcRow) -> RowState {
    if row.kind == "docker" {
        let extra = read_extra(state, &row.id);
        let keep_running = match extra {
            None => true,
            Some(ref e) => e.docker_open || e.containers_present || e.docker_uses_non_empty,
        };
        if keep_running {
            return RowState::Running;
        }
    }
    let Some(pid) = row.pid else {
        if row.pgid.is_some_and(group_alive) || starting(state, row) {
            return RowState::Running;
        }
        return RowState::Gone;
    };
    match pid_identity(pid, row.pid_start.as_deref()) {
        PidIdentity::Reused => RowState::Reused,
        PidIdentity::Gone => {
            if row.pgid.is_some_and(group_alive) {
                RowState::Running
            } else {
                RowState::Gone
            }
        }
        PidIdentity::Same | PidIdentity::Unknown => RowState::Running,
    }
}

fn docker_note(_state: &Path, row: &ProcRow, extra: Option<&ProcExtra>) -> Option<String> {
    if row.ended_at.is_some() || is_terminal_row(row) || row.kind != "docker" {
        return None;
    }
    extra.and_then(|e| e.retry.as_deref()).map(|retry| {
        format!(
            "its stop was not done ({retry}): `workit stop {}` tries again",
            row.id
        )
    })
}

fn listed_json(state: &Path, row: &ProcRow) -> Value {
    let extra = read_extra(state, &row.id);
    let name = extra
        .as_ref()
        .map(|e| e.name.as_str())
        .unwrap_or(DEFAULT_PROC_NAME);
    let log = state
        .join("procs")
        .join("logs")
        .join(format!("{}.log", row.id))
        .to_string_lossy()
        .into_owned();
    let note = docker_note(state, row, extra.as_ref());
    let mut map = Map::new();
    map.insert("id".into(), json!(row.id));
    map.insert("session".into(), json!(row.session));
    map.insert("lead".into(), json!(row.lead));
    map.insert("host".into(), json!(row.host));
    map.insert("hostPid".into(), json!(row.host_pid));
    map.insert("repo".into(), json!(row.repo));
    map.insert("cwd".into(), json!(row.cwd));
    map.insert("branch".into(), json!(row.branch));
    map.insert("pgid".into(), json!(row.pgid));
    map.insert("pid".into(), json!(row.pid));
    map.insert("pidStart".into(), json!(row.pid_start));
    map.insert("cmd".into(), json!(row.cmd));
    map.insert("kind".into(), json!(row.kind));
    map.insert("port".into(), json!(row.port));
    map.insert("startedAt".into(), json!(row.started_at));
    map.insert("rss".into(), json!(row.rss));
    map.insert("rssAt".into(), json!(row.rss_at));
    map.insert("keep".into(), json!(row.keep));
    map.insert("keepRef".into(), json!(row.keep_ref));
    map.insert("endedAt".into(), json!(row.ended_at));
    map.insert("endReason".into(), json!(row.end_reason));
    map.insert("name".into(), json!(name));
    map.insert("log".into(), json!(log));
    map.insert("note".into(), json!(note));
    Value::Object(map)
}

fn format_ps_line(row: &ProcRow, name: &str, note: Option<&str>, now_ms: i64) -> String {
    let mut parts: Vec<String> = vec![
        row.id.clone(),
        name.to_owned(),
        row.kind.clone(),
        format!(
            "pid {}",
            row.pid.map_or_else(|| "?".into(), |p| p.to_string())
        ),
        format!(
            "port {}",
            row.port.map_or_else(|| "-".into(), |p| p.to_string())
        ),
        format!("rss {}", row.rss.map_or_else(|| "?".into(), format_bytes)),
        format!("owner {}", row.session.as_deref().unwrap_or("terminal")),
        if row.ended_at.is_some() {
            format!("ended {}", row.end_reason.as_deref().unwrap_or(""))
                .trim()
                .to_owned()
        } else {
            format!("up {}", format_age(&row.started_at, now_ms))
        },
    ];
    if row.keep {
        parts.push("kept".into());
    }
    parts.push(row.cwd.clone());
    parts.push(format!("-- {}", row.cmd));
    if let Some(text) = note {
        parts.push(format!("({text})"));
    }
    parts.join("  ")
}

fn format_age(started_at: &str, now_ms: i64) -> String {
    let seconds = parse_iso_ms(started_at)
        .map(|ts| ((now_ms - ts).max(0) + 500) / 1_000)
        .unwrap_or(0);
    if seconds < 120 {
        format!("{seconds}s")
    } else if seconds < 7_200 {
        format!("{}m", (seconds + 30) / 60)
    } else {
        format!("{}h", (seconds + 1_800) / 3_600)
    }
}

fn format_bytes(bytes: i64) -> String {
    let b = bytes.max(0) as f64;
    if b < 1024.0 {
        format!("{} B", bytes.max(0))
    } else if b < 1024.0 * 1024.0 {
        format!("{:.1} KiB", b / 1024.0)
    } else if b < 1024.0 * 1024.0 * 1024.0 {
        format!("{:.1} MiB", b / (1024.0 * 1024.0))
    } else {
        format!("{:.1} GiB", b / (1024.0 * 1024.0 * 1024.0))
    }
}

#[derive(Debug, PartialEq, Eq)]
#[allow(dead_code)]
enum GroupStop {
    Stopped(&'static str),
    Gone,
    Reused,
    Refused(String),
}

fn pid_alive(pid: i64) -> bool {
    if pid <= 0 {
        return false;
    }
    #[cfg(target_os = "linux")]
    {
        if let Ok(stat) = fs::read_to_string(format!("/proc/{pid}/stat"))
            && let Some(close) = stat.rfind(')')
            && let Some(state) = stat.get(close + 1..).and_then(|s| s.trim().chars().next())
        {
            return state != 'Z' && state != 'X';
        }
        Path::new(&format!("/proc/{pid}")).exists()
    }
    #[cfg(all(unix, not(target_os = "linux")))]
    {
        if !unix_kill_probe(&pid.to_string()) {
            return false;
        }
        if let Ok(out) = Command::new("ps")
            .args(["-o", "state=", "-p", &pid.to_string()])
            .output()
            && out.status.success()
        {
            let st = String::from_utf8_lossy(&out.stdout);
            if st.trim().starts_with('Z') {
                return false;
            }
        }
        true
    }
    #[cfg(not(unix))]
    {
        let _ = pid;
        false
    }
}

fn group_alive(pgid: i64) -> bool {
    if pgid <= 0 {
        return false;
    }
    #[cfg(unix)]
    {
        unix_kill_probe(&format!("-{pgid}"))
    }
    #[cfg(not(unix))]
    {
        let _ = pgid;
        false
    }
}

#[cfg(unix)]
fn unix_kill_probe(target: &str) -> bool {
    let output = Command::new("/bin/kill")
        .args(["-0", "--", target])
        .env("LC_ALL", "C")
        .output()
        .or_else(|_| {
            Command::new("kill")
                .args(["-0", "--", target])
                .env("LC_ALL", "C")
                .output()
        });
    match output {
        Ok(out) if out.status.success() => true,
        Ok(out) => {
            let err = String::from_utf8_lossy(&out.stderr).to_ascii_lowercase();
            err.contains("operation not permitted") || err.contains("eperm")
        }
        Err(_) => false,
    }
}

#[cfg(unix)]
fn unix_send_signal(signal: &str, target: &str) -> Result<(), String> {
    let output = Command::new("/bin/kill")
        .args([signal, "--", target])
        .env("LC_ALL", "C")
        .output()
        .or_else(|_| {
            Command::new("kill")
                .args([signal, "--", target])
                .env("LC_ALL", "C")
                .output()
        })
        .map_err(|e| e.to_string())?;
    if output.status.success() {
        return Ok(());
    }
    let err = String::from_utf8_lossy(&output.stderr).trim().to_owned();
    if err.to_ascii_lowercase().contains("no such process") {
        return Err("ESRCH".into());
    }
    Err(if err.is_empty() {
        format!("kill {signal} {target} exited {:?}", output.status.code())
    } else {
        err
    })
}

pub(crate) fn process_start_of(pid: i64) -> Option<String> {
    if pid <= 0 {
        return None;
    }
    #[cfg(target_os = "linux")]
    {
        let stat = fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
        parse_proc_stat_start(&stat)
    }
    #[cfg(any(target_os = "macos", target_os = "freebsd"))]
    {
        let out = Command::new("ps")
            .args(["-o", "lstart=", "-p", &pid.to_string()])
            .env("LC_ALL", "C")
            .output()
            .ok()?;
        if !out.status.success() {
            return None;
        }
        let text = String::from_utf8_lossy(&out.stdout).trim().to_owned();
        if text.is_empty() { None } else { Some(text) }
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "freebsd")))]
    {
        let _ = pid;
        None
    }
}

#[cfg(any(target_os = "linux", test))]
pub(crate) fn parse_proc_stat_start(stat: &str) -> Option<String> {
    let close = stat.rfind(')')?;
    let after = stat.get(close + 1..)?.trim();
    after.split_whitespace().nth(19).map(str::to_owned)
}

fn pid_identity(pid: i64, recorded_start: Option<&str>) -> PidIdentity {
    if !pid_alive(pid) {
        return PidIdentity::Gone;
    }
    let Some(recorded) = recorded_start.filter(|s| !s.is_empty()) else {
        return PidIdentity::Unknown;
    };
    let Some(now) = process_start_of(pid) else {
        return if pid_alive(pid) {
            PidIdentity::Unknown
        } else {
            PidIdentity::Gone
        };
    };
    if now == recorded {
        PidIdentity::Same
    } else {
        PidIdentity::Reused
    }
}

#[cfg(unix)]
fn still_ours(row: &ProcRow, single: bool) -> RowState {
    let leader = match row.pid {
        Some(pid) => pid_identity(pid, row.pid_start.as_deref()),
        None => PidIdentity::Gone,
    };
    match leader {
        PidIdentity::Reused => RowState::Reused,
        PidIdentity::Gone => {
            if !single && row.pgid.is_some_and(group_alive) {
                RowState::Running
            } else {
                RowState::Gone
            }
        }
        PidIdentity::Same | PidIdentity::Unknown => RowState::Running,
    }
}

fn stop_group(row: &ProcRow, single: bool, grace_ms: u64) -> GroupStop {
    let target_id = if single {
        row.pid
    } else {
        row.pgid.or(row.pid)
    };
    let Some(id) = target_id.filter(|&v| v > 0) else {
        return GroupStop::Gone;
    };
    if cfg!(windows) {
        return GroupStop::Refused(
            "Windows has no process group or start time Workit can check, so the stop is report-only; end it in Task Manager"
                .into(),
        );
    }

    #[cfg(unix)]
    {
        match still_ours(row, single) {
            RowState::Gone => return GroupStop::Gone,
            RowState::Reused => return GroupStop::Reused,
            RowState::Running => {}
        }
        let target_arg = if single {
            id.to_string()
        } else {
            format!("-{id}")
        };
        if let Err(err) = unix_send_signal("-TERM", &target_arg) {
            return if err == "ESRCH" {
                GroupStop::Gone
            } else {
                GroupStop::Refused(err)
            };
        }
        let is_running = || {
            if single {
                pid_alive(id)
            } else {
                group_alive(id)
            }
        };
        let deadline = Instant::now() + Duration::from_millis(grace_ms);
        while Instant::now() < deadline {
            if !is_running() {
                return GroupStop::Stopped("SIGTERM");
            }
            std::thread::sleep(Duration::from_millis(STOP_POLL_MS));
        }
        if !is_running() {
            return GroupStop::Stopped("SIGTERM");
        }
        if still_ours(row, single) == RowState::Reused {
            return GroupStop::Reused;
        }
        if let Err(err) = unix_send_signal("-KILL", &target_arg)
            && err != "ESRCH"
        {
            return GroupStop::Refused(err);
        }
        GroupStop::Stopped("SIGKILL")
    }
    #[cfg(not(unix))]
    {
        let _ = (id, grace_ms);
        GroupStop::Refused("unsupported platform".into())
    }
}

pub(crate) fn now_epoch_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub(crate) fn now_iso_utc() -> String {
    epoch_ms_to_iso_utc(now_epoch_ms())
}

pub(crate) fn epoch_ms_to_iso_utc(ms: i64) -> String {
    let clamped = ms.max(0);
    let secs = clamped / 1_000;
    let millis = clamped % 1_000;
    let days = secs.div_euclid(86_400);
    let sod = secs.rem_euclid(86_400);
    let hour = sod / 3_600;
    let minute = (sod % 3_600) / 60;
    let second = sod % 60;
    let (year, month, day) = civil_from_days(days);
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{millis:03}Z")
}

fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + i64::from(m <= 2);
    (year, m as u32, d as u32)
}

pub(crate) fn parse_iso_ms(text: &str) -> Option<i64> {
    let (date_part, rest) = text.split_once('T')?;
    let mut date_it = date_part.split('-');
    let year: i64 = date_it.next()?.parse().ok()?;
    let month: i64 = date_it.next()?.parse().ok()?;
    let day: i64 = date_it.next()?.parse().ok()?;
    let time_clean = rest.strip_suffix('Z')?;
    let (hms, frac) = match time_clean.split_once('.') {
        Some((h, f)) => (h, f),
        None => (time_clean, "0"),
    };
    let mut time_it = hms.split(':');
    let hour: i64 = time_it.next()?.parse().ok()?;
    let minute: i64 = time_it.next()?.parse().ok()?;
    let second: i64 = time_it.next()?.parse().ok()?;
    let ms: i64 = match frac.len() {
        0 => 0,
        1 => frac.parse::<i64>().ok()? * 100,
        2 => frac.parse::<i64>().ok()? * 10,
        _ => frac.get(..3)?.parse::<i64>().ok()?,
    };
    let days = days_from_civil(year, month, day);
    Some((((days * 24 + hour) * 60 + minute) * 60 + second) * 1_000 + ms)
}

fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let y = year - i64::from(month <= 2);
    let era = y.div_euclid(400);
    let yoe = y.rem_euclid(400);
    let m = month + if month > 2 { -3 } else { 9 };
    let doy = (153 * m + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_proc_stat_handles_spaces_in_comm() {
        let line = "42 (Web Content (1)) S 1 42 42 0 -1 4194304 10 0 0 0 0 0 0 0 20 0 1 0 987654321 12345 67";
        assert_eq!(parse_proc_stat_start(line).as_deref(), Some("987654321"));
    }

    #[test]
    fn iso_roundtrip_matches_epoch_ms() {
        let sample = 1_766_000_123_456i64;
        let iso = epoch_ms_to_iso_utc(sample);
        assert_eq!(parse_iso_ms(&iso), Some(sample));
    }
}
