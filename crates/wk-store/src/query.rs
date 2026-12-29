//! Indexed read queries for the per-user SQLite store (#1253, #1254).
//!
//! Every query runs read-only against the indexes defined in `schema/v1.sql`
//! (`event_repo`, `event_type`, `event_branch`, `event_pr`, `verdict_head`)
//! so `store ledger`, `store verdicts`, and `store stats` scale in
//! O(log N + limit) instead of scanning raw JSONL files.

use std::fmt::Write as _;
use std::fs;
use std::path::{Path, PathBuf};

use rusqlite::{Connection, OptionalExtension, params_from_iter, types::Value as SqlValue};
use serde_json::Value as Json;

use crate::identity;
use crate::journal::JournalState;
use crate::open::beside;
use crate::schema::Versions;
use crate::{Failure, Store};

/// Default row cap when `--last` is omitted.
pub const DEFAULT_LIMIT: usize = 50;

/// Filter options for [`query_ledger`].
#[derive(Debug, Clone, Default)]
pub struct LedgerQuery<'a> {
    /// Repository id (`repo.id`). `None` queries across all repositories.
    pub repo: Option<&'a str>,
    /// Event type (`event.type`, e.g. `check`, `verdict`, `decision`).
    pub kind: Option<&'a str>,
    /// Branch name (`branch.name`).
    pub branch: Option<&'a str>,
    /// Pull request number (`event.pr`).
    pub pr: Option<i64>,
    /// Maximum number of rows to return, newest first.
    pub limit: usize,
}

/// One indexed event row returned by [`query_ledger`].
#[derive(Debug, Clone, PartialEq)]
pub struct LedgerRow {
    pub seq: i64,
    pub id: Option<String>,
    pub repo: Option<String>,
    pub repo_name: Option<String>,
    pub branch: Option<String>,
    pub kind: Option<String>,
    pub at_ms: Option<i64>,
    pub head: Option<String>,
    pub pr: Option<i64>,
    pub fanout: Option<String>,
    pub mirrored: bool,
    pub line: Option<Json>,
}

/// Filter options for [`query_verdicts`].
#[derive(Debug, Clone, Default)]
pub struct VerdictQuery<'a> {
    /// Repository id (`repo.id`). `None` queries across all repositories.
    pub repo: Option<&'a str>,
    /// Commit SHA hex string (exact 40/64-char hex uses `verdict_head`; shorter
    /// prefixes match via hex prefix).
    pub head: Option<&'a str>,
    /// Pull request number (`event.pr`).
    pub pr: Option<i64>,
    /// Maximum number of verdicts to return, newest first.
    pub limit: usize,
}

/// One projected verdict row enriched with gate-journal reconciliation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerdictRow {
    pub event_seq: i64,
    pub id: Option<String>,
    pub repo: String,
    pub repo_name: Option<String>,
    pub branch: Option<String>,
    pub head: String,
    pub patch_id: Option<String>,
    pub pr: Option<i64>,
    pub at_ms: Option<i64>,
    pub result: String,
    pub lane: Option<String>,
    pub tier: Option<String>,
    pub model: Option<String>,
    pub verifier: Option<String>,
    pub voided_by: Option<i64>,
    pub journal_match: bool,
}

/// Result of [`query_verdicts`], combining SQLite rows with gate-journal state.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerdictReport {
    pub verdicts: Vec<VerdictRow>,
    pub journal_chain_ok: bool,
    pub journal_entries: usize,
    pub journal_damaged_lines: usize,
}

/// Aggregate health and size summary returned by [`store_stats`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoreStats {
    pub store_path: PathBuf,
    pub schema_version: Option<usize>,
    pub compat_version: Option<usize>,
    pub db_bytes: u64,
    pub wal_bytes: u64,
    pub shm_bytes: u64,
    pub total_bytes: u64,
    pub repos_indexed: i64,
    pub sources_indexed: i64,
    pub total_events: i64,
    pub fault_events: i64,
    pub rows_by_kind: Vec<(String, i64)>,
    pub verdicts_total: i64,
    pub verdicts_active: i64,
    pub check_runs_total: i64,
    pub decisions_total: i64,
    pub decisions_active: i64,
    pub latest_seq: Option<i64>,
    pub latest_at_ms: Option<i64>,
}

/// Resolves a `--repo` CLI argument to a `repo.id` in `db`: accepts either an
/// exact `repo.id` stored in `repo` or a git checkout directory path.
///
/// # Errors
/// Fails when `target` is neither a known `repo.id` nor a git checkout.
pub fn resolve_repo_target(db: &Connection, target: &str) -> Result<Option<String>, Failure> {
    let direct: Option<String> = db
        .query_row("SELECT id FROM repo WHERE id = ?1", [target], |row| {
            row.get(0)
        })
        .optional()?;
    if direct.is_some() {
        return Ok(direct);
    }
    identity::resolve_readonly(db, Path::new(target))
}

/// Queries indexed non-fault `event` rows newest-first using `v1.sql` indexes.
///
/// # Errors
/// Fails if SQLite rejects the query.
pub fn query_ledger(db: &Connection, query: &LedgerQuery<'_>) -> rusqlite::Result<Vec<LedgerRow>> {
    let limit = if query.limit == 0 {
        DEFAULT_LIMIT
    } else {
        query.limit
    };
    let limit_i64 = i64::try_from(limit).unwrap_or(i64::MAX);

    let mut sql = String::from(
        "SELECT e.seq, e.id, e.repo, r.name, b.name, e.type, e.at, e.head, e.pr,
                e.fanout, e.mirrored, e.line
         FROM event e
         LEFT JOIN repo r ON r.id = e.repo
         LEFT JOIN branch b ON b.id = e.branch
         WHERE e.fault IS NULL",
    );
    let mut values: Vec<SqlValue> = Vec::new();

    if let Some(repo) = query.repo {
        sql.push_str(" AND e.repo = ?");
        values.push(SqlValue::Text(repo.to_owned()));
        if let Some(branch_name) = query.branch {
            let branch_id: Option<i64> = db
                .query_row(
                    "SELECT id FROM branch WHERE repo = ?1 AND name = ?2",
                    [repo, branch_name],
                    |row| row.get(0),
                )
                .optional()?;
            let Some(branch_id) = branch_id else {
                return Ok(Vec::new());
            };
            sql.push_str(" AND e.branch = ?");
            values.push(SqlValue::Integer(branch_id));
        }
    } else if let Some(branch_name) = query.branch {
        sql.push_str(" AND e.branch IN (SELECT id FROM branch WHERE name = ?)");
        values.push(SqlValue::Text(branch_name.to_owned()));
    }

    if let Some(kind) = query.kind {
        sql.push_str(" AND e.type = ?");
        values.push(SqlValue::Text(kind.to_owned()));
    }
    if let Some(pr) = query.pr {
        sql.push_str(" AND e.pr = ?");
        values.push(SqlValue::Integer(pr));
    }

    sql.push_str(" ORDER BY e.at DESC, e.seq DESC LIMIT ?");
    values.push(SqlValue::Integer(limit_i64));

    let mut stmt = db.prepare(&sql)?;
    let mut rows = stmt.query(params_from_iter(values))?;
    let mut out = Vec::new();
    while let Some(row) = rows.next()? {
        let head_blob: Option<Vec<u8>> = row.get(7)?;
        let mirrored_int: i64 = row.get(10)?;
        let line_val: SqlValue = row.get(11)?;
        let line = match line_val {
            SqlValue::Text(text) => serde_json::from_str::<Json>(&text).ok(),
            _ => None,
        };
        out.push(LedgerRow {
            seq: row.get(0)?,
            id: row.get(1)?,
            repo: row.get(2)?,
            repo_name: row.get(3)?,
            branch: row.get(4)?,
            kind: row.get(5)?,
            at_ms: row.get(6)?,
            head: head_blob.as_deref().map(hex_lower),
            pr: row.get(8)?,
            fanout: row.get(9)?,
            mirrored: mirrored_int != 0,
            line,
        });
    }
    Ok(out)
}

/// Queries projected verdicts newest-first and reconciles each row against the
/// `gate_dir` journal state when supplied.
///
/// # Errors
/// Fails if SQLite rejects the query.
pub fn query_verdicts(
    db: &Connection,
    query: &VerdictQuery<'_>,
    journal: Option<&JournalState>,
) -> rusqlite::Result<VerdictReport> {
    let limit = if query.limit == 0 {
        DEFAULT_LIMIT
    } else {
        query.limit
    };
    let limit_i64 = i64::try_from(limit).unwrap_or(i64::MAX);

    let (journal_chain_ok, journal_entries, journal_damaged_lines) = match journal {
        Some(j) => (j.chain_ok, j.entries.len(), j.damaged_lines),
        None => (false, 0, 0),
    };

    let mut sql = String::from(
        "SELECT v.event, e.id, v.repo, r.name, b.name, v.head, v.patch_id, e.pr, e.at,
                v.result, v.lane, v.tier, v.model, v.verifier, v.voided_by
         FROM verdict v
         JOIN event e ON e.seq = v.event
         LEFT JOIN repo r ON r.id = v.repo
         LEFT JOIN branch b ON b.id = e.branch
         WHERE e.fault IS NULL",
    );
    let mut values: Vec<SqlValue> = Vec::new();

    if let Some(repo) = query.repo {
        sql.push_str(" AND v.repo = ?");
        values.push(SqlValue::Text(repo.to_owned()));
    }

    if let Some(raw_head) = query.head {
        let lower = raw_head.trim().to_ascii_lowercase();
        if lower.is_empty() || !lower.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Ok(VerdictReport {
                verdicts: Vec::new(),
                journal_chain_ok,
                journal_entries,
                journal_damaged_lines,
            });
        }
        if (lower.len() == 40 || lower.len() == 64)
            && let Some(bytes) = unhex(&lower)
        {
            sql.push_str(" AND v.head = ?");
            values.push(SqlValue::Blob(bytes));
        } else {
            sql.push_str(" AND lower(hex(v.head)) LIKE ?");
            values.push(SqlValue::Text(format!("{lower}%")));
        }
    }

    if let Some(pr) = query.pr {
        sql.push_str(" AND e.pr = ?");
        values.push(SqlValue::Integer(pr));
    }

    sql.push_str(" ORDER BY e.at DESC, v.event DESC LIMIT ?");
    values.push(SqlValue::Integer(limit_i64));

    let mut stmt = db.prepare(&sql)?;
    let mut rows = stmt.query(params_from_iter(values))?;
    let mut verdicts = Vec::new();
    while let Some(row) = rows.next()? {
        let id: Option<String> = row.get(1)?;
        let repo: String = row.get(2)?;
        let head_blob: Vec<u8> = row.get(5)?;
        let head = hex_lower(&head_blob);
        let patch_blob: Option<Vec<u8>> = row.get(6)?;
        let result: String = row.get(9)?;
        let voided_by: Option<i64> = row.get(14)?;

        let journal_match = match journal {
            Some(j) if j.chain_ok && voided_by.is_none() => {
                j.active_verdict(&repo, &head).is_some_and(|entry| {
                    entry.record.result.as_deref() == Some(result.as_str())
                        && id
                            .as_deref()
                            .is_some_and(|row_id| entry.record.id == row_id)
                })
            }
            _ => false,
        };

        verdicts.push(VerdictRow {
            event_seq: row.get(0)?,
            id,
            repo,
            repo_name: row.get(3)?,
            branch: row.get(4)?,
            head,
            patch_id: patch_blob.as_deref().map(hex_lower),
            pr: row.get(7)?,
            at_ms: row.get(8)?,
            result,
            lane: row.get(10)?,
            tier: row.get(11)?,
            model: row.get(12)?,
            verifier: row.get(13)?,
            voided_by,
            journal_match,
        });
    }

    Ok(VerdictReport {
        verdicts,
        journal_chain_ok,
        journal_entries,
        journal_damaged_lines,
    })
}

/// Computes row counts, indexed repository count, file sizes, and latest
/// sequence/timestamp for the store in `store_dir`.
///
/// # Errors
/// Fails if SQLite rejects any aggregation query.
pub fn store_stats(db: &Connection, store_dir: &Path) -> rusqlite::Result<StoreStats> {
    let store_path = Store::path_in(store_dir);
    let [wal_path, shm_path] = beside(&store_path);
    let db_bytes = file_len(&store_path);
    let wal_bytes = file_len(&wal_path);
    let shm_bytes = file_len(&shm_path);
    let total_bytes = db_bytes.saturating_add(wal_bytes).saturating_add(shm_bytes);

    let versions = Versions::read(db)?;
    let repos_indexed: i64 = db.query_row("SELECT count(*) FROM repo", [], |r| r.get(0))?;
    let sources_indexed: i64 = db.query_row("SELECT count(*) FROM source", [], |r| r.get(0))?;
    let total_events: i64 =
        db.query_row("SELECT count(*) FROM event WHERE fault IS NULL", [], |r| {
            r.get(0)
        })?;
    let fault_events: i64 = db.query_row(
        "SELECT count(*) FROM event WHERE fault IS NOT NULL",
        [],
        |r| r.get(0),
    )?;

    let mut kind_stmt = db.prepare(
        "SELECT type, count(*) AS cnt
         FROM event
         WHERE fault IS NULL AND type IS NOT NULL
         GROUP BY type
         ORDER BY cnt DESC, type ASC",
    )?;
    let mut rows_by_kind = Vec::new();
    let mut kind_rows = kind_stmt.query([])?;
    while let Some(row) = kind_rows.next()? {
        rows_by_kind.push((row.get::<_, String>(0)?, row.get::<_, i64>(1)?));
    }

    let verdicts_total: i64 = db.query_row("SELECT count(*) FROM verdict", [], |r| r.get(0))?;
    let verdicts_active: i64 = db.query_row(
        "SELECT count(*) FROM verdict WHERE voided_by IS NULL",
        [],
        |r| r.get(0),
    )?;
    let check_runs_total: i64 = db.query_row("SELECT count(*) FROM check_run", [], |r| r.get(0))?;
    let decisions_total: i64 = db.query_row("SELECT count(*) FROM decision", [], |r| r.get(0))?;
    let decisions_active: i64 = db.query_row(
        "SELECT count(*) FROM decision WHERE superseded_by IS NULL",
        [],
        |r| r.get(0),
    )?;

    let (latest_seq, latest_at_ms): (Option<i64>, Option<i64>) = db.query_row(
        "SELECT max(seq), max(CASE WHEN fault IS NULL THEN at END) FROM event",
        [],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;

    Ok(StoreStats {
        store_path,
        schema_version: versions.map(|v| v.schema),
        compat_version: versions.map(|v| v.compat),
        db_bytes,
        wal_bytes,
        shm_bytes,
        total_bytes,
        repos_indexed,
        sources_indexed,
        total_events,
        fault_events,
        rows_by_kind,
        verdicts_total,
        verdicts_active,
        check_runs_total,
        decisions_total,
        decisions_active,
        latest_seq,
        latest_at_ms,
    })
}

fn file_len(path: &Path) -> u64 {
    fs::metadata(path).map_or(0, |meta| meta.len())
}

fn hex_lower(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        let _ = write!(&mut out, "{byte:02x}");
    }
    out
}

fn unhex(text: &str) -> Option<Vec<u8>> {
    if !text.len().is_multiple_of(2) || text.is_empty() {
        return None;
    }
    let mut out = Vec::with_capacity(text.len() / 2);
    let (pairs, _) = text.as_bytes().as_chunks::<2>();
    for pair in pairs {
        let pair_str = std::str::from_utf8(pair).ok()?;
        out.push(u8::from_str_radix(pair_str, 16).ok()?);
    }
    Some(out)
}
