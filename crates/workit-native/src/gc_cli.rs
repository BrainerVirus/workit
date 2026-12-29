//! Native `workit-native gc` (`--store`, `--markers`) (#1254 slice 15).
//!
//! Mirrors `packages/workit-core/src/core/blob-store.ts` (`gcStoreDb`),
//! `packages/workit-core/src/core/markers.ts` (`pruneMarkers`), and
//! `packages/workit-core/src/checks.ts` (`pruneCheckLogs` / `pruneCaptures`).

use std::collections::{BTreeMap, HashMap, HashSet};
use std::ffi::OsString;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, ExitCode};
use std::time::UNIX_EPOCH;

use rusqlite::{Connection, OpenFlags};
use serde_json::{Map, Value, json};
use wk_core::sha256::hex as sha256_hex;
use wk_core::store_dir::{Platform, state_dir};

use crate::Failure;
use crate::procs_cli::{check_schema_writable, check_sqlite_files_safe, now_epoch_ms};

const DAY_MS: i64 = 86_400_000;
const BLOB_UNREFERENCED_MS: i64 = 30 * DAY_MS;
const KNOWN_STORE_DB_SCHEMA: i64 = 3;
const ISSUED_RETENTION_MS: i64 = 30 * DAY_MS;
const HOOK_MARKER_RETENTION_MS: i64 = 30 * DAY_MS;
const LIMITS_OLD_RETENTION_MS: i64 = 35 * DAY_MS;
const LOG_MAX_COUNT: usize = 200;
const LOG_MAX_AGE_MS: i64 = 30 * DAY_MS;
const LOG_MAX_BYTES: u64 = 256 * 1024 * 1024;
const TMP_GRACE_MS: i64 = 3_600_000;

const MARKER_RETENTION: &[(&str, i64)] = &[
    ("live-sessions", 30 * DAY_MS),
    ("worktree-bind", 30 * DAY_MS),
    ("stale-plugin", 7 * DAY_MS),
    ("agent-stamps", 7 * DAY_MS),
    ("drafts-shown", 30 * DAY_MS),
    ("said-once", 30 * DAY_MS),
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum GcMode {
    Store,
    Markers,
}

pub fn run(args: &[OsString]) -> Result<ExitCode, Failure> {
    let mut mode: Option<GcMode> = None;
    let mut apply = false;
    let mut dry_run = false;
    let mut repo_arg: Option<PathBuf> = None;
    let mut now_override: Option<i64> = None;
    let mut json_mode = false;

    let mut i = 0usize;
    while let Some(raw) = args.get(i) {
        let arg = raw.to_str().ok_or("non-utf8 argument to gc")?;
        match arg {
            "--store" => {
                if mode.is_some() {
                    return Err("pass one gc mode: --store or --markers".into());
                }
                mode = Some(GcMode::Store);
            }
            "--markers" => {
                if mode.is_some() {
                    return Err("pass one gc mode: --store or --markers".into());
                }
                mode = Some(GcMode::Markers);
            }
            "--apply" => apply = true,
            "--dry-run" => dry_run = true,
            "--json" => json_mode = true,
            "--repo" => {
                i += 1;
                let value = args
                    .get(i)
                    .and_then(|v| v.to_str())
                    .ok_or("--repo takes a directory")?;
                repo_arg = Some(PathBuf::from(value));
            }
            "--now-ms" => {
                i += 1;
                let value = args
                    .get(i)
                    .and_then(|v| v.to_str())
                    .ok_or("--now-ms takes epoch milliseconds")?;
                now_override = Some(
                    value
                        .parse::<i64>()
                        .map_err(|_| format!("invalid --now-ms: {value}"))?,
                );
            }
            other => {
                return Err(format!(
                    "unknown argument {other}: workit-native gc --store|--markers [--apply|--dry-run] [--repo <dir>] [--json]"
                )
                .into());
            }
        }
        i += 1;
    }

    if apply && dry_run {
        eprintln!("workit-native gc: --apply and --dry-run cannot be combined");
        return Ok(ExitCode::from(2));
    }
    let Some(selected) = mode else {
        eprintln!("workit-native gc: specify --store or --markers");
        return Ok(ExitCode::from(2));
    };

    let now_ms = now_override.unwrap_or_else(now_epoch_ms);
    let cwd = match repo_arg {
        Some(dir) => dir,
        None => std::env::current_dir()?,
    };

    match selected {
        GcMode::Store => run_store_gc(&cwd, !apply, now_ms, json_mode),
        GcMode::Markers => run_markers_gc(&cwd, dry_run && !apply, now_ms, json_mode),
    }
}

fn run_store_gc(
    cwd: &Path,
    dry_run: bool,
    now_ms: i64,
    json_mode: bool,
) -> Result<ExitCode, Failure> {
    let store_root = resolve_clone_store_root(cwd)?;
    let db_path = store_root.join("store.db");
    if !db_path.exists() {
        let payload = json!({
            "store": db_path.to_string_lossy(),
            "dryRun": dry_run,
            "missing": true,
            "blobs": { "removed": 0, "removedBytes": 0, "kept": 0 },
            "tasks": { "removed": 0, "kept": 0 },
            "reclaimedBytes": 0
        });
        if json_mode {
            println!("{}", serde_json::to_string(&payload)?);
        } else {
            println!("no store.db at {}", db_path.display());
        }
        return Ok(ExitCode::SUCCESS);
    }

    check_sqlite_files_safe(&db_path, true)?;
    let before_bytes = store_db_bytes(&db_path);
    let referenced = collect_referenced_digests(&store_root)?;

    let mut conn = Connection::open_with_flags(&db_path, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
    conn.busy_timeout(std::time::Duration::from_millis(5_000))?;
    check_schema_writable(&conn, &db_path, KNOWN_STORE_DB_SCHEMA)?;

    let cutoff = now_ms - BLOB_UNREFERENCED_MS;
    let (blob_removed, blob_removed_bytes, blob_kept) =
        prune_store_blobs(&mut conn, &referenced, cutoff, dry_run)?;
    let tasks_dir = store_root.join("tasks");
    let (task_removed, task_kept) = if tasks_dir.is_dir() {
        prune_store_tasks(&mut conn, &tasks_dir, dry_run)?
    } else {
        (0, 0)
    };

    let mut vacuum_error: Option<String> = None;
    if !dry_run {
        if let Err(err) = conn.execute_batch("VACUUM") {
            vacuum_error = Some(err.to_string());
        } else {
            let _ = conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE)");
        }
    }
    drop(conn);

    let after_bytes = store_db_bytes(&db_path);
    let reclaimed_bytes = if dry_run {
        0
    } else {
        before_bytes.saturating_sub(after_bytes)
    };

    let mut payload = Map::new();
    payload.insert("store".into(), json!(db_path.to_string_lossy()));
    payload.insert("dryRun".into(), json!(dry_run));
    payload.insert("missing".into(), json!(false));
    payload.insert(
        "blobs".into(),
        json!({
            "removed": blob_removed,
            "removedBytes": blob_removed_bytes,
            "kept": blob_kept
        }),
    );
    payload.insert(
        "tasks".into(),
        json!({
            "removed": task_removed,
            "kept": task_kept
        }),
    );
    payload.insert("reclaimedBytes".into(), json!(reclaimed_bytes));
    if let Some(ref err) = vacuum_error {
        payload.insert("vacuumError".into(), json!(err));
    }

    if json_mode {
        println!("{}", serde_json::to_string(&Value::Object(payload))?);
    } else {
        let verb = if dry_run { "would remove" } else { "removed" };
        println!(
            "store.db ({}): blobs {verb} {blob_removed} ({blob_removed_bytes} B), kept {blob_kept}; tasks {verb} {task_removed}, kept {task_kept}; reclaimed {reclaimed_bytes} B",
            db_path.display()
        );
    }
    Ok(ExitCode::SUCCESS)
}

fn prune_store_blobs(
    conn: &mut Connection,
    referenced: &HashSet<String>,
    cutoff: i64,
    dry_run: bool,
) -> Result<(u64, u64, u64), Failure> {
    if !table_exists(conn, "blob")? {
        return Ok((0, 0, 0));
    }
    let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let mut to_delete: Vec<Vec<u8>> = Vec::new();
    let mut removed = 0u64;
    let mut removed_bytes = 0u64;
    let mut kept = 0u64;
    {
        let mut stmt = tx.prepare("SELECT digest, size, created_at FROM blob")?;
        let mut rows = stmt.query([])?;
        while let Some(row) = rows.next()? {
            let digest: Vec<u8> = row.get(0)?;
            let size: i64 = row.get(1)?;
            let created_at: i64 = row.get(2)?;
            let hex = bytes_to_hex(&digest);
            if created_at >= cutoff || referenced.contains(&hex) {
                kept += 1;
            } else {
                removed += 1;
                removed_bytes = removed_bytes.saturating_add(size.max(0) as u64);
                to_delete.push(digest);
            }
        }
    }
    if !dry_run {
        let mut del = tx.prepare("DELETE FROM blob WHERE digest = ?1")?;
        for digest in to_delete {
            del.execute([digest])?;
        }
    }
    tx.commit()?;
    Ok((removed, removed_bytes, kept))
}

fn prune_store_tasks(
    conn: &mut Connection,
    tasks_dir: &Path,
    dry_run: bool,
) -> Result<(u64, u64), Failure> {
    if !table_exists(conn, "task")? {
        return Ok((0, 0));
    }
    let has_events = table_exists(conn, "task_event")?;
    let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let mut to_delete: Vec<Vec<u8>> = Vec::new();
    let mut removed = 0u64;
    let mut kept = 0u64;
    {
        let mut stmt = tx.prepare("SELECT id FROM task")?;
        let mut rows = stmt.query([])?;
        while let Some(row) = rows.next()? {
            let raw_id: Vec<u8> = row.get(0)?;
            let task_id = String::from_utf8_lossy(&raw_id);
            let exists = !task_id.contains('/')
                && !task_id.contains('\\')
                && !task_id.contains("..")
                && tasks_dir.join(task_id.as_ref()).exists();
            if exists {
                kept += 1;
            } else {
                removed += 1;
                to_delete.push(raw_id);
            }
        }
    }
    if !dry_run {
        for raw_id in to_delete {
            if has_events {
                tx.execute("DELETE FROM task_event WHERE task = ?1", [&raw_id])?;
            }
            tx.execute("DELETE FROM task WHERE id = ?1", [&raw_id])?;
        }
    }
    tx.commit()?;
    Ok((removed, kept))
}

fn table_exists(conn: &Connection, name: &str) -> Result<bool, Failure> {
    let found: Option<i64> = conn
        .query_row(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1",
            [name],
            |r| r.get(0),
        )
        .ok();
    Ok(found.is_some())
}

fn store_db_bytes(db_path: &Path) -> u64 {
    let main_size = fs::metadata(db_path).map(|m| m.len()).unwrap_or(0);
    let mut wal_os = db_path.as_os_str().to_os_string();
    wal_os.push("-wal");
    let wal_size = fs::metadata(PathBuf::from(wal_os))
        .map(|m| m.len())
        .unwrap_or(0);
    main_size.saturating_add(wal_size)
}

fn collect_referenced_digests(store_root: &Path) -> Result<HashSet<String>, Failure> {
    let mut out = HashSet::new();
    let ledger_dir = store_root.join("ledger");
    scan_ledger_file(&ledger_dir.join("ledger.jsonl"), &mut out)?;
    scan_ledger_file(&store_root.join("ledger.jsonl"), &mut out)?;
    let ledger_d = ledger_dir.join("ledger.d");
    match fs::read_dir(&ledger_d) {
        Ok(entries) => {
            for entry in entries {
                let entry = entry.map_err(|err| {
                    format!(
                        "cannot read ledger.d entry in {}: {err}",
                        ledger_d.display()
                    )
                })?;
                let path = entry.path();
                if path.extension().and_then(|e| e.to_str()) == Some("jsonl") {
                    scan_ledger_file(&path, &mut out)?;
                }
            }
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
        Err(err) => {
            return Err(format!("cannot read {}: {err}", ledger_d.display()).into());
        }
    }
    Ok(out)
}

fn scan_ledger_file(file: &Path, out: &mut HashSet<String>) -> Result<(), Failure> {
    let text = match fs::read_to_string(file) {
        Ok(content) => content,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(err) => {
            return Err(format!("cannot read ledger {}: {err}", file.display()).into());
        }
    };
    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Ok(value) = serde_json::from_str::<Value>(trimmed) {
            walk_digests(&value, out);
        }
    }
    Ok(())
}

fn walk_digests(value: &Value, out: &mut HashSet<String>) {
    match value {
        Value::String(s) => {
            if let Some(hex) = s.strip_prefix("sha256:")
                && hex.len() == 64
                && hex.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
            {
                out.insert(hex.to_owned());
            }
        }
        Value::Array(arr) => {
            for item in arr {
                walk_digests(item, out);
            }
        }
        Value::Object(map) => {
            for item in map.values() {
                walk_digests(item, out);
            }
        }
        _ => {}
    }
}

fn bytes_to_hex(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &byte in bytes {
        if let Some(&hi) = HEX.get((byte >> 4) as usize) {
            out.push(char::from(hi));
        }
        if let Some(&lo) = HEX.get((byte & 0x0f) as usize) {
            out.push(char::from(lo));
        }
    }
    out
}

#[derive(Default)]
struct Count {
    removed: u64,
    kept: u64,
}

fn run_markers_gc(
    cwd: &Path,
    dry_run: bool,
    now_ms: i64,
    json_mode: bool,
) -> Result<ExitCode, Failure> {
    let state = state_dir(Platform::CURRENT, |k| std::env::var_os(k), None)
        .ok_or("cannot determine Workit state directory")?;
    let store_root = resolve_clone_store_root(cwd).ok();

    let mut dirs: BTreeMap<String, Count> = BTreeMap::new();
    let mut total_removed = 0u64;
    let mut total_kept = 0u64;

    let mut record = |bucket: &str, target: Option<&Path>| {
        let slot = dirs.entry(bucket.to_owned()).or_default();
        let Some(path) = target else {
            slot.kept += 1;
            total_kept += 1;
            return;
        };
        let ok = if dry_run {
            true
        } else if path.is_dir() {
            fs::remove_dir_all(path).is_ok()
        } else {
            fs::remove_file(path).is_ok()
        };
        if ok {
            slot.removed += 1;
            total_removed += 1;
        } else {
            slot.kept += 1;
            total_kept += 1;
        }
    };

    let live_leads = marked_leads(&state);
    let issued_root = state.join("issued");
    let tokens_root = state.join("issued-tokens");
    let mut lead_names: HashSet<String> = HashSet::new();
    for name in list_dir_names(&issued_root) {
        lead_names.insert(name);
    }
    for name in list_dir_names(&tokens_root) {
        lead_names.insert(name);
    }
    for lead in lead_names {
        let issued_at = newest_mtime(&issued_root.join(&lead)).unwrap_or(0);
        let tokens_at = newest_mtime(&tokens_root.join(&lead)).unwrap_or(0);
        let latest = issued_at.max(tokens_at);
        let expired = !live_leads.contains(&lead) && now_ms - latest > ISSUED_RETENTION_MS;
        for (bucket, root) in [("issued", &issued_root), ("issued-tokens", &tokens_root)] {
            let p = root.join(&lead);
            if p.exists() {
                record(bucket, if expired { Some(&p) } else { None });
            }
        }
    }

    for &(dir_name, retention) in MARKER_RETENTION {
        let root = state.join(dir_name);
        for name in list_dir_names(&root) {
            let target = root.join(&name);
            let expired = if dir_name == "worktree-bind" {
                match bound_worktree(&target) {
                    Some(wt) => !Path::new(&wt).exists(),
                    None => mtime_ms(&target).is_some_and(|at| now_ms - at > retention),
                }
            } else {
                mtime_ms(&target).is_some_and(|at| now_ms - at > retention)
            };
            record(dir_name, if expired { Some(&target) } else { None });
        }
    }

    let old_limits = state.join("model-limits.jsonl.old");
    if let Some(at) = mtime_ms(&old_limits) {
        let expired = now_ms - at > LIMITS_OLD_RETENTION_MS;
        record(
            "model-limits",
            if expired { Some(&old_limits) } else { None },
        );
    }

    let mut logs_report = json!(Value::Null);
    let mut captures_report = json!(Value::Null);
    if let Some(ref store) = store_root {
        let hooks_root = store.join("hooks");
        let mut skill_groups: HashMap<String, Vec<String>> = HashMap::new();
        let mut singles: Vec<String> = Vec::new();
        for name in list_dir_names(&hooks_root) {
            if let Some(base) = skill_marker_base(&name) {
                skill_groups.entry(base.to_owned()).or_default().push(name);
            } else if is_single_hook_marker(&name) {
                singles.push(name);
            }
        }
        for files in skill_groups.values() {
            let times: Vec<Option<i64>> = files
                .iter()
                .map(|name| mtime_ms(&hooks_root.join(name)))
                .collect();
            let expired = times.iter().all(Option::is_some)
                && times
                    .iter()
                    .flatten()
                    .copied()
                    .max()
                    .is_some_and(|latest| now_ms - latest > HOOK_MARKER_RETENTION_MS);
            for name in files {
                let target = hooks_root.join(name);
                record("hooks", if expired { Some(&target) } else { None });
            }
        }
        for name in singles {
            let target = hooks_root.join(&name);
            let expired =
                mtime_ms(&target).is_some_and(|at| now_ms - at > HOOK_MARKER_RETENTION_MS);
            record("hooks", if expired { Some(&target) } else { None });
        }

        let logs = prune_file_blobs(&store.join("blobs").join("logs"), dry_run, now_ms);
        let captures = prune_file_blobs(&store.join("blobs").join("captures"), dry_run, now_ms);
        logs_report = json!({
            "removed": logs.0,
            "removedBytes": logs.1,
            "kept": logs.2
        });
        captures_report = json!({
            "removed": captures.0,
            "removedBytes": captures.1,
            "kept": captures.2
        });
    }

    let dirs_json: Map<String, Value> = dirs
        .into_iter()
        .map(|(k, v)| (k, json!({ "removed": v.removed, "kept": v.kept })))
        .collect();
    let payload = json!({
        "dryRun": dry_run,
        "removed": total_removed,
        "kept": total_kept,
        "dirs": Value::Object(dirs_json),
        "logs": logs_report,
        "captures": captures_report
    });

    if json_mode {
        println!("{}", serde_json::to_string(&payload)?);
    } else {
        let verb = if dry_run { "would remove" } else { "removed" };
        println!("markers: {verb} {total_removed}, kept {total_kept}");
    }
    Ok(ExitCode::SUCCESS)
}

fn prune_file_blobs(dir: &Path, dry_run: bool, now_ms: i64) -> (u64, u64, u64) {
    let mut files: Vec<(String, u64, i64)> = Vec::new();
    for name in list_dir_names(dir) {
        let path = dir.join(&name);
        if let Ok(meta) = fs::metadata(&path)
            && meta.is_file()
            && let Some(mt) = mtime_ms(&path)
        {
            files.push((name, meta.len(), mt));
        }
    }
    files.sort_by_key(|a| std::cmp::Reverse(a.2));
    let mut removed = 0u64;
    let mut removed_bytes = 0u64;
    let mut kept = 0u64;
    let mut kept_bytes = 0u64;

    for (name, size, mt) in files {
        let is_tmp = name.ends_with(".tmp");
        let keep = !is_tmp
            && (kept as usize) < LOG_MAX_COUNT
            && now_ms - mt <= LOG_MAX_AGE_MS
            && kept_bytes.saturating_add(size) <= LOG_MAX_BYTES;
        if keep {
            kept += 1;
            kept_bytes = kept_bytes.saturating_add(size);
            continue;
        }
        if is_tmp && now_ms - mt < TMP_GRACE_MS {
            continue;
        }
        let target = dir.join(&name);
        if !dry_run {
            if mtime_ms(&target) != Some(mt) {
                continue;
            }
            if fs::remove_file(&target).is_err() {
                continue;
            }
        }
        removed += 1;
        removed_bytes = removed_bytes.saturating_add(size);
    }
    (removed, removed_bytes, kept)
}

fn marked_leads(state: &Path) -> HashSet<String> {
    let mut leads = HashSet::new();
    let dir = state.join("live-sessions");
    for name in list_dir_names(&dir) {
        let Ok(text) = fs::read_to_string(dir.join(name)) else {
            continue;
        };
        let Ok(val) = serde_json::from_str::<Value>(&text) else {
            continue;
        };
        if let Some(session) = val.get("session").and_then(Value::as_str) {
            leads.insert(lead_hash(session));
            let lead = session.split_once(':').map_or(session, |(head, _)| head);
            leads.insert(lead_hash(lead));
        }
        if let Some(arr) = val.get("leads").and_then(Value::as_array) {
            for item in arr {
                if let Some(s) = item.as_str() {
                    leads.insert(lead_hash(s));
                }
            }
        }
    }
    leads
}

fn lead_hash(lead: &str) -> String {
    let digest = sha256_hex(lead.as_bytes());
    digest.get(..32).unwrap_or(&digest).to_owned()
}

fn bound_worktree(file: &Path) -> Option<String> {
    let text = fs::read_to_string(file).ok()?;
    let val: Value = serde_json::from_str(&text).ok()?;
    let wt = val.get("worktree").and_then(Value::as_str)?;
    if wt.is_empty() {
        None
    } else {
        Some(wt.to_owned())
    }
}

fn skill_marker_base(name: &str) -> Option<&str> {
    if !name.starts_with("skills-") {
        return None;
    }
    let idx = name.find(".json")?;
    let base = name.get(..idx + 5)?;
    let stem = base.strip_prefix("skills-")?.strip_suffix(".json")?;
    if stem.is_empty() || stem.contains('.') || stem.contains('/') {
        return None;
    }
    let rest = name.get(idx + 5..)?;
    if rest.is_empty() || (rest.starts_with('.') && rest.len() > 1) {
        Some(base)
    } else {
        None
    }
}

fn is_single_hook_marker(name: &str) -> bool {
    if let Some(stem) = name
        .strip_prefix("turn-")
        .and_then(|s| s.strip_suffix(".json"))
    {
        return !stem.is_empty() && !stem.contains('.') && !stem.contains('/');
    }
    if let Some(stem) = name
        .strip_prefix("catch-up-")
        .and_then(|s| s.strip_suffix(".shown"))
    {
        return !stem.is_empty();
    }
    false
}

fn list_dir_names(dir: &Path) -> Vec<String> {
    let Ok(entries) = fs::read_dir(dir) else {
        return Vec::new();
    };
    entries
        .flatten()
        .filter_map(|e| e.file_name().into_string().ok())
        .collect()
}

fn mtime_ms(path: &Path) -> Option<i64> {
    let meta = fs::metadata(path).ok()?;
    let modified = meta.modified().ok()?;
    let dur = modified.duration_since(UNIX_EPOCH).ok()?;
    Some(dur.as_millis() as i64)
}

fn newest_mtime(dir: &Path) -> Option<i64> {
    let mut latest = mtime_ms(dir);
    for name in list_dir_names(dir) {
        if let Some(at) = mtime_ms(&dir.join(name)) {
            latest = Some(latest.map_or(at, |prev| prev.max(at)));
        }
    }
    latest
}

pub(crate) fn resolve_clone_store_root(cwd: &Path) -> Result<PathBuf, Failure> {
    let out = Command::new("git")
        .args(["rev-parse", "--git-common-dir"])
        .current_dir(cwd)
        .env("LC_ALL", "C")
        .output();
    match out {
        Ok(res) if res.status.success() => {
            let raw = String::from_utf8_lossy(&res.stdout).trim().to_owned();
            if !raw.is_empty() {
                let common = PathBuf::from(&raw);
                let resolved = if common.is_absolute() {
                    common
                } else {
                    cwd.join(common)
                };
                return Ok(resolved.join("workit"));
            }
            Err("git rev-parse --git-common-dir returned empty output".into())
        }
        Ok(res) => {
            let stderr = String::from_utf8_lossy(&res.stderr).to_ascii_lowercase();
            if stderr.contains("not a git repository") {
                Ok(cwd.join(".workit"))
            } else {
                Err(format!(
                    "git rev-parse --git-common-dir failed: {}",
                    String::from_utf8_lossy(&res.stderr).trim()
                )
                .into())
            }
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(cwd.join(".workit")),
        Err(err) => Err(format!("cannot run git rev-parse: {err}").into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn skill_marker_grouping_matches_regex() {
        assert_eq!(
            skill_marker_base("skills-abc123.json"),
            Some("skills-abc123.json")
        );
        assert_eq!(
            skill_marker_base("skills-abc123.json.log"),
            Some("skills-abc123.json")
        );
        assert_eq!(skill_marker_base("skills-.json"), None);
        assert_eq!(skill_marker_base("skills-a.b.json"), None);
        assert!(is_single_hook_marker("turn-sess1.json"));
        assert!(is_single_hook_marker("catch-up-abc.shown"));
        assert!(!is_single_hook_marker("standing.json"));
    }
}
