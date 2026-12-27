//! Incremental ledger, mirror, and set-verdict ingestion into the per-user
//! store with transactional projections (`verdict`, `check_run`, `decision`,
//! and FTS5 `search`) (#1254, docs/specs/store.md).

use std::collections::HashSet;
use std::fs;
use std::io::{self, ErrorKind};
use std::path::{Path, PathBuf};

use rusqlite::{Connection, OptionalExtension, Transaction, params, types::Value as SqlValue};
use serde_json::Value as Json;
use wk_core::sha256;

use crate::identity::{self, Identity};
use crate::{Failure, Store, StoreError, Why};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SourceKind {
    Ledger,
    Mirror,
    Sets,
}

impl SourceKind {
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Ledger => "ledger",
            Self::Mirror => "mirror",
            Self::Sets => "sets",
        }
    }

    #[must_use]
    pub fn parse(name: &str) -> Option<Self> {
        match name {
            "ledger" => Some(Self::Ledger),
            "mirror" => Some(Self::Mirror),
            "sets" => Some(Self::Sets),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy)]
pub struct SourceSpec<'a> {
    pub kind: SourceKind,
    pub place: &'a str,
    pub repo: Option<&'a str>,
    pub clone: Option<&'a str>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ImportReport {
    pub source_id: Option<i64>,
    pub lines_read: usize,
    pub events_inserted: usize,
    pub fault_damaged: usize,
    pub fault_repeated: usize,
    pub verdicts_projected: usize,
    pub verdicts_voided: usize,
    pub checks_projected: usize,
    pub decisions_projected: usize,
    pub decisions_superseded: usize,
    pub bytes_before: u64,
    pub bytes_after: u64,
    pub unchanged: bool,
    pub skipped_foreign_ledger: bool,
}

#[derive(Debug)]
pub struct CheckoutImportReport {
    pub identity: Identity,
    pub ledger_path: PathBuf,
    pub ledger_found: bool,
    pub import: ImportReport,
}

/// Imports a ledger file on disk incrementally into `store`.
///
/// # Errors
/// Fails when the file cannot be read, was truncated/rewritten since the last
/// import, belongs to a different repository, or SQLite rejects the write.
pub fn import_file(
    store: &mut Store,
    spec: SourceSpec<'_>,
    path: &Path,
) -> Result<ImportReport, StoreError> {
    let bytes = fs::read(path).map_err(|err| StoreError {
        path: path.to_path_buf(),
        why: err.into(),
    })?;
    import_bytes(store, spec, &bytes)
}

/// Resolves `checkout`'s repository identity and imports its clone ledger
/// (`<git-common-dir>/workit/ledger/ledger.jsonl`), if present.
///
/// # Errors
/// Fails when `checkout` is not a git repo or the store/ledger cannot be read
/// or written.
pub fn import_checkout(
    store: &mut Store,
    checkout: &Path,
    scope: &str,
) -> Result<CheckoutImportReport, Failure> {
    let identity = identity::resolve(store, checkout, scope)?;
    let ledger_path = identity
        .common_dir
        .join("workit")
        .join("ledger")
        .join("ledger.jsonl");
    if !ledger_path.is_file() {
        return Ok(CheckoutImportReport {
            identity,
            ledger_path,
            ledger_found: false,
            import: ImportReport {
                unchanged: true,
                ..ImportReport::default()
            },
        });
    }
    let spec = SourceSpec {
        kind: SourceKind::Ledger,
        place: &identity.clone,
        repo: Some(&identity.repo),
        clone: Some(&identity.clone),
    };
    let import = import_file(store, spec, &ledger_path)?;
    Ok(CheckoutImportReport {
        identity,
        ledger_path,
        ledger_found: true,
        import,
    })
}

/// Imports `bytes` (raw JSONL content) incrementally for `spec` in one write
/// transaction, populating `event`, `verdict`, `check_run`, `decision`, and
/// FTS5 `search`.
///
/// # Errors
/// Fails if the source was truncated/rewritten, bound to another repository, or
/// a SQLite error occurs.
pub fn import_bytes(
    store: &mut Store,
    spec: SourceSpec<'_>,
    bytes: &[u8],
) -> Result<ImportReport, StoreError> {
    let total_bytes = u64::try_from(bytes.len()).unwrap_or(u64::MAX);
    if let Some(state) = read_source_state(store.connection(), spec).map_err(|err| StoreError {
        path: PathBuf::from(spec.place),
        why: err.into(),
    })? && let Some(fast) = check_existing_fast(spec, bytes, &state)?
    {
        return Ok(fast);
    }

    let full_hash = sha256::digest(bytes);
    store.write(|db| -> rusqlite::Result<Result<ImportReport, StoreError>> {
        let existing = read_source_state(db, spec)?;
        if let Some(ref state) = existing {
            match check_existing_fast(spec, bytes, state) {
                Ok(Some(fast)) => return Ok(Ok(fast)),
                Ok(None) => {}
                Err(err) => return Ok(Err(err)),
            }
        } else if spec.kind == SourceKind::Ledger
            && let Some(target_repo) = spec.repo
            && let Some(first_line) = first_non_blank_line(bytes)
        {
            let first_hash = sha256::digest(first_line);
            let foreign: Option<String> = db
                .query_row(
                    "SELECT s.repo FROM event e
                     JOIN source s ON s.id = e.source
                     WHERE s.kind = 'ledger' AND e.nr = 1 AND e.line_hash = ?1
                       AND s.repo IS NOT NULL AND s.repo != ?2
                     LIMIT 1",
                    params![first_hash.as_slice(), target_repo],
                    |row| row.get(0),
                )
                .optional()?;
            if foreign.is_some() {
                return Ok(Ok(ImportReport {
                    skipped_foreign_ledger: true,
                    ..ImportReport::default()
                }));
            }
        }

        let start_offset = existing
            .as_ref()
            .and_then(|s| usize::try_from(s.bytes).ok())
            .unwrap_or(0);
        let tail = bytes.get(start_offset..).unwrap_or(&[]);
        let raw_lines = split_non_blank_lines(tail);

        let (source_id, mut next_nr, mut seen_ids) = match existing {
            Some(state) => {
                let mut stmt = db.prepare(
                    "SELECT id FROM event WHERE source = ?1 AND fault IS NULL AND id IS NOT NULL",
                )?;
                let mut ids = HashSet::new();
                let mut rows = stmt.query([state.id])?;
                while let Some(row) = rows.next()? {
                    let id: String = row.get(0)?;
                    ids.insert(id);
                }
                (state.id, state.rows + 1, ids)
            }
            None => {
                db.execute(
                    "INSERT INTO source (kind, place, repo, clone, rows, bytes, sha256)
                     VALUES (?1, ?2, ?3, ?4, 0, 0, NULL)",
                    params![spec.kind.as_str(), spec.place, spec.repo, spec.clone],
                )?;
                (db.last_insert_rowid(), 1i64, HashSet::new())
            }
        };

        let mut report = ImportReport {
            source_id: Some(source_id),
            bytes_before: u64::try_from(start_offset).unwrap_or(0),
            bytes_after: total_bytes,
            ..ImportReport::default()
        };

        for line in raw_lines {
            report.lines_read += 1;
            let line_hash = sha256::digest(line);
            let row: Json = serde_json::from_slice(line).unwrap_or(Json::Null);
            let text = |key: &str| row.get(key).and_then(Json::as_str);
            let is_row = text("id").and(text("type")).and(text("at")).is_some();
            let fault = match text("id") {
                _ if !is_row => {
                    report.fault_damaged += 1;
                    Some("damaged")
                }
                Some(id) if !seen_ids.insert(id.to_owned()) => {
                    report.fault_repeated += 1;
                    Some("repeated")
                }
                _ => None,
            };

            let branch_id = match (spec.repo, text("branch")) {
                (Some(repo), Some(name)) => Some(ensure_branch(db, repo, name)?),
                _ => None,
            };
            let kept = match std::str::from_utf8(line) {
                Ok(s) => SqlValue::Text(s.to_owned()),
                Err(_) => SqlValue::Blob(line.to_vec()),
            };
            let head_bytes = text("head").and_then(unhex);
            let prev_hash = text("prevHash").and_then(unhex);
            let row_hash = text("rowHash").and_then(unhex);
            let pr = row.get("pr").and_then(Json::as_i64);
            let mirrored = i64::from(text("mirroredFrom").is_some());

            db.execute(
                "INSERT INTO event (source, nr, fault, id, repo, branch, type, at, head, pr,
                                    fanout, mirrored, line, line_hash, prev_hash, row_hash)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7,
                         CAST(round(unixepoch(?8, 'subsec') * 1000) AS INTEGER),
                         ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)",
                params![
                    source_id,
                    next_nr,
                    fault,
                    text("id"),
                    spec.repo,
                    branch_id,
                    text("type"),
                    text("at"),
                    head_bytes.as_deref(),
                    pr,
                    text("fanout"),
                    mirrored,
                    kept,
                    line_hash.as_slice(),
                    prev_hash.as_deref(),
                    row_hash.as_deref(),
                ],
            )?;
            let seq = db.last_insert_rowid();
            next_nr += 1;
            report.events_inserted += 1;

            if fault.is_none()
                && let Some(repo) = spec.repo
                && let Some(event_type) = text("type")
            {
                project_event(
                    db,
                    seq,
                    repo,
                    event_type,
                    &row,
                    head_bytes.as_deref(),
                    &mut report,
                )?;
            }
        }

        let final_rows = next_nr - 1;
        let final_bytes = i64::try_from(bytes.len()).unwrap_or(i64::MAX);
        db.execute(
            "UPDATE source SET rows = ?1, bytes = ?2, sha256 = ?3 WHERE id = ?4",
            params![final_rows, final_bytes, full_hash.as_slice(), source_id],
        )?;
        Ok(Ok(report))
    })?
}

fn check_existing_fast(
    spec: SourceSpec<'_>,
    bytes: &[u8],
    state: &SourceState,
) -> Result<Option<ImportReport>, StoreError> {
    if state.repo.as_deref() != spec.repo {
        return Ok(Some(ImportReport {
            source_id: Some(state.id),
            bytes_before: state.bytes,
            bytes_after: state.bytes,
            skipped_foreign_ledger: true,
            ..ImportReport::default()
        }));
    }
    let prev_len = usize::try_from(state.bytes).unwrap_or(usize::MAX);
    if bytes.len() < prev_len {
        return Err(StoreError {
            path: PathBuf::from(spec.place),
            why: Why::Io(io::Error::new(
                ErrorKind::InvalidData,
                format!(
                    "source {} ({}) shrank from {} to {} bytes; refusing to re-import",
                    spec.kind.as_str(),
                    spec.place,
                    state.bytes,
                    bytes.len()
                ),
            )),
        });
    }
    if let Some(expected_hash) = state.sha256.as_deref() {
        let prefix = bytes.get(..prev_len).unwrap_or(&[]);
        let actual_hash = sha256::digest(prefix);
        if actual_hash.as_slice() != expected_hash {
            return Err(StoreError {
                path: PathBuf::from(spec.place),
                why: Why::Io(io::Error::new(
                    ErrorKind::InvalidData,
                    format!(
                        "source {} ({}) prefix digest changed; refusing to re-import rewritten history",
                        spec.kind.as_str(),
                        spec.place
                    ),
                )),
            });
        }
    }
    if bytes.len() == prev_len {
        return Ok(Some(ImportReport {
            source_id: Some(state.id),
            bytes_before: state.bytes,
            bytes_after: state.bytes,
            unchanged: true,
            ..ImportReport::default()
        }));
    }
    Ok(None)
}

struct SourceState {
    id: i64,
    repo: Option<String>,
    rows: i64,
    bytes: u64,
    sha256: Option<Vec<u8>>,
}

fn read_source_state(
    db: &Connection,
    spec: SourceSpec<'_>,
) -> rusqlite::Result<Option<SourceState>> {
    db.query_row(
        "SELECT id, repo, rows, bytes, sha256 FROM source WHERE kind = ?1 AND place = ?2",
        params![spec.kind.as_str(), spec.place],
        |row| {
            let bytes_i64: i64 = row.get(3)?;
            Ok(SourceState {
                id: row.get(0)?,
                repo: row.get(1)?,
                rows: row.get(2)?,
                bytes: u64::try_from(bytes_i64).unwrap_or(0),
                sha256: row.get(4)?,
            })
        },
    )
    .optional()
}

fn ensure_branch(db: &Transaction<'_>, repo: &str, name: &str) -> rusqlite::Result<i64> {
    db.execute(
        "INSERT OR IGNORE INTO branch (repo, name) VALUES (?1, ?2)",
        params![repo, name],
    )?;
    db.query_row(
        "SELECT id FROM branch WHERE repo = ?1 AND name = ?2",
        params![repo, name],
        |row| row.get(0),
    )
}

fn project_event(
    db: &Transaction<'_>,
    seq: i64,
    repo: &str,
    event_type: &str,
    row: &Json,
    head_bytes: Option<&[u8]>,
    report: &mut ImportReport,
) -> rusqlite::Result<()> {
    let text = |key: &str| row.get(key).and_then(Json::as_str);
    match event_type {
        "verdict" => {
            if let (Some(head), Some(result)) = (head_bytes, text("result")) {
                let patch_id = text("patchId").and_then(unhex);
                let lane = text("lane").or_else(|| text("kind"));
                let tier = text("tier");
                let model = text("model");
                let verifier = text("verifier").or_else(|| {
                    row.get("actor")
                        .and_then(|a| a.get("session"))
                        .and_then(Json::as_str)
                });
                let voided_by: Option<i64> = match text("id") {
                    Some(row_id) => db
                        .query_row(
                            "SELECT seq FROM event
                             WHERE repo = ?1 AND type = 'verdict.voided' AND fault IS NULL
                               AND typeof(line) = 'text' AND json_extract(line, '$.target') = ?2
                             ORDER BY at ASC, seq ASC LIMIT 1",
                            params![repo, row_id],
                            |r| r.get(0),
                        )
                        .optional()?,
                    None => None,
                };
                db.execute(
                    "INSERT INTO verdict (event, repo, head, patch_id, result, lane, tier, model, verifier, voided_by)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
                    params![
                        seq,
                        repo,
                        head,
                        patch_id.as_deref(),
                        result,
                        lane,
                        tier,
                        model,
                        verifier,
                        voided_by,
                    ],
                )?;
                report.verdicts_projected += 1;
                if voided_by.is_some() {
                    report.verdicts_voided += 1;
                }
            }
        }
        "verdict.voided" => {
            if let Some(target_id) = text("target") {
                let changed = db.execute(
                    "UPDATE verdict SET voided_by = ?1
                     WHERE voided_by IS NULL AND repo = ?2
                       AND event IN (SELECT seq FROM event WHERE repo = ?2 AND id = ?3 AND fault IS NULL)",
                    params![seq, repo, target_id],
                )?;
                report.verdicts_voided += changed;
            }
        }
        "check" => {
            if let Some(name) = text("name") {
                let tree = text("tree").and_then(unhex);
                let exit = row.get("exitCode").and_then(Json::as_i64);
                let duration_ms = row.get("durationMs").and_then(Json::as_i64);
                let log_digest = text("logDigest")
                    .map(|s| s.strip_prefix("sha256:").unwrap_or(s))
                    .and_then(unhex);
                db.execute(
                    "INSERT INTO check_run (event, repo, head, tree, name, exit, duration_ms, log_digest)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                    params![
                        seq,
                        repo,
                        head_bytes,
                        tree.as_deref(),
                        name,
                        exit,
                        duration_ms,
                        log_digest.as_deref(),
                    ],
                )?;
                report.checks_projected += 1;
            }
        }
        "decision" | "ruling" => {
            if let Some(what) = text("what") {
                let superseded_by: Option<i64> = match text("id") {
                    Some(row_id) => db
                        .query_row(
                            "SELECT seq FROM event
                             WHERE repo = ?1 AND type IN ('decision', 'ruling') AND fault IS NULL
                               AND typeof(line) = 'text' AND json_extract(line, '$.supersedes') = ?2
                             ORDER BY at ASC, seq ASC LIMIT 1",
                            params![repo, row_id],
                            |r| r.get(0),
                        )
                        .optional()?,
                    None => None,
                };
                db.execute(
                    "INSERT INTO decision (event, repo, kind, text, superseded_by)
                     VALUES (?1, ?2, ?3, ?4, ?5)",
                    params![seq, repo, event_type, what, superseded_by],
                )?;
                db.execute(
                    "INSERT INTO search (text, repo, thread, kind, ref) VALUES (?1, ?2, NULL, ?3, ?4)",
                    params![what, repo, event_type, seq.to_string()],
                )?;
                report.decisions_projected += 1;
                if superseded_by.is_some() {
                    report.decisions_superseded += 1;
                }
                if let Some(target_id) = text("supersedes") {
                    let changed = db.execute(
                        "UPDATE decision SET superseded_by = ?1
                         WHERE superseded_by IS NULL AND repo = ?2
                           AND event IN (SELECT seq FROM event WHERE repo = ?2 AND id = ?3 AND fault IS NULL)",
                        params![seq, repo, target_id],
                    )?;
                    report.decisions_superseded += changed;
                }
            }
        }
        _ => {}
    }
    Ok(())
}

fn split_non_blank_lines(bytes: &[u8]) -> Vec<&[u8]> {
    bytes
        .split(|&b| b == b'\n')
        .map(|line| line.strip_suffix(b"\r").unwrap_or(line))
        .filter(|line| !line.iter().all(u8::is_ascii_whitespace))
        .collect()
}

fn first_non_blank_line(bytes: &[u8]) -> Option<&[u8]> {
    bytes
        .split(|&b| b == b'\n')
        .map(|line| line.strip_suffix(b"\r").unwrap_or(line))
        .find(|line| !line.iter().all(u8::is_ascii_whitespace))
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
