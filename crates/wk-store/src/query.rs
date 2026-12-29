//! Indexed read-only queries and retention pruning for the per-user store
//! (`docs/specs/store.md`, #1253 / #1254 Slice 7).
//!
//! Every query operates on `&Connection` (so it works on `open_read_only`
//! handles without requiring write access) and targets the schema's covering
//! indexes (`event_repo`, `event_type`, `event_branch`, `event_head`,
//! `event_pr`, `event_fanout`, `verdict_head`, `verdict_patch`,
//! `check_run_tree`, `check_run_head`, `decision_repo`, and FTS5 `search`).

use std::fmt::Write as _;
use std::fs;
use std::path::{Path, PathBuf};

use rusqlite::types::Value as SqlValue;
use rusqlite::{Connection, OptionalExtension, params_from_iter};

use crate::journal::JournalState;
use crate::open::beside;
use crate::schema::Versions;
use crate::{Store, StoreError};

/// Default row limit for list queries when the caller passes `None`.
pub const DEFAULT_LIMIT: usize = 20;
/// Hard ceiling on a single query's returned rows.
pub const MAX_LIMIT: usize = 500;

/// Event types hidden from default `ledger list` (matching `ledger-queries.ts` `isStep`).
pub const HIDDEN_EVENT_TYPES: [&str; 3] = ["needs.asked", "needs.settled", "person.seen"];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RepoSummary {
    pub id: String,
    pub name: String,
    pub scope: String,
    pub created_at: i64,
    pub gone_at: Option<i64>,
    pub remotes: Vec<String>,
    pub active_clones: i64,
    pub events: i64,
}

#[derive(Debug, Clone, Default)]
pub struct EventFilter<'a> {
    pub repo: &'a str,
    pub branch: Option<&'a str>,
    pub event_type: Option<&'a str>,
    pub pr: Option<i64>,
    pub fanout: Option<&'a str>,
    pub head: Option<&'a [u8]>,
    pub include_hidden: bool,
    pub limit: Option<usize>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EventRecord {
    pub seq: i64,
    pub id: String,
    pub repo: Option<String>,
    pub branch: Option<String>,
    pub event_type: String,
    pub at: Option<i64>,
    pub head: Option<String>,
    pub pr: Option<i64>,
    pub fanout: Option<String>,
    pub mirrored: bool,
    pub pruned: bool,
    pub line: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct VerdictFilter<'a> {
    pub repo: &'a str,
    pub head: Option<&'a [u8]>,
    pub patch_id: Option<&'a [u8]>,
    pub include_voided: bool,
    pub limit: Option<usize>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerdictRecord {
    pub event_seq: i64,
    pub id: String,
    pub repo: String,
    pub at: Option<i64>,
    pub branch: Option<String>,
    pub pr: Option<i64>,
    pub head: String,
    pub patch_id: Option<String>,
    pub result: String,
    pub lane: Option<String>,
    pub tier: Option<String>,
    pub model: Option<String>,
    pub verifier: Option<String>,
    pub voided_by: Option<i64>,
}

#[derive(Debug, Clone, Default)]
pub struct CheckFilter<'a> {
    pub repo: &'a str,
    pub tree: Option<&'a [u8]>,
    pub head: Option<&'a [u8]>,
    pub name: Option<&'a str>,
    pub limit: Option<usize>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CheckRecord {
    pub event_seq: i64,
    pub id: String,
    pub repo: String,
    pub at: Option<i64>,
    pub branch: Option<String>,
    pub head: Option<String>,
    pub tree: Option<String>,
    pub name: String,
    pub exit: Option<i64>,
    pub duration_ms: Option<i64>,
    pub log_digest: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct DecisionFilter<'a> {
    pub repo: &'a str,
    pub kind: Option<&'a str>,
    pub include_superseded: bool,
    pub limit: Option<usize>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DecisionRecord {
    pub event_seq: i64,
    pub id: String,
    pub repo: String,
    pub at: Option<i64>,
    pub branch: Option<String>,
    pub thread: Option<String>,
    pub kind: String,
    pub text: String,
    pub superseded_by: Option<i64>,
}

#[derive(Debug, Clone, Default)]
pub struct SearchFilter<'a> {
    pub query: &'a str,
    pub repo: Option<&'a str>,
    pub kind: Option<&'a str>,
    pub raw_fts: bool,
    pub limit: Option<usize>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct SearchHit {
    pub repo: String,
    pub thread: Option<String>,
    pub kind: String,
    pub reference: String,
    pub score: f64,
    pub text: Option<String>,
    pub event_id: Option<String>,
    pub at: Option<i64>,
    pub superseded_by: Option<i64>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct PruneReport {
    pub matched_rows: usize,
    pub bytes_reclaimed: u64,
    pub dry_run: bool,
}

#[must_use]
pub fn encode_hex(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

#[must_use]
pub fn decode_hex(text: &str) -> Option<Vec<u8>> {
    let trimmed = text.trim();
    if trimmed.is_empty() || !trimmed.len().is_multiple_of(2) || !trimmed.is_ascii() {
        return None;
    }
    let (chunks, _) = trimmed.as_bytes().as_chunks::<2>();
    let mut out = Vec::with_capacity(chunks.len());
    for pair in chunks {
        let s = std::str::from_utf8(pair).ok()?;
        let byte = u8::from_str_radix(s, 16).ok()?;
        out.push(byte);
    }
    Some(out)
}

fn clamp_limit(limit: Option<usize>) -> i64 {
    let bounded = limit.unwrap_or(DEFAULT_LIMIT).clamp(1, MAX_LIMIT);
    i64::try_from(bounded).unwrap_or(20)
}

/// Lists every repository known to the store, newest first.
///
/// # Errors
/// Fails if SQLite returns an error.
pub fn list_repos(db: &Connection) -> rusqlite::Result<Vec<RepoSummary>> {
    let mut stmt = db.prepare(
        "SELECT r.id, r.name, r.scope, r.created_at, r.gone_at,
                (SELECT count(*) FROM clone c WHERE c.repo = r.id AND c.gone_at IS NULL),
                (SELECT count(*) FROM event e WHERE e.repo = r.id AND e.fault IS NULL)
         FROM repo r
         ORDER BY r.created_at DESC, r.id ASC",
    )?;
    let mut alias_stmt = db.prepare(
        "SELECT value FROM repo_alias WHERE repo = ?1 AND kind = 'remote' ORDER BY value ASC",
    )?;
    let rows = stmt.query_map([], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, String>(2)?,
            row.get::<_, i64>(3)?,
            row.get::<_, Option<i64>>(4)?,
            row.get::<_, i64>(5)?,
            row.get::<_, i64>(6)?,
        ))
    })?;
    let mut out = Vec::new();
    for entry in rows {
        let (id, name, scope, created_at, gone_at, active_clones, events) = entry?;
        let remotes = alias_stmt
            .query_map([&id], |r| r.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        out.push(RepoSummary {
            id,
            name,
            scope,
            created_at,
            gone_at,
            remotes,
            active_clones,
            events,
        });
    }
    Ok(out)
}

/// Lists valid (`fault IS NULL`) events for a repository in reverse chronological
/// order (`ORDER BY e.at DESC, e.seq DESC`), targeting the schema's partial indexes.
///
/// # Errors
/// Fails if SQLite returns an error.
pub fn list_events(
    db: &Connection,
    filter: &EventFilter<'_>,
) -> rusqlite::Result<Vec<EventRecord>> {
    let branch_id = match filter.branch {
        Some(name) => {
            let found: Option<i64> = db
                .query_row(
                    "SELECT id FROM branch WHERE repo = ?1 AND name = ?2",
                    (filter.repo, name),
                    |row| row.get(0),
                )
                .optional()?;
            let Some(id) = found else {
                return Ok(Vec::new());
            };
            Some(id)
        }
        None => None,
    };

    let (sql, bind) = build_event_query(filter, branch_id);
    let mut stmt = db.prepare(&sql)?;
    let rows = stmt.query_map(params_from_iter(bind), |row| {
        let head: Option<Vec<u8>> = row.get(6)?;
        let raw_line: SqlValue = row.get(10)?;
        let (pruned, line) = match raw_line {
            SqlValue::Null => (true, None),
            SqlValue::Text(s) => (false, Some(s)),
            SqlValue::Blob(bytes) => (false, String::from_utf8(bytes).ok()),
            _ => (false, None),
        };
        Ok(EventRecord {
            seq: row.get(0)?,
            id: row.get(1)?,
            repo: row.get(2)?,
            branch: row.get(3)?,
            event_type: row.get(4)?,
            at: row.get(5)?,
            head: head.as_deref().map(encode_hex),
            pr: row.get(7)?,
            fanout: row.get(8)?,
            mirrored: row.get::<_, i64>(9)? != 0,
            pruned,
            line,
        })
    })?;
    rows.collect()
}

fn build_event_query(filter: &EventFilter<'_>, branch_id: Option<i64>) -> (String, Vec<SqlValue>) {
    let mut sql = String::from(
        "SELECT e.seq, e.id, e.repo, b.name, e.type, e.at, e.head, e.pr, e.fanout, e.mirrored, e.line
         FROM event e
         LEFT JOIN branch b ON b.id = e.branch
         WHERE e.repo = ?1 AND e.fault IS NULL",
    );
    let mut bind: Vec<SqlValue> = vec![SqlValue::Text(filter.repo.to_owned())];
    let mut next_param = 2usize;

    if let Some(id) = branch_id {
        let _ = write!(&mut sql, " AND e.branch = ?{next_param}");
        bind.push(SqlValue::Integer(id));
        next_param += 1;
    }
    if let Some(event_type) = filter.event_type {
        let _ = write!(&mut sql, " AND e.type = ?{next_param}");
        bind.push(SqlValue::Text(event_type.to_owned()));
        next_param += 1;
    } else if !filter.include_hidden {
        sql.push_str(" AND e.type NOT IN ('needs.asked', 'needs.settled', 'person.seen')");
    }
    if let Some(pr) = filter.pr {
        let _ = write!(&mut sql, " AND e.pr = ?{next_param} AND e.pr IS NOT NULL");
        bind.push(SqlValue::Integer(pr));
        next_param += 1;
    }
    if let Some(fanout) = filter.fanout {
        let _ = write!(
            &mut sql,
            " AND e.fanout = ?{next_param} AND e.fanout IS NOT NULL"
        );
        bind.push(SqlValue::Text(fanout.to_owned()));
        next_param += 1;
    }
    if let Some(head) = filter.head {
        let _ = write!(
            &mut sql,
            " AND e.head = ?{next_param} AND e.head IS NOT NULL"
        );
        bind.push(SqlValue::Blob(head.to_vec()));
        next_param += 1;
    }

    let _ = write!(
        &mut sql,
        " ORDER BY e.at DESC, e.seq DESC LIMIT ?{next_param}"
    );
    bind.push(SqlValue::Integer(clamp_limit(filter.limit)));
    (sql, bind)
}

/// Lists projected verdicts for a repository, newest first.
///
/// # Errors
/// Fails if SQLite returns an error.
pub fn list_verdicts(
    db: &Connection,
    filter: &VerdictFilter<'_>,
) -> rusqlite::Result<Vec<VerdictRecord>> {
    let mut sql = String::from(
        "SELECT v.event, e.id, v.repo, e.at, b.name, e.pr, v.head, v.patch_id,
                v.result, v.lane, v.tier, v.model, v.verifier, v.voided_by
         FROM verdict v
         JOIN event e ON e.seq = v.event
         LEFT JOIN branch b ON b.id = e.branch
         WHERE v.repo = ?1",
    );
    let mut bind: Vec<SqlValue> = vec![SqlValue::Text(filter.repo.to_owned())];
    let mut next_param = 2usize;

    if let Some(head) = filter.head {
        let _ = write!(&mut sql, " AND v.head = ?{next_param}");
        bind.push(SqlValue::Blob(head.to_vec()));
        next_param += 1;
    }
    if let Some(patch_id) = filter.patch_id {
        let _ = write!(&mut sql, " AND v.patch_id = ?{next_param}");
        bind.push(SqlValue::Blob(patch_id.to_vec()));
        next_param += 1;
    }
    if !filter.include_voided {
        sql.push_str(" AND v.voided_by IS NULL");
    }
    let _ = write!(
        &mut sql,
        " ORDER BY e.at DESC, e.seq DESC LIMIT ?{next_param}"
    );
    bind.push(SqlValue::Integer(clamp_limit(filter.limit)));

    let mut stmt = db.prepare(&sql)?;
    let rows = stmt.query_map(params_from_iter(bind), |row| {
        let head: Vec<u8> = row.get(6)?;
        let patch_id: Option<Vec<u8>> = row.get(7)?;
        Ok(VerdictRecord {
            event_seq: row.get(0)?,
            id: row.get(1)?,
            repo: row.get(2)?,
            at: row.get(3)?,
            branch: row.get(4)?,
            pr: row.get(5)?,
            head: encode_hex(&head),
            patch_id: patch_id.as_deref().map(encode_hex),
            result: row.get(8)?,
            lane: row.get(9)?,
            tier: row.get(10)?,
            model: row.get(11)?,
            verifier: row.get(12)?,
            voided_by: row.get(13)?,
        })
    })?;
    rows.collect()
}

/// Lists projected check runs for a repository, newest first.
///
/// # Errors
/// Fails if SQLite returns an error.
pub fn list_checks(
    db: &Connection,
    filter: &CheckFilter<'_>,
) -> rusqlite::Result<Vec<CheckRecord>> {
    let mut sql = String::from(
        "SELECT c.event, e.id, c.repo, e.at, b.name, c.head, c.tree,
                c.name, c.exit, c.duration_ms, c.log_digest
         FROM check_run c
         JOIN event e ON e.seq = c.event
         LEFT JOIN branch b ON b.id = e.branch
         WHERE c.repo = ?1",
    );
    let mut bind: Vec<SqlValue> = vec![SqlValue::Text(filter.repo.to_owned())];
    let mut next_param = 2usize;

    if let Some(tree) = filter.tree {
        let _ = write!(&mut sql, " AND c.tree = ?{next_param}");
        bind.push(SqlValue::Blob(tree.to_vec()));
        next_param += 1;
    }
    if let Some(head) = filter.head {
        let _ = write!(&mut sql, " AND c.head = ?{next_param}");
        bind.push(SqlValue::Blob(head.to_vec()));
        next_param += 1;
    }
    if let Some(name) = filter.name {
        let _ = write!(&mut sql, " AND c.name = ?{next_param}");
        bind.push(SqlValue::Text(name.to_owned()));
        next_param += 1;
    }
    let _ = write!(
        &mut sql,
        " ORDER BY e.at DESC, e.seq DESC LIMIT ?{next_param}"
    );
    bind.push(SqlValue::Integer(clamp_limit(filter.limit)));

    let mut stmt = db.prepare(&sql)?;
    let rows = stmt.query_map(params_from_iter(bind), |row| {
        let head: Option<Vec<u8>> = row.get(5)?;
        let tree: Option<Vec<u8>> = row.get(6)?;
        let log_digest: Option<Vec<u8>> = row.get(10)?;
        Ok(CheckRecord {
            event_seq: row.get(0)?,
            id: row.get(1)?,
            repo: row.get(2)?,
            at: row.get(3)?,
            branch: row.get(4)?,
            head: head.as_deref().map(encode_hex),
            tree: tree.as_deref().map(encode_hex),
            name: row.get(7)?,
            exit: row.get(8)?,
            duration_ms: row.get(9)?,
            log_digest: log_digest.as_deref().map(encode_hex),
        })
    })?;
    rows.collect()
}

/// Lists projected decisions and rulings for a repository, newest first.
///
/// # Errors
/// Fails if SQLite returns an error.
pub fn list_decisions(
    db: &Connection,
    filter: &DecisionFilter<'_>,
) -> rusqlite::Result<Vec<DecisionRecord>> {
    let mut sql = String::from(
        "SELECT d.event, e.id, d.repo, e.at, b.name, d.thread, d.kind, d.text, d.superseded_by
         FROM decision d
         JOIN event e ON e.seq = d.event
         LEFT JOIN branch b ON b.id = e.branch
         WHERE d.repo = ?1",
    );
    let mut bind: Vec<SqlValue> = vec![SqlValue::Text(filter.repo.to_owned())];
    let mut next_param = 2usize;

    if let Some(kind) = filter.kind {
        let _ = write!(&mut sql, " AND d.kind = ?{next_param}");
        bind.push(SqlValue::Text(kind.to_owned()));
        next_param += 1;
    }
    if !filter.include_superseded {
        sql.push_str(" AND d.superseded_by IS NULL");
    }
    let _ = write!(
        &mut sql,
        " ORDER BY e.at DESC, e.seq DESC LIMIT ?{next_param}"
    );
    bind.push(SqlValue::Integer(clamp_limit(filter.limit)));

    let mut stmt = db.prepare(&sql)?;
    let rows = stmt.query_map(params_from_iter(bind), |row| {
        Ok(DecisionRecord {
            event_seq: row.get(0)?,
            id: row.get(1)?,
            repo: row.get(2)?,
            at: row.get(3)?,
            branch: row.get(4)?,
            thread: row.get(5)?,
            kind: row.get(6)?,
            text: row.get(7)?,
            superseded_by: row.get(8)?,
        })
    })?;
    rows.collect()
}

#[must_use]
pub fn fts_escape_query(input: &str) -> Option<String> {
    let mut terms = Vec::new();
    for raw in input.split_whitespace() {
        let escaped = raw.replace('"', "\"\"");
        if !escaped.is_empty() {
            terms.push(format!("\"{escaped}\""));
        }
    }
    if terms.is_empty() {
        None
    } else {
        Some(terms.join(" "))
    }
}

/// Searches the contentless FTS5 `search` table and hydrates matching
/// `decision`/`ruling` rows from `decision` + `event`.
///
/// # Errors
/// Fails if SQLite rejects the FTS5 expression (e.g. invalid `--fts` syntax).
pub fn search_store(
    db: &Connection,
    filter: &SearchFilter<'_>,
) -> rusqlite::Result<Vec<SearchHit>> {
    let expr = if filter.raw_fts {
        let trimmed = filter.query.trim();
        if trimmed.is_empty() {
            return Ok(Vec::new());
        }
        trimmed.to_owned()
    } else {
        let Some(escaped) = fts_escape_query(filter.query) else {
            return Ok(Vec::new());
        };
        escaped
    };

    let mut sql = String::from(
        "SELECT repo, thread, kind, ref, bm25(search) AS score
         FROM search
         WHERE search MATCH ?1",
    );
    let mut bind: Vec<SqlValue> = vec![SqlValue::Text(expr)];
    let mut next_param = 2usize;

    if let Some(repo) = filter.repo {
        let _ = write!(&mut sql, " AND repo = ?{next_param}");
        bind.push(SqlValue::Text(repo.to_owned()));
        next_param += 1;
    }
    if let Some(kind) = filter.kind {
        let _ = write!(&mut sql, " AND kind = ?{next_param}");
        bind.push(SqlValue::Text(kind.to_owned()));
        next_param += 1;
    }
    let _ = write!(&mut sql, " ORDER BY score ASC LIMIT ?{next_param}");
    bind.push(SqlValue::Integer(clamp_limit(filter.limit)));

    let mut stmt = db.prepare(&sql)?;
    let raw_hits = stmt
        .query_map(params_from_iter(bind), |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, Option<String>>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, f64>(4)?,
            ))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;

    let mut hydrate_decision = db.prepare(
        "SELECT d.text, e.id, e.at, d.superseded_by
         FROM decision d
         JOIN event e ON e.seq = d.event
         WHERE d.event = ?1",
    )?;

    let mut out = Vec::with_capacity(raw_hits.len());
    for (repo, thread, kind, reference, score) in raw_hits {
        let hydrated = if matches!(kind.as_str(), "decision" | "ruling")
            && let Ok(seq) = reference.parse::<i64>()
        {
            hydrate_decision
                .query_row([seq], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, Option<i64>>(2)?,
                        r.get::<_, Option<i64>>(3)?,
                    ))
                })
                .optional()?
        } else {
            None
        };
        let (text, event_id, at, superseded_by) = match hydrated {
            Some((t, id, at, sup)) => (Some(t), Some(id), at, sup),
            None => (None, None, None, None),
        };
        out.push(SearchHit {
            repo,
            thread,
            kind,
            reference,
            score,
            text,
            event_id,
            at,
            superseded_by,
        });
    }
    Ok(out)
}

/// Previews how many `type = 'check'` rows older than `older_than_ms` would be
/// pruned without requiring write access.
///
/// # Errors
/// Fails if SQLite returns an error.
pub fn preview_prune_old_checks(
    db: &Connection,
    repo: Option<&str>,
    older_than_ms: i64,
) -> rusqlite::Result<PruneReport> {
    let (count, bytes) = count_prunable(db, repo, older_than_ms)?;
    Ok(PruneReport {
        matched_rows: count,
        bytes_reclaimed: bytes,
        dry_run: true,
    })
}

/// Applies the retention policy (`docs/specs/store.md#schema`): sets `event.line`
/// to `NULL` on `type = 'check'` rows older than `older_than_ms` while preserving
/// every row's hashes (`line_hash`, `prev_hash`, `row_hash`) and `check_run`
/// projections so the source hash chain never breaks. Decisions, rulings, and
/// verdicts are never pruned.
///
/// # Errors
/// Fails if SQLite cannot read or commit the update.
pub fn prune_old_checks(
    store: &mut Store,
    repo: Option<&str>,
    older_than_ms: i64,
    dry_run: bool,
) -> Result<PruneReport, StoreError> {
    if dry_run {
        return preview_prune_old_checks(store.connection(), repo, older_than_ms).map_err(|err| {
            StoreError {
                path: store.path().to_path_buf(),
                why: err.into(),
            }
        });
    }

    store.write(|tx| {
        let (count, bytes) = count_prunable(tx, repo, older_than_ms)?;
        if count > 0 {
            if let Some(repo_id) = repo {
                tx.execute(
                    "UPDATE event SET line = NULL
                     WHERE repo = ?1 AND fault IS NULL AND type = 'check'
                       AND line IS NOT NULL AND at IS NOT NULL AND at < ?2",
                    (repo_id, older_than_ms),
                )?;
            } else {
                tx.execute(
                    "UPDATE event SET line = NULL
                     WHERE fault IS NULL AND type = 'check'
                       AND line IS NOT NULL AND at IS NOT NULL AND at < ?1",
                    [older_than_ms],
                )?;
            }
        }
        Ok(PruneReport {
            matched_rows: count,
            bytes_reclaimed: bytes,
            dry_run: false,
        })
    })
}

fn count_prunable(
    db: &Connection,
    repo: Option<&str>,
    older_than_ms: i64,
) -> rusqlite::Result<(usize, u64)> {
    let (count, bytes): (i64, i64) = if let Some(repo_id) = repo {
        db.query_row(
            "SELECT count(*), coalesce(sum(octet_length(line)), 0)
             FROM event
             WHERE repo = ?1 AND fault IS NULL AND type = 'check'
               AND line IS NOT NULL AND at IS NOT NULL AND at < ?2",
            (repo_id, older_than_ms),
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?
    } else {
        db.query_row(
            "SELECT count(*), coalesce(sum(octet_length(line)), 0)
             FROM event
             WHERE fault IS NULL AND type = 'check'
               AND line IS NOT NULL AND at IS NOT NULL AND at < ?1",
            [older_than_ms],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?
    };
    Ok((
        usize::try_from(count).unwrap_or(0),
        u64::try_from(bytes).unwrap_or(0),
    ))
}

/// Aggregate health, row counts, and file sizes returned by [`store_stats`].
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

/// Returns `true` when `verdict` is active (not voided) and matches the active
/// verdict in an intact `gate_dir` journal for `(verdict.repo, verdict.head)`.
#[must_use]
pub fn verdict_matches_journal(verdict: &VerdictRecord, journal: Option<&JournalState>) -> bool {
    match journal {
        Some(j) if j.chain_ok && verdict.voided_by.is_none() => j
            .active_verdict(&verdict.repo, &verdict.head)
            .is_some_and(|entry| {
                entry.record.id == verdict.id
                    && entry.record.result.as_deref() == Some(verdict.result.as_str())
            }),
        _ => false,
    }
}

/// Computes row counts, indexed repository/source counts, DB/WAL/SHM byte sizes,
/// and latest sequence/timestamp for the store in `store_dir`.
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn given_hex_inputs_when_encoded_and_decoded_then_only_valid_even_hex_round_trips() {
        let bytes = [0x00, 0xab, 0xcd, 0xef, 0x10];
        let hex = encode_hex(&bytes);
        assert_eq!(hex, "00abcdef10");
        assert_eq!(decode_hex(&hex).as_deref(), Some(bytes.as_slice()));
        assert_eq!(decode_hex("00ABCDEF10").as_deref(), Some(bytes.as_slice()));
        assert_eq!(decode_hex(""), None);
        assert_eq!(decode_hex("abc"), None);
        assert_eq!(decode_hex("zz"), None);
    }

    #[test]
    fn given_punctuation_and_quotes_when_escaped_for_fts_then_each_token_is_quoted() {
        assert_eq!(fts_escape_query("   "), None);
        assert_eq!(
            fts_escape_query("foo-bar \"quoted\" C++"),
            Some("\"foo-bar\" \"\"\"quoted\"\"\" \"C++\"".to_owned())
        );
    }
}
